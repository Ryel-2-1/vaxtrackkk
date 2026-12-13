"use strict";

/**
 * Sales reports (2026-12-06): best sellers by SKU, Top 5 orders, and a Top 20
 * stock-planning shortlist. Pure: the caller reads the documents; this module
 * decides scope, period, counting and ranking, so every rule is testable and
 * the web, a callable or a script all get the same answer.
 *
 * EVERY CHOICE IS EXPLICIT (and pending client confirmation, see
 * docs/backend-pass-2026-12/reports-and-forecasting.md):
 *
 *   measure     what "best" means:
 *                 deliveredUnits   vials on DELIVERED orders      (proposed default)
 *                 revenueCentavos  VAT-inclusive charged total of DELIVERED lines
 *                 orderedUnits     vials on every order placed and not cancelled
 *   period      { from, to } inclusive Manila calendar dates (YYYY-MM-DD). The
 *               date that places an order in the period depends on the measure:
 *               delivered measures use deliveredAt, orderedUnits uses createdAt.
 *               Max 366 days per report.
 *   scope       who sees what (scopeFor):
 *                 admin, dispatcher  every order
 *                 salesrep           only orders they placed (createdByUid) — proposed
 *                 rider / other      refused
 *   identity    the business identifier is the SKU (vaccines.internalSku). Lines
 *               resolve to a product with inventoryAnalytics.resolveLineProduct
 *               (productKey → vaccineId → batch → exact SKU); the product's
 *               CURRENT internalSku names it, else the SKU snapshotted on the
 *               line, else "NO-SKU:<vaccineId>" (flagged, never merged). The
 *               Firestore document references are kept alongside.
 *   ties        broken by SKU (A→Z) for products, by order number for orders,
 *               so the same data always gives the same ranking.
 */

const { createProductCatalog, resolveLineProduct } = require("./inventoryAnalytics");
const { allocatableUnits } = require("./allocation");
const { PolicyError, isoDateOnly, manilaDateString } = require("./policy");

const MEASURES = Object.freeze({
  deliveredUnits: { dateField: "deliveredAt", statuses: ["delivered"], label: "Delivered vials" },
  revenueCentavos: { dateField: "deliveredAt", statuses: ["delivered"], label: "Delivered revenue (VAT inclusive)" },
  orderedUnits: {
    dateField: "createdAt",
    statuses: ["pending_dispatch", "assigned", "loading", "in_transit", "delayed", "delivered", "delivery_failed"],
    label: "Ordered vials (not cancelled)",
  },
});
const DEFAULT_MEASURE = "deliveredUnits";
const MAX_PERIOD_DAYS = 366;
const TOP_ORDERS = 5;
const SHORTLIST_SIZE = 20;

const invalid = (message) => new PolicyError("invalid-report-request", message);

/** Who may see which orders. Refuses roles without a reporting view. */
function scopeFor(user, uid) {
  const role = typeof user?.role === "string" ? user.role.trim().toLowerCase() : "";
  const status = typeof user?.status === "string" ? user.status.trim().toLowerCase() : "";
  if (status !== "approved") throw new PolicyError("not-approved", "Your account is not approved.");
  if (role === "admin" || role === "dispatcher") return { kind: "all" };
  if (role === "salesrep") return { kind: "own", uid };
  throw new PolicyError("wrong-role", "Reports are not available for this account.");
}

const daysBetween = (a, b) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000);

/** { measure, from, to } validated; defaults: deliveredUnits over the last 30 Manila days. */
function parseReportRequest(payload = {}, now = new Date()) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) throw invalid("Choose a reporting period.");
  const allowed = ["measure", "from", "to"];
  if (Object.keys(payload).some((k) => !allowed.includes(k))) throw invalid("Only a measure and a period may be sent.");
  const measure = payload.measure ?? DEFAULT_MEASURE;
  if (!Object.prototype.hasOwnProperty.call(MEASURES, measure)) throw invalid("Choose delivered vials, revenue or ordered vials.");
  const today = manilaDateString(now);
  const to = payload.to === undefined ? today : isoDateOnly(payload.to);
  const from = payload.from === undefined ? (() => {
    const d = new Date(`${to ?? today}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() - 29);
    return d.toISOString().slice(0, 10);
  })() : isoDateOnly(payload.from);
  if (!from || !to) throw invalid("Enter the period as calendar dates.");
  if (from > to) throw invalid("The period must start on or before its end.");
  if (daysBetween(from, to) + 1 > MAX_PERIOD_DAYS) throw invalid(`A report covers at most ${MAX_PERIOD_DAYS} days.`);
  return { measure, from, to };
}

/** Manila calendar date of a Firestore Timestamp / Date / millis, or null. */
function manilaDateOf(value) {
  let ms = null;
  if (value && typeof value.toMillis === "function") ms = value.toMillis();
  else if (value instanceof Date) ms = value.getTime();
  else if (Number.isFinite(value)) ms = value;
  return Number.isFinite(ms) ? manilaDateString(new Date(ms)) : null;
}

const normStatus = (s) => (typeof s === "string" ? s.trim().toLowerCase() : "");
const posInt = (v) => (Number.isInteger(v) && v > 0 ? v : 0);

/**
 * The orders a report counts: in scope, in a counted status, dated inside the
 * period by the measure's date field. [orders] are { id, data }.
 */
function ordersInReport(orders, { scope, measure, from, to }) {
  const rule = MEASURES[measure];
  return (Array.isArray(orders) ? orders : []).filter(({ data }) => {
    if (!data) return false;
    if (scope.kind === "own" && data.createdByUid !== scope.uid) return false;
    if (!rule.statuses.includes(normStatus(data.status))) return false;
    const date = manilaDateOf(data[rule.dateField]);
    return date !== null && date >= from && date <= to;
  });
}

/** The SKU label for a resolved product, with where it came from. */
function skuFor(vaccineId, line, vaccinesById) {
  const current = vaccinesById.get(vaccineId)?.internalSku;
  if (typeof current === "string" && current.trim()) return { sku: current.trim().toUpperCase(), skuSource: "catalog" };
  if (typeof line?.sku === "string" && line.sku.trim()) return { sku: line.sku.trim().toUpperCase(), skuSource: "order-line" };
  return { sku: `NO-SKU:${vaccineId}`, skuSource: "missing" };
}

function lineValue(line, measure) {
  if (measure === "revenueCentavos") {
    const total = line?.lineTotalCentavos;
    if (Number.isInteger(total) && total >= 0) return total;
    const unit = line?.unitPriceCentavos;
    return Number.isInteger(unit) && unit >= 0 ? unit * posInt(line?.quantity) : 0;
  }
  return posInt(line?.quantity);
}

/**
 * Best sellers by SKU. Returns { measure, from, to, rows, unresolvedLines }
 * with rows ranked by value (desc), then SKU (asc):
 *   { rank, sku, skuSource, vaccineIds, name, value, units, revenueCentavos, orderCount }
 */
function bestSellersBySku({ orders, vaccines, batches = [], scope, measure, from, to }) {
  const catalog = createProductCatalog({ vaccines, batchesById: new Map(batches.map((b) => [b.id, b.data])) });
  const vaccinesById = new Map(vaccines.map((v) => [v.id, v.data]));
  const bySku = new Map();
  let unresolvedLines = 0;
  for (const { data } of ordersInReport(orders, { scope, measure, from, to })) {
    const seenInOrder = new Set();
    for (const line of Array.isArray(data.items) ? data.items : []) {
      const { vaccineId } = resolveLineProduct(line, catalog);
      if (!vaccineId) {
        unresolvedLines += 1;
        continue;
      }
      const { sku, skuSource } = skuFor(vaccineId, line, vaccinesById);
      const row = bySku.get(sku) ?? { sku, skuSource, vaccineIds: new Set(), name: null, value: 0, units: 0, revenueCentavos: 0, orderCount: 0 };
      row.vaccineIds.add(vaccineId);
      row.name = row.name ?? (vaccinesById.get(vaccineId)?.vaccineName || vaccinesById.get(vaccineId)?.name || line?.name || null);
      row.value += lineValue(line, measure);
      row.units += posInt(line?.quantity);
      row.revenueCentavos += lineValue(line, "revenueCentavos");
      if (!seenInOrder.has(sku)) {
        row.orderCount += 1;
        seenInOrder.add(sku);
      }
      bySku.set(sku, row);
    }
  }
  const rows = [...bySku.values()]
    .map((r) => ({ ...r, vaccineIds: [...r.vaccineIds].sort() }))
    .sort((a, b) => b.value - a.value || (a.sku < b.sku ? -1 : a.sku > b.sku ? 1 : 0))
    .map((r, i) => ({ rank: i + 1, ...r }));
  return { measure, from, to, rows, unresolvedLines };
}

/**
 * Top orders in the period, by the order's value under the measure (vials, or
 * VAT-inclusive total for revenue). Rows: { rank, orderId, orderNumber, value,
 * units, totalCentavos, date, status }. Ties by order number.
 */
function topOrders({ orders, scope, measure, from, to, limit = TOP_ORDERS }) {
  const rule = MEASURES[measure];
  return {
    measure,
    from,
    to,
    rows: ordersInReport(orders, { scope, measure, from, to })
      .map(({ id, data }) => {
        const items = Array.isArray(data.items) ? data.items : [];
        const units = items.reduce((n, l) => n + posInt(l?.quantity), 0);
        const totalCentavos = Number.isInteger(data.finalTotalCentavos) ? data.finalTotalCentavos
          : Number.isInteger(data.subtotalCentavos) ? data.subtotalCentavos
          : items.reduce((n, l) => n + lineValue(l, "revenueCentavos"), 0);
        return {
          orderId: id,
          orderNumber: typeof data.orderNumber === "string" ? data.orderNumber : id,
          value: measure === "revenueCentavos" ? totalCentavos : units,
          units,
          totalCentavos,
          date: manilaDateOf(data[rule.dateField]),
          status: normStatus(data.status),
        };
      })
      .sort((a, b) => b.value - a.value || (a.orderNumber < b.orderNumber ? -1 : a.orderNumber > b.orderNumber ? 1 : 0))
      .slice(0, limit)
      .map((r, i) => ({ rank: i + 1, ...r })),
  };
}

/**
 * Top 20 items for stock planning: the best sellers by SKU, each with its
 * stock position now. ADVISORY: it ranks and informs; it allocates nothing and
 * reorders nothing until a stock-allocation rule is agreed with the client.
 *   { advisory: true, allocationRule: "pending-client-agreement", rows: [{ ...bestSeller,
 *     averageWeeklyUnits, freeUnits, reservedUnits, weeksOfCover, earliestExpiry }] }
 */
function stockPlanningShortlist({ orders, vaccines, batches = [], scope, measure, from, to, now = new Date(), size = SHORTLIST_SIZE }) {
  const sellers = bestSellersBySku({ orders, vaccines, batches, scope, measure, from, to });
  const weeks = Math.max(1, (daysBetween(from, to) + 1) / 7);
  const today = manilaDateString(now);
  const stockByVaccine = new Map();
  for (const { data } of batches) {
    if (!data || typeof data.vaccineId !== "string") continue;
    const s = stockByVaccine.get(data.vaccineId) ?? { free: 0, reserved: 0, earliestExpiry: null };
    s.free += allocatableUnits(data, now);
    const reserved = Number.isInteger(data.reservedQuantity) && data.reservedQuantity > 0 ? data.reservedQuantity : 0;
    s.reserved += reserved;
    const expiry = isoDateOnly(data.expiryDate);
    if (expiry && expiry > today && allocatableUnits(data, now) + reserved > 0 && (!s.earliestExpiry || expiry < s.earliestExpiry)) s.earliestExpiry = expiry;
    stockByVaccine.set(data.vaccineId, s);
  }
  return {
    advisory: true,
    allocationRule: "pending-client-agreement",
    measure,
    from,
    to,
    unresolvedLines: sellers.unresolvedLines,
    rows: sellers.rows.slice(0, size).map((r) => {
      const stock = r.vaccineIds.reduce((acc, id) => {
        const s = stockByVaccine.get(id);
        if (!s) return acc;
        return {
          free: acc.free + s.free,
          reserved: acc.reserved + s.reserved,
          earliestExpiry: !acc.earliestExpiry || (s.earliestExpiry && s.earliestExpiry < acc.earliestExpiry) ? s.earliestExpiry ?? acc.earliestExpiry : acc.earliestExpiry,
        };
      }, { free: 0, reserved: 0, earliestExpiry: null });
      const averageWeeklyUnits = Math.round((r.units / weeks) * 10) / 10;
      return {
        ...r,
        averageWeeklyUnits,
        freeUnits: stock.free,
        reservedUnits: stock.reserved,
        weeksOfCover: averageWeeklyUnits > 0 ? Math.round((stock.free / averageWeeklyUnits) * 10) / 10 : null,
        earliestExpiry: stock.earliestExpiry,
      };
    }),
  };
}

module.exports = {
  MEASURES,
  DEFAULT_MEASURE,
  MAX_PERIOD_DAYS,
  TOP_ORDERS,
  SHORTLIST_SIZE,
  scopeFor,
  parseReportRequest,
  manilaDateOf,
  ordersInReport,
  skuFor,
  bestSellersBySku,
  topOrders,
  stockPlanningShortlist,
};
