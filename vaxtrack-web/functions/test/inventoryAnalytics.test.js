"use strict";

// AI Inventory Analytics — Phase 1 pure modules: demand, stock, weekly history,
// the baseline forecast engine, risk/reorder, the output contract and the plan.
// The emulator suite (test/integration/inventoryAnalytics.test.js) covers the
// generator's writes against a real Firestore.

const test = require("node:test");
const assert = require("node:assert/strict");
const A = require("../src/inventoryAnalytics");
const E = require("../src/forecastEngine");
const R = require("../src/analyticsRisk");
const RUN = require("../src/inventoryAnalyticsRun");

// As of Friday 2026-10-09 (Manila). Current week starts Mon 2026-10-05, so the
// last complete week is 2026-09-28 … 2026-10-04.
const NOW = new Date("2026-10-09T04:00:00.000Z");
const ts = (iso) => ({ toDate: () => new Date(iso) });

const line = (over = {}) => ({ productKey: "vacA", quantity: 10, reservedQuantity: 0, backorderedQuantity: 10, ...over });
const order = (id, over = {}) => ({
  id,
  data: {
    status: "delivered",
    requestedDeliveryDate: "2026-09-29",
    createdAt: ts("2026-09-20T02:00:00Z"),
    items: [line({ reservedQuantity: 10, backorderedQuantity: 0 })],
    ...over,
  },
});
const batch = (id, over = {}) => ({
  id,
  data: {
    vaccineId: "vacA",
    quantity: 100,
    reservedQuantity: 0,
    status: "OK",
    expiryDate: "2027-12-31",
    arrivalDate: "2026-06-01",
    ...over,
  },
});
// The vaccine catalog the resolver checks every identity against.
const CATALOG = [
  { id: "vacA", data: { vaccineName: "Vaccine A", internalSku: "SKU-A" } },
  { id: "vacB", data: { vaccineName: "Vaccine B", internalSku: "SKU-B" } },
  { id: "vacZ", data: { vaccineName: "Vaccine Z", internalSku: "SKU-Z" } },
];
const demandOf = (orders, batches = [], vaccines = CATALOG) =>
  A.extractDemand({ orders, batchesById: new Map(batches.map((b) => [b.id, b.data])), vaccines });
const total = (lines) => lines.reduce((s, l) => s + l.quantity, 0);
const engine = E.createWeightedMovingAverageEngine();
const weeks = (...qs) => qs.map((quantity, i) => ({ weekStart: A.addDays("2026-01-05", 7 * i), quantity }));

// ---------------------------------------------------------------- demand

test("1 · delivered orders count their REQUESTED quantity", () => {
  const d = demandOf([order("o1", { items: [line({ quantity: 12, reservedQuantity: 12, backorderedQuantity: 0 })] })]);
  assert.equal(total(d.lines), 12);
  assert.equal(d.counts.ordersCounted, 1);
});

test("2/3 · an active, partially reserved backorder counts its full request — once", () => {
  const o = order("o1", {
    status: "pending_dispatch",
    allocationVersion: 2,
    allocationOpen: true,
    allocationState: "partially_reserved",
    items: [line({ quantity: 10, reservedQuantity: 4, backorderedQuantity: 6 })],
  });
  const d = demandOf([o]);
  assert.deepEqual(d.lines.map((l) => [l.orderId, l.quantity]), [["o1", 10]], "requested, not reserved; one line");
  assert.equal(A.backorderedByProduct([o]).get("vacA"), 6, "the unreserved part is the active backorder");
});

test("every included status counts; multi-line orders count each line once", () => {
  const statuses = ["pending_dispatch", "assigned", "loading", "in_transit", "delayed", "delivered", "delivery_failed", "Completed", "In Transit"];
  const orders = statuses.map((status, i) => order(`o${i}`, { status }));
  assert.equal(demandOf(orders).lines.length, statuses.length);
  const two = order("m", { items: [line({ quantity: 3 }), line({ productKey: "vacB", quantity: 4 })] });
  assert.deepEqual(demandOf([two]).lines.map((l) => [l.vaccineId, l.quantity]), [["vacA", 3], ["vacB", 4]]);
});

test("5 · cancelled orders are excluded and reported", () => {
  const d = demandOf([order("c1", { status: "cancelled" }), order("c2", { status: "canceled" }), order("ok")]);
  assert.equal(total(d.lines), 10);
  assert.equal(d.warnings.count(A.WARNING.CANCELLED_EXCLUDED), 2);
});

test("an order with a missing or unknown status is excluded, never guessed", () => {
  const d = demandOf([order("x1", { status: undefined }), order("x2", { status: "rejected" }), order("x3", { status: "pending" })]);
  assert.equal(d.lines.length, 0);
  assert.equal(d.warnings.count(A.WARNING.UNRECOGNISED_STATUS), 3);
});

test("6 · a failed and requeued delivery is the SAME order document — counted once", () => {
  const failed = order("f1", { status: "delivery_failed" });
  const requeued = order("f1", { status: "pending_dispatch", allocationVersion: 2, allocationOpen: true });
  assert.equal(demandOf([failed]).lines.length, 1);
  assert.equal(demandOf([requeued]).lines.length, 1);
  // Demand is read from order documents only: the extractor has no input for
  // status events, reservations or allocation events, so they cannot add to it.
  assert.equal(A.extractDemand.length, 1, "one argument object: orders (+ batches for product lookup)");
});

test("7 · the requested delivery date is preferred over createdAt", () => {
  const [l] = demandOf([order("o1", { requestedDeliveryDate: "2026-09-30", createdAt: ts("2026-08-01T02:00:00Z") })]).lines;
  assert.deepEqual([l.date, l.dateSource], ["2026-09-30", "requested_delivery_date"]);
  const [c] = demandOf([order("o2", { requestedDeliveryDate: "2026-02-31", createdAt: ts("2026-08-01T20:00:00Z") })]).lines;
  // An impossible date is not used; createdAt in MANILA (UTC+8) is 2026-08-02.
  assert.deepEqual([c.date, c.dateSource], ["2026-08-02", "created_at"]);
});

test("8 · no usable date at all: the line is excluded with a warning — never 'today'", () => {
  const d = demandOf([order("o1", { requestedDeliveryDate: null, createdAt: null })]);
  assert.equal(d.lines.length, 0);
  assert.equal(d.warnings.count(A.WARNING.MISSING_ORDER_DATE), 1);
});

test("9 · negative, zero, fractional and non-numeric quantities are rejected", () => {
  for (const quantity of [-5, 0, 1.5, "10", null, undefined, Number.NaN, 2000000]) {
    const d = demandOf([order("o1", { items: [line({ quantity })] })]);
    assert.equal(d.lines.length, 0, String(quantity));
    assert.equal(d.warnings.count(A.WARNING.INVALID_QUANTITY), 1, String(quantity));
  }
});

test("product identity: a line with no deterministic identity is excluded and reported", () => {
  const legacy = order("o1", { items: [{ inventoryId: "b1", quantity: 5 }] });
  assert.equal(demandOf([legacy], [batch("b1", { vaccineId: "vacZ" })]).lines[0].vaccineId, "vacZ");
  const unknown = demandOf([order("o2", { items: [{ name: "Some vaccine", quantity: 5 }] })]);
  assert.equal(unknown.lines.length, 0);
  assert.equal(unknown.warnings.count(A.WARNING.MISSING_PRODUCT_ID), 1);
});

test("warnings carry codes, counts and opaque document ids only", () => {
  const d = demandOf([order("ord-1", { status: "cancelled", clinicName: "Private Clinic", createdByEmail: "rep@x.test" })]);
  const json = JSON.stringify(d.warnings.list());
  assert.match(json, /ord-1/);
  assert.doesNotMatch(json, /Private Clinic|rep@x\.test/);
});

// ---------------------------------------------------------------- weekly history

test("10 · weekly bucketing is Monday-based, consecutive and deterministic", () => {
  assert.equal(A.weekStartOf("2026-10-04"), "2026-09-28"); // Sunday → its Monday
  assert.equal(A.weekStartOf("2026-10-05"), "2026-10-05"); // Monday
  const window = A.trainingWindowFor(NOW);
  assert.deepEqual([window.asOfDate, window.lastWeekStart, window.windowEnd], ["2026-10-09", "2026-09-28", "2026-10-04"]);
  const lines = [
    { orderId: "a", vaccineId: "vacA", quantity: 5, date: "2026-09-15" },
    { orderId: "b", vaccineId: "vacA", quantity: 7, date: "2026-09-20" }, // Sunday, same week as 09-15
    { orderId: "c", vaccineId: "vacA", quantity: 2, date: "2026-10-01" },
    { orderId: "d", vaccineId: "vacA", quantity: 99, date: "2026-10-06" }, // current week: not history
  ];
  const first = A.weeklySeries({ lines, window });
  assert.deepEqual(first.series, [
    { weekStart: "2026-09-14", quantity: 12 },
    { weekStart: "2026-09-21", quantity: 0 },
    { weekStart: "2026-09-28", quantity: 2 },
  ]);
  assert.equal(first.outsideWindowLines, 1);
  assert.deepEqual(A.weeklySeries({ lines: [...lines].reverse(), window }), first, "input order does not matter");
});

test("history starts at the product's first batch arrival when that is earlier than its first order", () => {
  const window = A.trainingWindowFor(NOW);
  const { series } = A.weeklySeries({ lines: [], firstArrivalDate: "2026-09-02", window });
  assert.deepEqual(series.map((w) => w.quantity), [0, 0, 0, 0, 0]);
  assert.equal(series[0].weekStart, "2026-08-31");
  // Never more than 52 weeks.
  assert.equal(A.weeklySeries({ lines: [], firstArrivalDate: "2020-01-01", window }).series.length, A.MAX_TRAINING_WEEKS);
});

// ---------------------------------------------------------------- engine

test("11 · the weighted moving average is the documented integer formula, and deterministic", () => {
  const h = weeks(10, 20, 30, 40);
  // weights 1..4: (10 + 40 + 90 + 160) / 10 = 30 vials/week.
  const p = engine.predict(h, 7);
  assert.equal(p.predictedQuantity, 30);
  assert.equal(engine.predict(h, 30).predictedQuantity, 129); // 30 × 30 / 7 = 128.57 → 129
  assert.equal(p.weeklyRate, 30);
  for (let i = 0; i < 5; i += 1) assert.deepEqual(engine.predict(h, 30), engine.predict(h, 30));
  // Only the last 8 weeks are used; recent weeks weigh more than old ones.
  const long = weeks(1000, 1000, 0, 0, 0, 0, 0, 0, 0, 8);
  assert.equal(engine.predict(long, 7).predictedQuantity, 2); // 8×8/36 = 1.78 → 2; the 1000s fell out
  assert.ok(engine.predict(weeks(0, 0, 0, 40), 7).predictedQuantity > engine.predict(weeks(40, 0, 0, 0), 7).predictedQuantity);
});

test("12 · fewer than four usable weeks: insufficient — no forecast", () => {
  for (const n of [0, 1, 2, 3]) {
    const p = engine.predict(weeks(...Array(n).fill(5)), 30);
    assert.deepEqual([p.predictedQuantity, p.confidenceLevel], [null, "insufficient"], String(n));
  }
});

test("confidence is coverage, not probability: 4–7 low, 8–25 medium, 26+ high", () => {
  assert.deepEqual([3, 4, 7, 8, 25, 26, 52].map(E.confidenceFromWeeks), [
    "insufficient", "low", "low", "medium", "medium", "high", "high",
  ]);
  assert.deepEqual(["high", "medium", "low", "insufficient"].map(E.downgradeConfidence), ["medium", "low", "low", "insufficient"]);
});

test("13/14 · zero history forecasts zero; no history ever forecasts below zero", () => {
  assert.equal(engine.predict(weeks(0, 0, 0, 0, 0, 0), 90).predictedQuantity, 0);
  let seed = 7;
  const rnd = (n) => ((seed = (seed * 48271) % 2147483647) % n);
  for (let k = 0; k < 300; k += 1) {
    const h = weeks(...Array.from({ length: 4 + rnd(30) }, () => rnd(500)));
    for (const horizon of A.HORIZONS) {
      const q = engine.predict(h, horizon).predictedQuantity;
      assert.ok(Number.isSafeInteger(q) && q >= 0);
    }
  }
  assert.throws(() => engine.predict(weeks(1, 2, 3, -1), 7), RangeError);
});

test("the engine implements the ForecastEngine interface and is labelled baseline, not ML", () => {
  assert.equal(E.assertForecastEngine(engine), engine);
  assert.equal(engine.label, "Baseline forecasting");
  assert.match(engine.predict(weeks(1, 1, 1, 1), 7).explanationFactors[0].value, /Not a trained machine-learning model/);
  assert.throws(() => E.assertForecastEngine({ engineType: "x", version: "1", label: "y" }), /predict/);
});

// ---------------------------------------------------------------- stock

test("15/16/17 · available excludes reserved, return-pending, quarantined, expired and unusable batches", () => {
  const stock = A.stockByProduct({
    now: NOW,
    batches: [
      batch("b1", { quantity: 100, reservedQuantity: 30, returnPendingQuantity: 5, quarantinedQuantity: 5 }), // 60
      batch("b2", { quantity: 50, expiryDate: "2026-10-08" }), // expired yesterday (Manila)
      batch("b3", { quantity: 40, status: "Quarantined" }), // unusable status
      batch("b4", { quantity: 20, expiryDate: null }), // undated
    ],
  }).get("vacA");
  assert.equal(stock.availableQuantity, 60);
  assert.equal(stock.reservedQuantity, 30);
  assert.equal(stock.returnPendingQuantity, 5);
  assert.equal(stock.onHandQuantity, 210);
  assert.equal(stock.unavailableBatchCount, 3);
});

test("an inconsistent batch counts as unavailable and is reported", () => {
  const warnings = A.createWarningLog();
  const stock = A.stockByProduct({
    now: NOW,
    warnings,
    batches: [batch("bad1", { quantity: 10, reservedQuantity: 20 }), batch("bad2", { quantity: "120" }), batch("bad3", { quantity: 200000000 })],
  }).get("vacA");
  assert.equal(stock.availableQuantity, 0);
  assert.equal(warnings.count(A.WARNING.INVENTORY_INCONSISTENCY), 3);
  assert.equal(stock.inconsistentBatchCount, 3);
});

// ---------------------------------------------------------------- risk + reorder

// Season settings (2026-11-10). No busy months: the forecast is the baseline.
const config = (over = {}) => ({
  vaccineId: "vacA",
  busyMonths: [],
  busyIncreasePercent: 0,
  updatedAt: ts("2026-10-01T00:00:00Z"),
  updatedByUid: "admin1",
  ...over,
});
const assess = (over = {}) =>
  R.assessProduct({
    engine,
    history: weeks(70, 70, 70, 70, 70, 70, 70, 70), // 10 vials/day
    horizonDays: 30,
    stock: { availableQuantity: 400, reservedQuantity: 0 },
    backorderedQuantity: 0,
    config: config(),
    vaccineId: "vacA",
    ...over,
  });

test("18 · backorders add to the projected shortage", () => {
  const none = assess({ stock: { availableQuantity: 300, reservedQuantity: 0 } }); // forecast 300
  assert.equal(none.totalProjectedShortageQuantity, 0);
  // 25 backordered can be served from 300; the 300 forecast then lacks 25.
  const withBackorder = assess({ stock: { availableQuantity: 300, reservedQuantity: 0 }, backorderedQuantity: 25 });
  assert.deepEqual(
    [withBackorder.currentBackorderShortageQuantity, withBackorder.forecastShortageQuantity, withBackorder.totalProjectedShortageQuantity],
    [0, 25, 25]
  );
  assert.deepEqual([withBackorder.stockoutRiskLevel, withBackorder.riskBasis], ["high", "forecast_shortage"]);
});

test("19 · without season settings the forecast is the baseline, and a shortage is still a shortage", () => {
  for (const [cfg, status] of [[null, "missing"], [config(), "complete"], [config({ busyMonths: [13] }), "invalid"]]) {
    const r = assess({ config: cfg, asOfDate: "2026-10-09" });
    assert.equal(r.configStatus, status);
    assert.equal(r.calculation.predictedDemandQuantity, 300, status);
    assert.equal(r.seasonAdjustment.source, "none", status);
  }
  assert.equal(assess({ config: null, stock: { availableQuantity: 10, reservedQuantity: 0 } }).stockoutRiskLevel, "high");
});

test("20 · the suggested order covers the period: forecast + backordered − available − incoming, ≥ 0", () => {
  // forecast 300; backordered 15; available 100 → 215.
  const r = assess({ stock: { availableQuantity: 100, reservedQuantity: 0 }, backorderedQuantity: 15 });
  assert.equal(r.recommendedReorderQuantity, 300 + 15 - 100 - 0);
  assert.equal(r.recommendedReorderQuantity, r.totalProjectedShortageQuantity);
  // Plenty of stock: zero, never negative.
  assert.equal(assess({ stock: { availableQuantity: 5000, reservedQuantity: 0 } }).recommendedReorderQuantity, 0);
  // No forecast, no suggestion.
  assert.equal(assess({ history: weeks(5, 5) }).recommendedReorderQuantity, null);
});

test("21 · each risk level's reason is built from its stored figures", () => {
  const high = assess({ stock: { availableQuantity: 250, reservedQuantity: 0 }, backorderedQuantity: 10 });
  const c = high.calculation;
  assert.equal(high.stockoutRiskLevel, "high");
  assert.equal(high.riskBasis, "forecast_shortage");
  assert.ok(high.stockoutRiskReason.includes(`Forecast shortage of ${c.forecastShortageQuantity} vials within 30 days`));
  assert.ok(high.stockoutRiskReason.includes(`forecast ${c.predictedDemandQuantity} + backordered ${c.backorderedQuantity}`));
  assert.ok(high.stockoutRiskReason.includes(`available ${c.availableQuantity}`));
  assert.equal(c.totalProjectedShortageQuantity, c.predictedDemandQuantity + c.backorderedQuantity - c.availableQuantity);
  assert.equal(c.totalProjectedShortageQuantity, c.currentBackorderShortageQuantity + c.forecastShortageQuantity);

  // Covered, but less than one more week of orders (70) left after the 30 days.
  const medium = assess({ stock: { availableQuantity: 310, reservedQuantity: 0 } }); // 10 left
  assert.deepEqual([medium.stockoutRiskLevel, medium.riskBasis], ["medium", "runs_low"]);
  assert.equal(medium.calculation.oneWeekDemandQuantity, 70);
  assert.ok(medium.stockoutRiskReason.includes("leaving 10 vials — less than one more week of expected orders (70)"));

  const low = assess(); // 100 left ≥ 70
  assert.deepEqual([low.stockoutRiskLevel, low.riskBasis], ["low", "covered"]);
  assert.ok(low.stockoutRiskReason.includes("leaves 100 vials, at least one more week of expected orders (70)"));

  const unknown = assess({ history: weeks(5, 5) });
  assert.equal(unknown.stockoutRiskLevel, "unknown");
  assert.match(unknown.stockoutRiskReason, /Insufficient history: 2 usable weeks/);
  assert.equal(unknown.recommendedReorderQuantity, null);
});

test("30 · season settings validation mirrors the rules: distinct months 1–12, increase 0–300, Admin stamp", () => {
  assert.equal(R.validateAnalyticsConfig(config(), "vacA").ok, true);
  assert.equal(R.validateAnalyticsConfig(config({ busyMonths: [11, 12], busyIncreasePercent: 50 }), "vacA").ok, true);
  for (const bad of [
    config({ busyMonths: [0] }),
    config({ busyMonths: [13] }),
    config({ busyMonths: [12, 12] }),
    config({ busyMonths: [1.5] }),
    config({ busyMonths: "12" }),
    config({ busyIncreasePercent: -1 }),
    config({ busyIncreasePercent: 301 }),
    config({ busyIncreasePercent: 2.5 }),
    config({ updatedByUid: "" }),
    config({ leadTimeDays: 14 }), // the removed reorder settings are not accepted
    config({ extra: 1 }),
  ]) {
    assert.equal(R.validateAnalyticsConfig(bad, "vacA").ok, false, JSON.stringify(bad));
  }
  assert.equal(R.validateAnalyticsConfig(config(), "otherVaccine").ok, false, "doc id must match");
});

// ---------------------------------------------------------------- plan + contract

const planInput = () => ({
  now: NOW,
  orders: Array.from({ length: 10 }, (_, i) =>
    order(`o${i}`, { requestedDeliveryDate: A.addDays("2026-07-27", 7 * i), items: [line({ quantity: 70, reservedQuantity: 70, backorderedQuantity: 0 })] })
  ),
  // Arrived the same week as the first order, so the history is exactly 10 weeks.
  batches: [batch("b1", { quantity: 500, arrivalDate: "2026-07-27" })],
  vaccines: [
    { id: "vacA", data: { vaccineName: "Moderna COVID-19 Vaccine (Bivalent, Original and Omicron BA.4/BA.5)", internalSku: "MOD-STG-001" } },
    { id: "vacB", data: { vaccineName: "Hepatitis B Vaccine" } },
  ],
  configs: [{ id: "vacA", data: config() }],
});

test("the plan is deterministic, honours the contract, and keys forecasts by vaccine + area + horizon", () => {
  const a = RUN.buildAnalyticsPlan(planInput());
  const b = RUN.buildAnalyticsPlan(planInput());
  assert.equal(RUN.canonicalJson(a), RUN.canonicalJson(b));
  assert.equal(a.runId, b.runId);
  assert.match(a.runId, /^2026-10-09-[0-9a-f]{16}$/);
  assert.deepEqual(a.forecasts.map((f) => f.id), [
    "vacA__all__7d", "vacA__all__30d", "vacA__all__90d", "vacB__all__7d", "vacB__all__30d", "vacB__all__90d",
  ]);
  for (const f of a.forecasts) {
    assert.deepEqual(E.validateForecastDocument(f.data), [], f.id);
    assert.equal(f.data.runId, a.runId);
    assert.equal(f.data.advisoryOnly, true);
  }
  const a30 = a.forecasts.find((f) => f.id === "vacA__all__30d").data;
  assert.equal(a30.vaccineNameSnapshot, "Moderna COVID-19 Vaccine (Bivalent, Original and Omicron BA.4/BA.5)", "never truncated");
  assert.equal(a30.skuSnapshot, "MOD-STG-001");
  assert.equal(a30.predictedDemandQuantity, 300);
  assert.equal(a30.usableWeekCount, 10);
  assert.equal(a30.sampleOrderCount, 10);
  assert.deepEqual([a30.trainingWindowStart, a30.trainingWindowEnd], ["2026-07-27", "2026-10-04"]);
  const b30 = a.forecasts.find((f) => f.id === "vacB__all__30d").data;
  assert.deepEqual([b30.predictedDemandQuantity, b30.confidenceLevel, b30.stockoutRiskLevel, b30.skuSnapshot], [null, "insufficient", "unknown", null]);
  assert.ok(b30.dataQualityWarnings.some((w) => w.code === A.WARNING.UNKNOWN_SKU));
  assert.deepEqual(a30.seasonAdjustment, { source: "none", percent: 0, busyMonths: [] });
  assert.equal(a30.recommendedReorderQuantity, 0, "500 in stock covers the 300 expected");
  assert.deepEqual(a.run.riskSummary, { high: 0, medium: 0, low: 1, unknown: 1 });
  assert.equal(a.run.seasonAdjustedCount, 0);
});

test("changing any input changes the run id; the same input never does", () => {
  const base = RUN.buildAnalyticsPlan(planInput()).runId;
  const changed = planInput();
  changed.batches[0].data.quantity = 499;
  assert.notEqual(RUN.buildAnalyticsPlan(changed).runId, base);
  const nextDay = { ...planInput(), now: new Date("2026-10-10T04:00:00.000Z") };
  assert.notEqual(RUN.buildAnalyticsPlan(nextDay).runId, base);
});

test("many lines without a date or product lower every confidence one level", () => {
  const input = planInput();
  input.orders.push(order("nodate1", { requestedDeliveryDate: null, createdAt: null }));
  input.orders.push(order("noprod1", { items: [{ quantity: 3 }] }));
  const plan = RUN.buildAnalyticsPlan(input); // 2 of 12 lines = 16.7% ≥ 10%
  assert.equal(plan.run.confidenceDowngraded, true);
  const a30 = plan.forecasts.find((f) => f.id === "vacA__all__30d").data;
  assert.equal(a30.confidenceLevel, "low", "10 weeks is medium, lowered to low");
  assert.ok(a30.dataQualityWarnings.some((w) => w.code === "confidence_lowered"));
});

test("the contract validator refuses fabricated or inconsistent documents", () => {
  const good = RUN.buildAnalyticsPlan(planInput()).forecasts[0].data;
  assert.deepEqual(E.validateForecastDocument(good), []);
  assert.ok(E.validateForecastDocument({ ...good, predictedDemandQuantity: -1 }).length > 0);
  assert.ok(E.validateForecastDocument({ ...good, stockoutRiskLevel: "red" }).length > 0);
  assert.ok(E.validateForecastDocument({ ...good, advisoryOnly: false }).length > 0);
  assert.ok(E.validateForecastDocument({ ...good, reorderConfigurationComplete: false, recommendedReorderQuantity: 5 }).length > 0);
  assert.ok(E.validateForecastDocument({ ...good, sampleData: true }).length > 0, "no extra fields");
});

// ---------------------------------------------------------------- generator options

test("22/23/24 · the generator's guards: production only with --production-approved, staging-only outside the emulator, apply needs --confirm", async () => {
  const { parseOptions, asOfInstant } = await import("../scripts/generateInventoryAnalytics.mjs");
  assert.throws(() => parseOptions([]), /--project is required/);
  assert.throws(() => parseOptions(["--project", "vaxtrack-bef1b"]), /production/);
  assert.throws(() => parseOptions(["--project", "vaxtrack-bef1b", "--production-approved"], { emulator: true }), /production/, "never in the emulator");
  assert.equal(parseOptions(["--project", "vaxtrack-bef1b", "--production-approved"]).apply, false, "approved production is still a dry run by default");
  assert.throws(() => parseOptions(["--project", "vaxtrack-bef1b", "--production-approved", "--apply"]), /--confirm/);
  assert.throws(() => parseOptions(["--project", "some-other"]), /only --project vaxtrack-staging/);
  const dry = parseOptions(["--project", "vaxtrack-staging"]);
  assert.deepEqual([dry.apply, dry.confirm], [false, null], "dry run by default");
  assert.throws(() => parseOptions(["--project", "vaxtrack-staging", "--apply"]), /--confirm/);
  assert.throws(() => parseOptions(["--project", "vaxtrack-staging", "--apply", "--confirm", "abc"]), /--confirm/);
  assert.deepEqual(parseOptions(["--project", "vaxtrack-staging", "--apply", "--confirm", "6"]).confirm, 6);
  assert.equal(parseOptions(["--project", "demo-x"], { emulator: true }).project, "demo-x");
  assert.throws(() => parseOptions(["--project", "vaxtrack-staging", "--as-of", "10/09/2026"]), /--as-of/);
  assert.equal(asOfInstant("2026-10-09").toISOString(), "2026-10-09T04:00:00.000Z");
});

// ---------------------------------------------------------------- imported sales history

const history = (id, over = {}) => ({ id, data: { vaccineId: "vacA", saleDate: "2026-09-29", quantity: 10, ...over } });

test("sales history counts as demand by the same rules as delivered orders", () => {
  const fromOrders = RUN.buildAnalyticsPlan(planInput());
  const input = planInput();
  const asHistory = RUN.buildAnalyticsPlan({
    ...input,
    orders: [],
    salesHistory: input.orders.map((o) => history(o.id, { saleDate: o.data.requestedDeliveryDate, quantity: 70 })),
  });
  const pick30 = (p) => p.forecasts.filter((f) => f.data.horizonDays === 30).map((f) => [f.data.vaccineId, f.data.predictedDemandQuantity]);
  assert.deepEqual(pick30(asHistory), pick30(fromOrders));
  assert.equal(asHistory.run.inputCounts.salesHistoryRead, 10);
  assert.equal(asHistory.run.inputCounts.linesCounted, 10);
});

test("sales history is never backordered; bad records are dropped with a warning", () => {
  const d = A.extractDemand({
    orders: A.salesHistoryDemandOrders([
      history("ok"),
      history("badDate", { saleDate: "2026-02-31" }),
      history("badQty", { quantity: 2.5 }),
      history("noProduct", { vaccineId: "unknown" }),
    ]),
    vaccines: CATALOG,
  });
  assert.deepEqual(d.lines.map((l) => [l.orderId, l.quantity, l.date]), [["salesHistory/ok", 10, "2026-09-29"]]);
  assert.equal(d.counts.linesExcluded, 3);
  const open = A.salesHistoryDemandOrders([history("h1")]);
  const catalog = A.createProductCatalog({ vaccines: CATALOG, batchesById: new Map() });
  assert.equal(A.backorderedByProduct(open, catalog).get("vacA") ?? 0, 0);
});

test("the run id covers sales history, and runs without history keep their id", () => {
  const base = RUN.buildAnalyticsPlan(planInput()).runId;
  assert.equal(RUN.buildAnalyticsPlan({ ...planInput(), salesHistory: [] }).runId, base);
  const withHistory = RUN.buildAnalyticsPlan({ ...planInput(), salesHistory: [history("h1")] }).runId;
  assert.notEqual(withHistory, base);
  assert.notEqual(RUN.buildAnalyticsPlan({ ...planInput(), salesHistory: [history("h1", { quantity: 11 })] }).runId, withHistory);
});

// ---------------------------------------------------------------- hardening

test("busy-season increase: a whole number from 0 to 300 — NaN, decimal, negative and oversized refused", () => {
  for (const ok of [0, 1, 50, 300]) {
    assert.equal(R.validateAnalyticsConfig(config({ busyIncreasePercent: ok }), "vacA").ok, true, String(ok));
  }
  for (const bad of [301, Number.NaN, 2.5, -1, Infinity, "20", 1e20]) {
    assert.equal(R.validateAnalyticsConfig(config({ busyIncreasePercent: bad }), "vacA").ok, false, String(bad));
  }
});

/** Rebuild every object with its keys in reverse order (same content). */
function reverseKeys(value) {
  if (Array.isArray(value)) return value.map(reverseKeys);
  if (value && typeof value === "object" && typeof value.toDate !== "function") {
    return Object.fromEntries(Object.keys(value).reverse().map((k) => [k, reverseKeys(value[k])]));
  }
  return value;
}
const runIdOf = (input) => RUN.buildAnalyticsPlan(input).runId;

test("run fingerprint: identical inputs give the same run id; key and document order never matter", () => {
  const base = runIdOf(planInput());
  assert.equal(runIdOf(planInput()), base);
  const shuffled = planInput();
  for (const key of ["orders", "batches", "vaccines", "configs"]) shuffled[key] = reverseKeys(shuffled[key]).reverse();
  assert.equal(runIdOf(shuffled), base, "object key order and document order");
  // A timestamp is fingerprinted by its instant, not by its object identity.
  const sameInstant = planInput();
  sameInstant.configs[0].data.updatedAt = ts("2026-10-01T00:00:00Z");
  assert.equal(runIdOf(sameInstant), base);
  // A field the analytics never reads does not change the run.
  const irrelevant = planInput();
  irrelevant.orders[0].data.clinicName = "Another clinic";
  irrelevant.orders[0].data.statusHistory = [{ status: "assigned" }];
  assert.equal(runIdOf(irrelevant), base);
  // NaN and null are different inputs.
  assert.notEqual(RUN.canonicalJson({ q: Number.NaN }), RUN.canonicalJson({ q: null }));
  assert.equal(RUN.canonicalJson({ b: 1, a: [2, { d: 3, c: 4 }] }), RUN.canonicalJson({ a: [2, { c: 4, d: 3 }], b: 1 }));
});

test("run fingerprint: every input that can change the output changes the run id", () => {
  const base = runIdOf(planInput());
  const variants = {
    "an order's quantity": (i) => { i.orders[0].data.items[0].quantity = 71; },
    "an order's status": (i) => { i.orders[0].data.status = "cancelled"; },
    "an order's requested date": (i) => { i.orders[0].data.requestedDeliveryDate = "2026-07-28"; },
    "a new order": (i) => { i.orders.push(order("extra")); },
    "inventory on hand": (i) => { i.batches[0].data.quantity = 499; },
    "inventory reserved": (i) => { i.batches[0].data.reservedQuantity = 1; },
    "inventory expiry": (i) => { i.batches[0].data.expiryDate = "2027-01-31"; },
    "vaccine SKU": (i) => { i.vaccines[0].data.internalSku = "MOD-STG-002"; },
    "vaccine name": (i) => { i.vaccines[1].data.vaccineName = "Hepatitis B Vaccine (Adult)"; },
    "busy months": (i) => { i.configs[0].data.busyMonths = [12]; },
    "busy increase": (i) => { i.configs[0].data.busyIncreasePercent = 10; },
    "a new configuration": (i) => { i.configs.push({ id: "vacB", data: { ...config(), vaccineId: "vacB" } }); },
    "the as-of date": (i) => { i.now = new Date("2026-10-10T04:00:00.000Z"); },
    "the engine version": (i) => { i.engine = { ...E.createWeightedMovingAverageEngine(), version: "wma-1.0.1" }; },
    "the engine type": (i) => { i.engine = { ...E.createWeightedMovingAverageEngine(), engineType: "baseline_other" }; },
  };
  const seen = new Set([base]);
  for (const [what, change] of Object.entries(variants)) {
    const input = planInput();
    change(input);
    const id = runIdOf(input);
    assert.notEqual(id, base, what);
    seen.add(id);
  }
  assert.equal(seen.size, Object.keys(variants).length + 1, "every change gives its own id");
});

test("the fingerprint covers inputs, horizons, window, engine and the calculation-contract version", () => {
  const plan = RUN.buildAnalyticsPlan(planInput());
  assert.equal(plan.run.calculationContractVersion, RUN.CALCULATION_CONTRACT_VERSION);
  const src = require("node:fs").readFileSync(require.resolve("../src/inventoryAnalyticsRun.js"), "utf8");
  const block = src.slice(src.indexOf("const contentFingerprint"), src.indexOf(".digest(\"hex\")"));
  for (const part of [
    "calculationContractVersion: CALCULATION_CONTRACT_VERSION", "engineType: engine.engineType", "modelVersion: engine.version",
    "horizons: [...HORIZONS]", "asOfDate: window.asOfDate", "trainingWindow", "inputs: normalizedInputs(", "outputs:",
  ]) {
    assert.ok(block.includes(part), part);
  }
  const inputs = RUN.normalizedInputs(planInput());
  assert.deepEqual(Object.keys(inputs.orders[0]).sort(), [
    "allocationOpen", "allocationVersion", "createdAt", "id", "items", "requestedDeliveryDate", "status",
  ]);
  assert.deepEqual(Object.keys(inputs.inventory[0]).sort(), [
    "arrivalDate", "createdAt", "expiryDate", "id", "quantity", "quarantinedQuantity", "reservedQuantity",
    "returnPendingQuantity", "status", "vaccineId",
  ]);
});

test("Phase 1 run limits are named internal application limits — not Firebase requirements", () => {
  assert.deepEqual(RUN.ANALYTICS_RUN_LIMITS, { maxForecastDocuments: 450, maxEstimatedPayloadBytes: 8 * 1024 * 1024 });
  assert.ok(RUN.ANALYTICS_RUN_LIMITS.maxEstimatedPayloadBytes < RUN.FIRESTORE_DOCUMENTED_REQUEST_LIMIT_BYTES, "below the documented 10 MiB request limit");
  const plan = (n) => ({ runId: "r", run: { runId: "r" }, forecasts: Array.from({ length: n }, (_, i) => ({ id: `f${i}`, data: { i } })) });
  assert.equal(RUN.runLimitProblem(plan(450)), null, "the configured cap itself is allowed");
  const over = RUN.runLimitProblem(plan(451));
  assert.match(over, /^Refusing: Phase 1 analytics run limit — this run has 451 forecast documents; the limit is 450/);
  assert.match(over, /\(an internal application safety limit, not a Firebase requirement\)\. Nothing was written\.$/);
  assert.doesNotMatch(over, /transaction limit|500-write|Firestore transaction/i);
});

test("the payload check is an application estimate of the serialized output", () => {
  const p = RUN.buildAnalyticsPlan(planInput());
  const expected =
    Buffer.byteLength(JSON.stringify({ id: p.runId, data: p.run }), "utf8") +
    p.forecasts.reduce((sum, f) => sum + Buffer.byteLength(JSON.stringify({ id: f.id, data: f.data }), "utf8"), 0);
  assert.equal(RUN.estimatePayloadBytes(p), expected, "UTF-8 JSON of the run + every forecast");
  assert.equal(RUN.runLimitProblem(p), null);
  const tight = RUN.runLimitProblem(p, { maxForecastDocuments: 450, maxEstimatedPayloadBytes: expected - 1 });
  assert.match(tight, /^Refusing: Phase 1 analytics run limit — estimated output payload .* MiB exceeds .* MiB/);
  assert.match(tight, /application estimate .* below Firestore's documented 10 MiB request limit; not an exact protobuf or index-size calculation\)\. Nothing was written\.$/);
  // Counted in UTF-8 bytes, not characters: four CJK characters (3 bytes each)
  // weigh more than four ASCII letters, 3 forecasts × 8 extra bytes each.
  const withName = (name) => {
    const input = planInput();
    input.vaccines[0].data.vaccineName = name;
    return RUN.estimatePayloadBytes(RUN.buildAnalyticsPlan(input));
  };
  assert.equal(withName("疫苗疫苗") - withName("abcd"), 3 * 8);
});

test("configuration audit metadata never changes the run id; calculation values always do", () => {
  const base = runIdOf(planInput());
  const resavedLater = planInput();
  resavedLater.configs[0].data.updatedAt = ts("2026-10-08T09:30:00Z");
  assert.equal(runIdOf(resavedLater), base, "same values re-saved at a different time");
  const otherAdmin = planInput();
  otherAdmin.configs[0].data.updatedByUid = "admin2";
  assert.equal(runIdOf(otherAdmin), base, "same values saved by a different Admin");
  for (const [what, change] of Object.entries({
    "busy months": (c) => { c.busyMonths = [11, 12]; },
    "busy increase": (c) => { c.busyIncreasePercent = 40; },
    // A missing stamp makes the config invalid, which changes the result.
    "audit stamp removed": (c) => { delete c.updatedByUid; },
  })) {
    const input = planInput();
    change(input.configs[0].data);
    assert.notEqual(runIdOf(input), base, what);
  }
  // The audit metadata is still kept on the run record.
  const plan = RUN.buildAnalyticsPlan(otherAdmin);
  assert.deepEqual(plan.run.configurationSnapshot, [{
    vaccineId: "vacA", busyMonths: [], busyIncreasePercent: 0, busyMonthlyVials: null,
    updatedAtMillis: Date.parse("2026-10-01T00:00:00Z"), updatedByUid: "admin2",
  }]);
  assert.deepEqual(RUN.CONFIG_CALCULATION_FIELDS, ["vaccineId", "busyMonths", "busyIncreasePercent", "busyMonthlyVials"]);
  const inputs = RUN.normalizedInputs(planInput());
  assert.ok(!("updatedAt" in inputs.configs[0]) && !("updatedByUid" in inputs.configs[0]));
});

test("monthly vial totals are recorded in forecasts and affect the run identity", () => {
  const input = planInput();
  input.configs[0].data = { vaccineId: "vacA", busyMonths: [10], busyMonthlyVials: 500,
    updatedAt: ts("2026-10-01T00:00:00Z"), updatedByUid: "admin" };
  const first = RUN.buildAnalyticsPlan(input);
  const forecast = first.forecasts.find((f) => f.data.vaccineId === "vacA" && f.data.horizonDays === 30).data;
  assert.equal(forecast.seasonAdjustment.monthlyVials, 500);
  assert.deepEqual(E.validateForecastDocument(forecast), []);
  assert.equal(first.run.configurationSnapshot[0].busyMonthlyVials, 500);
  input.configs[0].data.busyMonthlyVials = 600;
  const second = RUN.buildAnalyticsPlan(input);
  assert.notEqual(first.runId, second.runId);
  assert.notEqual(forecast.predictedDemandQuantity, second.forecasts.find((f) => f.id === first.forecasts.find((f) => f.data.vaccineId === "vacA" && f.data.horizonDays === 30).id).data.predictedDemandQuantity);
});

test("identical normalized inputs at the same as-of boundary stay retry-idempotent", () => {
  const ids = new Set();
  for (let i = 0; i < 5; i += 1) {
    const input = planInput();
    input.now = new Date(`2026-10-09T0${i}:00:00.000Z`); // same Manila day, different hour
    input.configs[0].data.updatedAt = ts(`2026-10-0${i + 1}T00:00:00Z`);
    ids.add(runIdOf(input));
  }
  assert.equal(ids.size, 1);
});

test("a staging run records the seed/test-data warning; other projects do not", () => {
  const staging = RUN.buildAnalyticsPlan({ ...planInput(), projectId: "vaxtrack-staging" });
  assert.equal(
    staging.run.dataEnvironmentWarning,
    "Staging may contain seed or test orders. Forecasts must not be treated as real client demand."
  );
  assert.equal(staging.run.projectId, "vaxtrack-staging");
  assert.equal(RUN.buildAnalyticsPlan({ ...planInput(), projectId: "demo-x" }).run.dataEnvironmentWarning, null);
  assert.equal(staging.runId, runIdOf(planInput()), "where the data came from is not part of the fingerprint");
});

// ---------------------------------------------------------------- current backorder shortage

test("an existing backorder shortage is High without any forecast — confidence stays Insufficient", () => {
  // available 0, backordered 2, no usable history, no configuration.
  const r = assess({ history: weeks(5, 5), stock: { availableQuantity: 0, reservedQuantity: 0 }, backorderedQuantity: 2, config: null });
  assert.equal(r.stockoutRiskLevel, "high");
  assert.equal(r.riskBasis, "current_backorder_shortage");
  assert.equal(r.prediction.confidenceLevel, "insufficient", "confidence is not upgraded by a known shortage");
  assert.equal(r.prediction.predictedQuantity, null, "no demand is invented");
  assert.equal(r.currentBackorderShortageQuantity, 2);
  assert.equal(r.forecastShortageQuantity, null);
  assert.equal(r.totalProjectedShortageQuantity, null);
  assert.equal(r.recommendedReorderQuantity, null, "missing configuration keeps reorder null");
  assert.match(r.stockoutRiskReason, /^Existing backorder shortage of 2 vials: current backorders exceed stock available to satisfy them/);
  assert.match(r.stockoutRiskReason, /orders already placed, not from a forecast/);
  assert.match(r.stockoutRiskReason, /No forecast is made: insufficient history/);
  // With a complete configuration but still no forecast, reorder stays null too.
  assert.equal(assess({ history: weeks(5, 5), stock: { availableQuantity: 0, reservedQuantity: 0 }, backorderedQuantity: 2 }).recommendedReorderQuantity, null);
});

test("a backlog that available stock can satisfy is not a known shortage — allocation may be pending", () => {
  const r = assess({ history: weeks(5, 5), stock: { availableQuantity: 5, reservedQuantity: 0 }, backorderedQuantity: 2, config: null });
  assert.equal(r.currentBackorderShortageQuantity, 0);
  assert.notEqual(r.stockoutRiskLevel, "high", "no false High");
  assert.deepEqual([r.stockoutRiskLevel, r.riskBasis], ["unknown", "insufficient_history"]);
  assert.equal(r.allocationMayBePending, true);
  assert.match(r.stockoutRiskReason, /could cover all 2 backordered vials — allocation may be pending/);
  // Exactly covered is still covered.
  assert.equal(assess({ history: weeks(5, 5), stock: { availableQuantity: 2, reservedQuantity: 0 }, backorderedQuantity: 2 }).currentBackorderShortageQuantity, 0);
  // No backlog at all: nothing pending.
  assert.equal(assess({ history: weeks(5, 5), stock: { availableQuantity: 5, reservedQuantity: 0 } }).allocationMayBePending, false);
});

test("current and forecast shortages add up; the reason names both", () => {
  // forecast 300 (10/day × 30), backordered 50, available 20 → current 30, forecast 300, total 330.
  const r = assess({ stock: { availableQuantity: 20, reservedQuantity: 0 }, backorderedQuantity: 50 });
  assert.deepEqual([r.currentBackorderShortageQuantity, r.forecastShortageQuantity, r.totalProjectedShortageQuantity], [30, 300, 330]);
  assert.equal(r.riskBasis, "current_backorder_shortage");
  assert.match(r.stockoutRiskReason, /The 30-day forecast adds a further 300 vials \(total projected shortage 330\)/);
});

test("the plan stores the three shortages; the 0-available / 2-backordered vaccine is High with Insufficient confidence", () => {
  const input = planInput();
  input.vaccines.push({ id: "vacC", data: { vaccineName: "Vaccine C", internalSku: "SKU-C" } });
  input.batches.push(batch("bC", { vaccineId: "vacC", quantity: 0, arrivalDate: "2026-09-28" }));
  input.orders.push(order("open", {
    status: "pending_dispatch", allocationVersion: 2, allocationOpen: true, requestedDeliveryDate: "2026-10-20",
    items: [{ productKey: "vacC", quantity: 2, reservedQuantity: 0, backorderedQuantity: 2 }],
  }));
  const plan = RUN.buildAnalyticsPlan(input);
  const c30 = plan.forecasts.find((f) => f.id === "vacC__all__30d").data;
  assert.deepEqual(E.validateForecastDocument(c30), []);
  assert.deepEqual(
    [c30.stockoutRiskLevel, c30.riskBasis, c30.confidenceLevel, c30.predictedDemandQuantity, c30.currentBackorderShortageQuantity,
      c30.forecastShortageQuantity, c30.totalProjectedShortageQuantity, c30.recommendedReorderQuantity],
    ["high", "current_backorder_shortage", "insufficient", null, 2, null, null, null]
  );
  assert.equal(plan.run.currentShortageCount, 1);
  assert.equal(plan.run.riskSummary.high, 1);
  // The contract refuses a forecast shortage without a forecast.
  assert.ok(E.validateForecastDocument({ ...c30, forecastShortageQuantity: 0 }).length > 0);
  assert.ok(E.validateForecastDocument({ ...c30, currentBackorderShortageQuantity: null }).length > 0);
});

// ---------------------------------------------------------------- deterministic product identity

const catalog = (vaccines = CATALOG, batches = []) =>
  A.createProductCatalog({ vaccines, batchesById: new Map(batches.map((b) => [b.id, b.data])) });

test("each deterministic identity source resolves, in priority order", () => {
  const cat = catalog(CATALOG, [batch("b1", { vaccineId: "vacZ" }), batch("bNoProduct", { vaccineId: undefined })]);
  const resolve = (line) => A.resolveLineProduct(line, cat);
  assert.deepEqual(resolve({ productKey: "vacA" }), { vaccineId: "vacA", source: "line_product_key" });
  assert.deepEqual(resolve({ vaccineId: "vacB" }), { vaccineId: "vacB", source: "line_vaccine_id" });
  assert.deepEqual(resolve({ productId: "vacB" }), { vaccineId: "vacB", source: "line_product_id" });
  assert.deepEqual(resolve({ inventoryId: "b1" }), { vaccineId: "vacZ", source: "inventory_batch" });
  assert.deepEqual(resolve({ sku: "SKU-A" }), { vaccineId: "vacA", source: "exact_sku" });
  // Priority: productKey beats a conflicting SKU or batch.
  assert.deepEqual(resolve({ productKey: "vacA", inventoryId: "b1", sku: "SKU-B" }), { vaccineId: "vacA", source: "line_product_key" });
  // An id that is NOT in the catalog does not count; the next source is tried.
  assert.deepEqual(resolve({ productKey: "ghost", vaccineId: "vacB" }), { vaccineId: "vacB", source: "line_vaccine_id" });
  assert.deepEqual(resolve({ productKey: "ghost" }), { vaccineId: null, source: "unresolved" });
  assert.deepEqual(resolve({ inventoryId: "bNoProduct" }), { vaccineId: null, source: "unresolved" }, "a batch without a vaccineId");
  assert.deepEqual(resolve({ inventoryId: "missingBatch" }), { vaccineId: null, source: "unresolved" });
  assert.deepEqual(A.resolveLineProduct({ inventoryId: "b1" }, catalog(CATALOG.filter((v) => v.id !== "vacZ"), [batch("b1", { vaccineId: "vacZ" })])),
    { vaccineId: null, source: "unresolved" }, "the batch's vaccine must exist in the catalog");
});

test("an ambiguous SKU stays excluded — never first-match", () => {
  const dup = [...CATALOG, { id: "vacA2", data: { vaccineName: "Vaccine A (other)", internalSku: "SKU-A" } }];
  assert.deepEqual(A.resolveLineProduct({ sku: "SKU-A" }, catalog(dup)), { vaccineId: null, source: "ambiguous_sku" });
  const d = demandOf([order("amb", { items: [{ sku: "SKU-A", quantity: 3 }] })], [], dup);
  assert.equal(d.lines.length, 0);
  assert.equal(d.warnings.count(A.WARNING.AMBIGUOUS_SKU), 1);
  assert.equal(d.identity.bySource.ambiguous_sku, 1);
  assert.deepEqual(d.identity.unresolvedLines[0].result, "ambiguous_sku");
});

test("fuzzy names and partial or near-miss SKUs are never used", () => {
  const cat = catalog();
  for (const line of [
    { name: "Vaccine A" }, // exact product NAME — still not an identity source
    { vaccineName: "Vaccine A" },
    { sku: "sku-a" }, // case differs
    { sku: " SKU-A" }, // whitespace differs
    { sku: "SKU-" }, // prefix
    { sku: "SKU-AA" }, // superset
    { batchId: "SKU-A" }, // a batch code is not a product SKU
  ]) {
    assert.deepEqual(A.resolveLineProduct(line, cat), { vaccineId: null, source: "unresolved" }, JSON.stringify(line));
  }
});

test("the same order line is never counted twice, whichever sources agree", () => {
  const cat = [batch("b1", { vaccineId: "vacA" })];
  const o = order("one", { items: [{ productKey: "vacA", vaccineId: "vacA", productId: "vacA", inventoryId: "b1", sku: "SKU-A", quantity: 7 }] });
  const d = demandOf([o], cat);
  assert.deepEqual(d.lines.map((l) => [l.orderId, l.lineIndex, l.vaccineId, l.quantity, l.identitySource]), [["one", 0, "vacA", 7, "line_product_key"]]);
  const resolved = Object.entries(d.identity.bySource).filter(([k]) => k !== "unresolved" && k !== "ambiguous_sku").reduce((s, [, n]) => s + n, 0);
  assert.equal(resolved, 1, "one resolution per line");
  // Backorders use the SAME resolver: a backordered line identified only by SKU is attributed once.
  const open = order("open", { status: "pending_dispatch", allocationVersion: 2, allocationOpen: true, items: [{ sku: "SKU-B", quantity: 4, reservedQuantity: 1 }] });
  assert.equal(A.backorderedByProduct([open], A.createProductCatalog({ vaccines: CATALOG })).get("vacB"), 3);
});

test("identity diagnostics carry structural fields only — no names, clinics, doctors, addresses, emails, phones or uids", () => {
  const sensitive = {
    clinicName: "Sunrise Clinic", doctorName: "Dr. Maria Santos", deliveryAddress: "12 Rizal St, Manila",
    clinicAddress: "Somewhere 5", createdByEmail: "rep@example.test", createdByUid: "uid-secret-123",
    assignedRiderPhone: "+639171234567", destinationName: "Home of Patient",
  };
  const o = order("ord-x", {
    ...sensitive,
    items: [
      { name: "Patient-specific note", quantity: 2, inventoryId: "bNoProduct", batchId: "BT-9" },
      { sku: "NOT A CODE; call +63917", quantity: 1 },
    ],
  });
  const d = demandOf([o], [batch("bNoProduct", { vaccineId: undefined })]);
  assert.equal(d.identity.unresolvedLineCount, 2);
  assert.deepEqual(d.identity.unresolvedLines[0], {
    orderId: "ord-x", lineIndex: 0, identifierFields: ["inventoryId", "batchId"], sku: null, inventoryId: "bNoProduct", result: "unresolved",
  });
  assert.equal(d.identity.unresolvedLines[1].sku, "[redacted]", "a non-code SKU value is redacted");
  const json = JSON.stringify(d.identity) + JSON.stringify(d.warnings.list());
  for (const value of [...Object.values(sensitive), "Patient-specific note"]) assert.ok(!json.includes(value), value);
  for (const key of Object.keys(sensitive)) assert.ok(!json.includes(key), key);
  // The same holds on the stored run record.
  const input = planInput();
  input.orders.push(o);
  const runJson = JSON.stringify(RUN.buildAnalyticsPlan(input).run);
  for (const value of Object.values(sensitive)) assert.ok(!runJson.includes(value), value);
});
