"use strict";

// Suggested orders: live stock, waiting orders and expiry against the saved
// sales history (src/suggestedOrders.js).

const test = require("node:test");
const assert = require("node:assert/strict");
const { usableStock, buildSuggestedOrders } = require("../src/suggestedOrders");
const { addDays } = require("../src/inventoryAnalytics");

const NOW = new Date("2026-12-16T04:00:00.000Z"); // noon in Manila
const TODAY = "2026-12-16";
const batch = (over = {}) => ({ vaccineId: "vacA", quantity: 100, reservedQuantity: 0, status: "OK", expiryDate: "2027-12-31", arrivalDate: "2026-10-01", ...over });
const weeks = (q, n = 8) => Array.from({ length: n }, (_, i) => ({ weekStart: addDays("2026-10-19", 7 * i), quantity: q }));
const waitingOrder = (quantity, over = {}) => ({
  id: "o1",
  data: { status: "pending_dispatch", allocationVersion: 2, allocationOpen: true, items: [{ productKey: "vacA", quantity, reservedQuantity: 0, backorderedQuantity: quantity }], ...over },
});

/** 28 vials a week → 120 in 30 days, 4 a day. */
function build({ batches = [], orders = [], history = weeks(28), config = null, vaccine = {}, stored = {}, run = {} } = {}) {
  const result = buildSuggestedOrders({
    now: NOW,
    run: run && { runId: "r1", primaryHorizonDays: 30, trainingWindowEnd: "2026-12-13", generatedAt: new Date("2026-12-14T00:00:00Z"), dataQualityWarnings: [], ...run },
    forecasts: history ? [{ id: "f", data: { runId: "r1", vaccineId: "vacA", horizonDays: 30, weeklyHistory: history, confidenceLevel: "medium", sampleOrderCount: 8, dataQualityWarnings: [], availableQuantity: 99999, ...stored } }] : [],
    orders,
    batches: batches.map((data, i) => ({ id: `b${i}`, data })),
    vaccines: [{ id: "vacA", data: { vaccineName: "Vaccine A", internalSku: "SKU-A", ...vaccine } }],
    configs: config ? [{ id: "vacA", data: config }] : [],
  });
  return { result, row: result.suggestions.find((s) => s.horizonDays === 30) };
}

test("the suggestion is 30 days of need plus waiting orders, minus the stock there is now", () => {
  const { row, result } = build({ batches: [batch({ quantity: 50, reservedQuantity: 10 })], orders: [waitingOrder(10)] });
  assert.equal(row.predictedDemandQuantity, 120);
  assert.deepEqual([row.freeQuantity, row.backorderedQuantity, row.suggestedQuantity], [40, 10, 90]);
  assert.equal(row.stockoutRiskLevel, "high");
  assert.equal(row.lastsDays, 7, "30 vials left at 4 a day");
  assert.equal(result.salesHistory.salesUpTo, "2026-12-13");
});

test("the saved run's own stock figure is never used", () => {
  assert.equal(build({ stored: { availableQuantity: 5000 } }).row.suggestedQuantity, 120);
});

test("stock that expires before it can be used does not count", () => {
  // Expires in 5 days: it can serve 5 days × 4 vials, the other 80 are wasted.
  const { row } = build({ batches: [batch({ expiryDate: addDays(TODAY, 5) })] });
  assert.deepEqual([row.freeQuantity, row.availableQuantity, row.expiringQuantity, row.suggestedQuantity], [100, 20, 80, 100]);
  assert.deepEqual([row.lastsDays, row.expiringBy, row.endsByExpiry], [5, addDays(TODAY, 5), true]);
  // The same stock with a long expiry covers most of the period.
  assert.equal(build({ batches: [batch()] }).row.suggestedQuantity, 20);
});

test("several short-dated batches share the same days; waiting orders use them first", () => {
  const args = { now: NOW, horizonDays: 30, expectedQuantity: 120 };
  const five = batch({ quantity: 15, expiryDate: addDays(TODAY, 5) });
  const ten = batch({ quantity: 50, expiryDate: addDays(TODAY, 10) });
  // 15 from the first; by day 10 only 40 are needed, so 25 from the second.
  assert.deepEqual(usableStock({ ...args, batches: [ten, five], waitingQuantity: 0 }), { freeQuantity: 65, usableQuantity: 40, expiringQuantity: 25, arrivingLaterQuantity: 0, expiringBy: addDays(TODAY, 10), coveredDays: 10 });
  assert.equal(usableStock({ ...args, batches: [ten, five], waitingQuantity: 25 }).expiringQuantity, 0);
});

test("slow-selling stock lasts until its expiry date, whatever the rounding", () => {
  const usable = usableStock({ now: NOW, horizonDays: 30, waitingQuantity: 0, expectedQuantity: 2, batches: [batch({ quantity: 191, expiryDate: addDays(TODAY, 24) })] });
  assert.deepEqual([usable.usableQuantity, usable.expiringQuantity, usable.coveredDays], [1, 190, 24]);
});

test("a batch expiring today or already expired is not stock; one expiring after the period counts in full", () => {
  assert.equal(build({ batches: [batch({ expiryDate: TODAY })] }).row.freeQuantity, 0);
  assert.equal(build({ batches: [batch({ expiryDate: addDays(TODAY, 30) })] }).row.expiringQuantity, 0);
});

test("stock arriving after the period is named, not counted", () => {
  const { row } = build({ batches: [batch({ arrivalDate: addDays(TODAY, 30) })] });
  assert.deepEqual([row.freeQuantity, row.arrivingLaterQuantity, row.suggestedQuantity], [0, 100, 120]);
  assert.equal(build({ batches: [batch({ arrivalDate: addDays(TODAY, 29) })] }).row.suggestedQuantity, 20);
});

test("running low gives the amount that brings back a week to spare; enough stock gives none", () => {
  const low = build({ batches: [batch({ quantity: 130 })] }).row;
  assert.deepEqual([low.stockoutRiskLevel, low.suggestedQuantity], ["medium", 18], "10 left, a week is 28");
  const enough = build({ batches: [batch({ quantity: 148 })] }).row;
  assert.deepEqual([enough.stockoutRiskLevel, enough.suggestedQuantity], ["low", 0]);
});

test("with too little history only the waiting orders are suggested", () => {
  const waiting = build({ history: weeks(28, 3), orders: [waitingOrder(12)], batches: [batch({ quantity: 5 })] }).row;
  assert.deepEqual([waiting.predictedDemandQuantity, waiting.suggestedQuantity, waiting.stockoutRiskLevel], [null, 7, "high"]);
  assert.equal(build({ history: weeks(28, 3) }).row.suggestedQuantity, null, "no number is made up");
  // A vaccine added after the last run, and no run at all.
  assert.equal(build({ history: null }).row.suggestedQuantity, null);
  const none = build({ history: null, run: null, orders: [waitingOrder(4)] });
  assert.equal(none.result.salesHistory, null);
  assert.equal(none.row.suggestedQuantity, 4);
});

test("only orders still waiting for stock count as waiting", () => {
  for (const over of [{ status: "cancelled" }, { allocationOpen: false }, { status: "delivered" }]) {
    assert.equal(build({ batches: [batch({ quantity: 200 })], orders: [waitingOrder(50, over)] }).row.backorderedQuantity, 0);
  }
});

test("a busy season counts at once, from today's date", () => {
  const config = { vaccineId: "vacA", busyMonths: [12, 1], busyMonthlyVials: 310, updatedAt: new Date(), updatedByUid: "a" };
  // 30 days, all in December and January, at 310 ÷ 31 = 10 a day.
  assert.equal(build({ config }).row.suggestedQuantity, 300);
});

test("an archived vaccine is left out unless an order still waits for it", () => {
  assert.equal(build({ vaccine: { archived: true } }).result.suggestions.length, 0);
  assert.equal(build({ vaccine: { archived: true }, orders: [waitingOrder(3)] }).row.backorderedQuantity, 3);
});

test("every vaccine gets 7, 30 and 90 days, and the input is not changed", () => {
  const batches = [batch({ expiryDate: addDays(TODAY, 5) })];
  const before = JSON.stringify(batches);
  assert.deepEqual(build({ batches }).result.suggestions.map((s) => [s.horizonDays, s.suggestedQuantity]), [[7, 8], [30, 100], [90, 340]]);
  assert.equal(JSON.stringify(batches), before);
});
