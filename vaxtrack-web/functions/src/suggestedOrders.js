"use strict";

/**
 * Suggested orders (2026-12-16): how many vials of each vaccine to order now.
 *
 * The weekly sales history comes from the latest analytics run
 * (inventoryAnalyticsRun.js). Everything that changes by the hour — stock,
 * waiting orders, the busy-season settings and today's date — is read when the
 * Admin opens the page, so a suggestion never rests on an old stock count.
 *
 *   suggested = what 30 days of expected need plus the waiting orders take,
 *               minus the stock that can really be used in that time
 *
 * Stock that expires before it can be used does not count: a batch only serves
 * deliveries made BEFORE its expiry date (the allocator's own rule), and stock
 * arriving after the period cannot help in it.
 *
 * Advisory and read-only: nothing here writes, reserves or orders anything.
 * Not included, because VaxTrack does not hold them: supplier lead time, pack
 * size and safety stock (docs/backend-pass-2026-12/reports-and-forecasting.md).
 */

const { allocatableUnits, ALLOCATABLE_ORDER_STATUSES } = require("./allocation");
const {
  HORIZONS,
  AREA_ALL,
  ANALYTICS_COLLECTIONS,
  WARNING,
  addDays,
  createProductCatalog,
  backorderedByProduct,
  stockByProduct,
  toDate,
} = require("./inventoryAnalytics");
const { createWeightedMovingAverageEngine } = require("./forecastEngine");
const { assessProduct } = require("./analyticsRisk");
const { isoDateOnly, isVaccineArchived, manilaDateString } = require("./policy");
const { loadUser, requireRole } = require("./operations");

const DAY_MS = 86400000;
/** How many recent weeks the page's sales chart shows. */
const WEEKS_RETURNED = 8;
/** Notes about stock or history, worked out again here instead of copied. */
const RECOMPUTED_NOTES = new Set([WARNING.ALLOCATION_MAY_BE_PENDING, WARNING.INSUFFICIENT_HISTORY, WARNING.INVENTORY_INCONSISTENCY]);

const daysBetween = (from, to) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS);

/**
 * How much of one vaccine's free stock can be used within [horizonDays].
 *
 * Waiting orders are served first, then the expected need spread evenly over
 * the period, always from the batch that expires first. A batch expiring k days
 * from today can only serve the need of the first k days; the rest of it is
 * `expiringQuantity`. Without a forecast there is no need to spread, so all the
 * free stock counts.
 *
 * Returns { freeQuantity, usableQuantity, expiringQuantity, arrivingLaterQuantity,
 * expiringBy, coveredDays }: the last expiry date among the stock that will be
 * left over, and how many days from today that is. Stock left over on its expiry
 * date means every day before it was served.
 */
function usableStock({ batches, now, horizonDays, waitingQuantity, expectedQuantity }) {
  const today = manilaDateString(now);
  const lastDay = addDays(today, horizonDays - 1);
  let arrivingLaterQuantity = 0;
  const pool = [];
  for (const data of batches) {
    const free = allocatableUnits(data, now);
    if (free === 0) continue;
    const arrival = isoDateOnly(data.arrivalDate);
    if (arrival !== null && arrival > lastDay) {
      arrivingLaterQuantity += free;
      continue;
    }
    const expiry = isoDateOnly(data.expiryDate);
    pool.push({ free, expiry, usableDays: daysBetween(today, expiry) });
  }
  pool.sort((a, b) => a.usableDays - b.usableDays);

  const freeQuantity = pool.reduce((sum, b) => sum + b.free, 0);
  let usableQuantity = 0;
  let expiringBy = null;
  let coveredDays = 0;
  for (const batch of pool) {
    if (expectedQuantity === null || batch.usableDays >= horizonDays) {
      usableQuantity += batch.free;
      continue;
    }
    const needUntilExpiry = waitingQuantity + Math.floor((expectedQuantity * batch.usableDays) / horizonDays);
    const used = Math.min(batch.free, Math.max(0, needUntilExpiry - usableQuantity));
    usableQuantity += used;
    if (used < batch.free) {
      expiringBy = batch.expiry;
      coveredDays = batch.usableDays;
    }
  }
  return { freeQuantity, usableQuantity, expiringQuantity: freeQuantity - usableQuantity, arrivingLaterQuantity, expiringBy, coveredDays };
}

/** Vials to order for one assessed vaccine, or null when there is nothing to base it on. */
function suggestedQuantity(assessed) {
  // Waiting orders are a known need, with or without enough sales history.
  if (assessed.totalProjectedShortageQuantity === null) {
    return assessed.currentBackorderShortageQuantity > 0 ? assessed.currentBackorderShortageQuantity : null;
  }
  if (assessed.totalProjectedShortageQuantity > 0) return assessed.totalProjectedShortageQuantity;
  // Running low: the period is covered, so only bring back a week to spare.
  const { remainingAfterHorizonQuantity: left, oneWeekDemandQuantity: week } = assessed.calculation;
  return Math.max(0, week - left);
}

/**
 * Every vaccine's suggestion for 7, 30 and 90 days (pure).
 *
 * [run] latest inventoryAnalyticsRuns document or null; [forecasts] that run's
 * inventoryForecasts documents. Both give the sales history only: their stock
 * figures are never used. The rest is live: arrays of { id, data }.
 */
function buildSuggestedOrders({ run, forecasts, orders, batches, vaccines, configs, now }) {
  const engine = createWeightedMovingAverageEngine();
  const asOfDate = manilaDateString(now);
  const storedByVaccine = new Map();
  for (const { data } of forecasts) {
    if (run && data.runId === run.runId && data.horizonDays === run.primaryHorizonDays) storedByVaccine.set(data.vaccineId, data);
  }
  const batchesById = new Map(batches.map((b) => [b.id, b.data]));
  const waiting = backorderedByProduct(orders, createProductCatalog({ vaccines, batchesById }));
  const stock = stockByProduct({ batches, now });
  const configsById = new Map(configs.map((c) => [c.id, c.data]));
  const batchesByVaccine = new Map();
  for (const { data } of batches) {
    if (!data?.vaccineId) continue;
    batchesByVaccine.set(data.vaccineId, [...(batchesByVaccine.get(data.vaccineId) ?? []), data]);
  }

  const suggestions = [];
  for (const { id: vaccineId, data: vaccine } of vaccines) {
    const waitingQuantity = waiting.get(vaccineId) ?? 0;
    // An archived vaccine is not ordered any more, unless someone still waits for it.
    if (isVaccineArchived(vaccine) && waitingQuantity === 0) continue;
    const stored = storedByVaccine.get(vaccineId) ?? null;
    const history = Array.isArray(stored?.weeklyHistory) ? stored.weeklyHistory : [];
    const productBatches = batchesByVaccine.get(vaccineId) ?? [];
    const inconsistent = stock.get(vaccineId)?.inconsistentBatchCount ?? 0;

    for (const horizonDays of HORIZONS) {
      const assess = (availableQuantity) => assessProduct({
        engine,
        history,
        horizonDays,
        stock: { availableQuantity },
        backorderedQuantity: waitingQuantity,
        config: configsById.get(vaccineId) ?? null,
        vaccineId,
        asOfDate,
      });
      // The expected need does not depend on stock; it decides how much stock is usable.
      const expectedQuantity = assess(0).prediction.predictedQuantity;
      const usable = usableStock({ batches: productBatches, now, horizonDays, waitingQuantity, expectedQuantity });
      const assessed = assess(usable.usableQuantity);
      const { prediction } = assessed;
      const left = Math.max(0, usable.usableQuantity - waitingQuantity);
      const quantityLasts = expectedQuantity > 0 ? Math.floor((left * horizonDays) / expectedQuantity) : null;

      const notes = (stored?.dataQualityWarnings ?? []).filter((w) => !RECOMPUTED_NOTES.has(w.code));
      if (expectedQuantity === null) notes.push({ code: WARNING.INSUFFICIENT_HISTORY });
      if (assessed.allocationMayBePending) notes.push({ code: WARNING.ALLOCATION_MAY_BE_PENDING });
      if (inconsistent > 0) notes.push({ code: WARNING.INVENTORY_INCONSISTENCY, count: inconsistent });

      suggestions.push({
        forecastId: `${vaccineId}__${AREA_ALL}__${horizonDays}d`,
        runId: run?.runId ?? null,
        vaccineId,
        vaccineNameSnapshot: vaccine?.vaccineName ?? null,
        skuSnapshot: vaccine?.internalSku ?? null,
        horizonDays,
        suggestedQuantity: suggestedQuantity(assessed),
        predictedDemandQuantity: expectedQuantity,
        freeQuantity: usable.freeQuantity,
        expiringQuantity: usable.expiringQuantity,
        expiringBy: usable.expiringBy,
        arrivingLaterQuantity: usable.arrivingLaterQuantity,
        availableQuantity: usable.usableQuantity,
        backorderedQuantity: waitingQuantity,
        currentBackorderShortageQuantity: assessed.currentBackorderShortageQuantity,
        forecastShortageQuantity: assessed.forecastShortageQuantity,
        totalProjectedShortageQuantity: assessed.totalProjectedShortageQuantity,
        recommendedReorderQuantity: assessed.recommendedReorderQuantity,
        // Whole days the usable stock lasts after the waiting orders are served.
        lastsDays: quantityLasts === null ? null : Math.max(quantityLasts, usable.coveredDays),
        // True when the stock ends because it expires, not because it is sold.
        endsByExpiry: quantityLasts !== null && usable.coveredDays > 0 && usable.coveredDays >= quantityLasts,
        stockoutRiskLevel: assessed.stockoutRiskLevel,
        riskBasis: assessed.riskBasis,
        seasonAdjustment: assessed.seasonAdjustment,
        calculation: assessed.calculation,
        confidenceLevel: expectedQuantity === null ? "insufficient" : stored.confidenceLevel,
        usableWeekCount: prediction.usableWeekCount,
        sampleOrderCount: stored?.sampleOrderCount ?? 0,
        weeklyHistory: history.slice(-WEEKS_RETURNED),
        explanationFactors: prediction.explanationFactors,
        dataQualityWarnings: notes,
        trainingWindowStart: stored?.trainingWindowStart ?? null,
        trainingWindowEnd: stored?.trainingWindowEnd ?? null,
        advisoryOnly: true,
      });
    }
  }

  return {
    asOfDate,
    checkedAtMs: now.getTime(),
    // Where the sales history came from; null when no run has been made yet.
    salesHistory: run
      ? {
          runId: run.runId,
          salesUpTo: run.trainingWindowEnd ?? null,
          updatedAtMs: toDate(run.generatedAt)?.getTime() ?? null,
          notes: run.dataQualityWarnings ?? [],
        }
      : null,
    suggestions,
  };
}

/** Admin only, like the stored forecasts (firestore.rules). Reads only. */
async function getSuggestedOrders({ db, uid, now = new Date() }) {
  requireRole(await loadUser(db, uid), "admin");
  const runSnap = await db.collection(ANALYTICS_COLLECTIONS.RUNS).orderBy("generatedAt", "desc").limit(1).get();
  const run = runSnap.empty ? null : runSnap.docs[0].data();
  const [forecasts, orders, batches, vaccines, configs] = await Promise.all([
    run ? db.collection(ANALYTICS_COLLECTIONS.FORECASTS).where("runId", "==", run.runId).get() : { docs: [] },
    db.collection("orders").where("status", "in", [...ALLOCATABLE_ORDER_STATUSES]).get(),
    db.collection("inventory").get(),
    db.collection("vaccines").get(),
    db.collection(ANALYTICS_COLLECTIONS.CONFIG).get(),
  ]);
  const docs = (snap) => snap.docs.map((d) => ({ id: d.id, data: d.data() }));
  return buildSuggestedOrders({
    run, forecasts: docs(forecasts), orders: docs(orders), batches: docs(batches), vaccines: docs(vaccines), configs: docs(configs), now,
  });
}

module.exports = { usableStock, buildSuggestedOrders, getSuggestedOrders };
