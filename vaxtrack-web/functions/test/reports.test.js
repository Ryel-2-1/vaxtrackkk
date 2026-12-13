"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const R = require("../src/reports");

const ts = (iso) => ({ toMillis: () => Date.parse(iso) });
const NOW = new Date("2026-11-30T04:00:00.000Z"); // Manila 2026-11-30 noon

const vaccines = [
  { id: "vRab", data: { internalSku: "RAB0000IP01", vaccineName: "Rabies" } },
  { id: "vHep", data: { internalSku: "hep0p00sa01", vaccineName: "Hepatitis B" } },
  { id: "vFlu", data: { vaccineName: "Flu (no SKU yet)" } },
  { id: "vShing", data: { internalSku: "SHING00001", vaccineName: "Shingles" } },
];
const line = (productKey, quantity, unitPriceCentavos = 10000, extra = {}) => ({
  productKey, quantity, unitPriceCentavos, lineTotalCentavos: unitPriceCentavos * quantity, ...extra,
});
const order = (id, { status = "delivered", by = "rep1", deliveredAt = "2026-11-20T02:00:00Z", createdAt = "2026-11-18T02:00:00Z", items, orderNumber = `VT-${id}` }) => ({
  id, data: { status, createdByUid: by, deliveredAt: deliveredAt && ts(deliveredAt), createdAt: ts(createdAt), items, orderNumber },
});
const orders = [
  order("o1", { items: [line("vRab", 10), line("vHep", 5, 50000)] }),
  order("o2", { by: "rep2", items: [line("vRab", 4), line("vFlu", 30, 1000)] }),
  order("o3", { items: [line("vHep", 6, 50000)], deliveredAt: "2026-10-01T02:00:00Z" }), // outside Nov
  order("o4", { status: "cancelled", deliveredAt: null, items: [line("vShing", 100)] }),
  order("o5", { status: "in_transit", deliveredAt: null, createdAt: "2026-11-25T02:00:00Z", items: [line("vShing", 7)] }),
  order("o6", { by: "rep2", items: [{ name: "legacy line", quantity: 3 }] }), // unresolvable
  // Delivered 2026-11-30 at 23:30 Manila = 15:30 UTC: inside a period ending 11-30.
  order("o7", { items: [line("vRab", 1, 10000, { sku: "OLD-RAB" })], deliveredAt: "2026-11-30T15:30:00Z" }),
];
const all = { kind: "all" };
const NOV = { from: "2026-11-01", to: "2026-11-30" };

test("scope: Admin and Dispatcher see all, a Med Rep only their own, anyone else is refused", () => {
  assert.deepEqual(R.scopeFor({ role: "admin", status: "approved" }, "a"), { kind: "all" });
  assert.deepEqual(R.scopeFor({ role: "dispatcher", status: "approved" }, "d"), { kind: "all" });
  assert.deepEqual(R.scopeFor({ role: "salesrep", status: "approved" }, "rep1"), { kind: "own", uid: "rep1" });
  assert.throws(() => R.scopeFor({ role: "rider", status: "approved" }, "r"), { code: "wrong-role" });
  assert.throws(() => R.scopeFor({ role: "admin", status: "disabled" }, "a"), { code: "not-approved" });
  assert.throws(() => R.scopeFor(null, "x"), { code: "not-approved" });
});

test("request: explicit measure and inclusive Manila period, sensible defaults, bounded", () => {
  assert.deepEqual(R.parseReportRequest({}, NOW), { measure: "deliveredUnits", from: "2026-11-01", to: "2026-11-30" });
  assert.deepEqual(R.parseReportRequest({ measure: "revenueCentavos", from: "2026-01-01", to: "2026-06-30" }, NOW).measure, "revenueCentavos");
  assert.throws(() => R.parseReportRequest({ measure: "profit" }, NOW), { code: "invalid-report-request" });
  assert.throws(() => R.parseReportRequest({ from: "2026-12-01", to: "2026-11-01" }, NOW), { code: "invalid-report-request" });
  assert.throws(() => R.parseReportRequest({ from: "2025-01-01", to: "2026-11-01" }, NOW), { code: "invalid-report-request" });
  assert.throws(() => R.parseReportRequest({ from: "yesterday" }, NOW), { code: "invalid-report-request" });
  assert.throws(() => R.parseReportRequest({ clinicId: "x" }, NOW), { code: "invalid-report-request" });
});

test("best sellers by SKU (delivered vials): period by deliveredAt, cancelled and open orders excluded, SKU is the key", () => {
  const r = R.bestSellersBySku({ orders, vaccines, scope: all, measure: "deliveredUnits", ...NOV });
  assert.deepEqual(r.rows.map((x) => [x.rank, x.sku, x.value, x.orderCount]), [
    [1, "NO-SKU:vFlu", 30, 1],
    [2, "RAB0000IP01", 15, 3],
    [3, "HEP0P00SA01", 5, 1],
  ]);
  const rab = r.rows.find((x) => x.sku === "RAB0000IP01");
  assert.deepEqual(rab.vaccineIds, ["vRab"], "the Firestore reference is kept beside the SKU");
  assert.equal(rab.skuSource, "catalog", "the catalog's current SKU wins over an old line snapshot");
  assert.equal(r.rows.find((x) => x.sku === "NO-SKU:vFlu").skuSource, "missing");
  assert.equal(r.rows.find((x) => x.sku === "HEP0P00SA01").skuSource, "catalog", "stored lower-case, reported upper-case");
  assert.equal(r.unresolvedLines, 1, "a line with no product link is counted as unresolved, never guessed");
});

test("revenue ranks by VAT-inclusive charged totals; ordered vials use createdAt and include open orders", () => {
  const rev = R.bestSellersBySku({ orders, vaccines, scope: all, measure: "revenueCentavos", ...NOV });
  assert.deepEqual(rev.rows.map((x) => [x.sku, x.value]), [["HEP0P00SA01", 250000], ["RAB0000IP01", 150000], ["NO-SKU:vFlu", 30000]]);
  const ordered = R.bestSellersBySku({ orders, vaccines, scope: all, measure: "orderedUnits", ...NOV });
  assert.equal(ordered.rows.find((x) => x.sku === "SHING00001").value, 7, "in-transit counted, cancelled not");
});

test("a Med Rep's report counts only their own orders", () => {
  const r = R.bestSellersBySku({ orders, vaccines, scope: { kind: "own", uid: "rep2" }, measure: "deliveredUnits", ...NOV });
  assert.deepEqual(r.rows.map((x) => [x.sku, x.value]), [["NO-SKU:vFlu", 30], ["RAB0000IP01", 4]]);
});

test("ties are broken by SKU so the ranking is stable", () => {
  const tie = [order("t1", { items: [line("vShing", 5), line("vRab", 5)] })];
  const r = R.bestSellersBySku({ orders: tie, vaccines, scope: all, measure: "deliveredUnits", ...NOV });
  assert.deepEqual(r.rows.map((x) => x.sku), ["RAB0000IP01", "SHING00001"]);
});

test("Top 5 orders by vials or by value, with order numbers and Manila dates", () => {
  const many = Array.from({ length: 7 }, (_, i) => order(`m${i}`, { items: [line("vRab", i + 1, 1000 * (7 - i))] }));
  const byUnits = R.topOrders({ orders: many, scope: all, measure: "deliveredUnits", ...NOV });
  assert.deepEqual(byUnits.rows.map((x) => [x.rank, x.orderId, x.value]), [[1, "m6", 7], [2, "m5", 6], [3, "m4", 5], [4, "m3", 4], [5, "m2", 3]]);
  assert.equal(byUnits.rows[0].date, "2026-11-20");
  const byValue = R.topOrders({ orders: many, scope: all, measure: "revenueCentavos", ...NOV });
  assert.deepEqual([byValue.rows[0].orderId, byValue.rows[0].value], ["m3", 16000], "4 × ₱40 = ₱160 beats 7 × ₱10 = ₱70");
});

test("Top 20 shortlist is advisory, carries stock position and weeks of cover", () => {
  const batches = [
    { id: "b1", data: { vaccineId: "vRab", quantity: 40, reservedQuantity: 10, status: "OK", expiryDate: "2027-01-31" } },
    { id: "b2", data: { vaccineId: "vRab", quantity: 5, reservedQuantity: 0, status: "OK", expiryDate: "2026-12-15" } },
    { id: "b3", data: { vaccineId: "vRab", quantity: 5, reservedQuantity: 0, status: "OK", expiryDate: "2026-11-01" } }, // expired
  ];
  const r = R.stockPlanningShortlist({ orders, vaccines, batches, scope: all, measure: "deliveredUnits", ...NOV, now: NOW });
  assert.equal(r.advisory, true);
  assert.equal(r.allocationRule, "pending-client-agreement");
  const rab = r.rows.find((x) => x.sku === "RAB0000IP01");
  assert.equal(rab.freeUnits, 35, "30 free in b1 + 5 in b2; the expired b3 is not stock");
  assert.equal(rab.reservedUnits, 10);
  assert.equal(rab.earliestExpiry, "2026-12-15");
  assert.equal(rab.averageWeeklyUnits, 3.5, "15 vials over 30 days");
  assert.equal(rab.weeksOfCover, 10);
  assert.equal(r.rows.find((x) => x.sku === "NO-SKU:vFlu").weeksOfCover, 0);
  assert.ok(r.rows.length <= R.SHORTLIST_SIZE);
});
