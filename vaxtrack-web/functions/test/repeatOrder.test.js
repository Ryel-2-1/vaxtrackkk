"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const R = require("../src/repeatOrder");

/** An order on the 15th of [ym] (Manila noon). */
const o = (doctorId, ym, { status = "delivered", skus = ["RAB"] } = {}) => ({
  data: { doctorId, status, createdAt: new Date(`${ym}-15T04:00:00Z`), items: skus.map((sku) => ({ sku })) },
});
const months = (from, n) => {
  const out = [];
  let m = from;
  for (let i = 0; i < n; i += 1) {
    out.push(m);
    m = R.nextMonth(m);
  }
  return out;
};

test("months are Manila calendar months", () => {
  assert.equal(R.monthOf(new Date("2026-10-31T16:30:00Z")), "2026-11", "00:30 Manila on Nov 1");
  assert.equal(R.nextMonth("2026-12"), "2027-01");
});

test("insufficient data: short history, too few chances for this customer, unknown customer", () => {
  const short = months("2026-08", 3).map((m) => o("dr1", m));
  assert.equal(R.predictRepeat({ orders: short, key: "dr1", month: "2026-10" }).status, "insufficient-data");
  const long = [...months("2026-01", 10).map((m) => o("busy", m)), o("rare", "2026-03"), o("rare", "2026-09")];
  const rare = R.predictRepeat({ orders: long, key: "rare", month: "2026-10" });
  assert.equal(rare.status, "insufficient-data");
  assert.match(rare.reason, /fewer than 3 months/);
  assert.equal(R.predictRepeat({ orders: long, key: "stranger", month: "2026-10" }).status, "insufficient-data");
});

test("a steady monthly customer gets a high probability; a sporadic one a lower one", () => {
  const orders = [
    ...months("2026-01", 10).map((m) => o("steady", m)),
    ...["2026-01", "2026-03", "2026-05", "2026-07", "2026-09"].map((m) => o("sporadic", m)),
  ];
  const steady = R.predictRepeat({ orders, key: "steady", month: "2026-10" });
  const sporadic = R.predictRepeat({ orders, key: "sporadic", month: "2026-10" });
  assert.equal(steady.status, "ok");
  assert.ok(steady.probability > 0.8, String(steady.probability));
  assert.ok(sporadic.probability < 0.4, String(sporadic.probability));
  assert.deepEqual(steady.event, { unit: "customer", from: "2026-10", to: "2026-11" });
  // Cancelled orders never count as activity.
  const withCancelled = [...orders, ...months("2026-01", 10).map((m) => o("ghost", m, { status: "cancelled" }))];
  assert.equal(R.predictRepeat({ orders: withCancelled, key: "ghost", month: "2026-10" }).status, "insufficient-data");
});

test("customer-sku: repeating the customer is not the same as repeating the SKU", () => {
  const orders = months("2026-01", 10).map((m, i) => o("dr1", m, { skus: i % 2 === 0 ? ["RAB"] : ["HEP"] }));
  const any = R.predictRepeat({ orders, key: "dr1", month: "2026-10" });
  const rab = R.predictRepeat({ orders, key: "dr1|RAB", month: "2026-09", unit: "customer-sku" });
  assert.ok(any.probability > 0.8);
  assert.ok(rab.probability < 0.3, `RAB alternates months: ${rab.probability}`);
});

test("held-out evaluation compares models on months they never saw", () => {
  // Two customer types: steady ones always repeat, alternating ones never do.
  const orders = [];
  for (let c = 0; c < 6; c += 1) for (const m of months("2026-01", 12)) orders.push(o(`steady${c}`, m));
  for (let c = 0; c < 6; c += 1) for (const [i, m] of months("2026-01", 12).entries()) if (i % 2 === 0) orders.push(o(`alt${c}`, m));
  const r = R.evaluateModels({ orders, holdoutMonths: 3 });
  assert.equal(r.status, "ok");
  assert.deepEqual(r.heldOutMonths, ["2026-09", "2026-10", "2026-11"]);
  const by = Object.fromEntries(r.results.map((x) => [x.model, x]));
  assert.ok(by["baseline-shrunk-rate"].brier < by["population-base-rate"].brier, "the per-customer baseline beats the flat rate");
  assert.ok(by["baseline-shrunk-rate"].predictions > 0);
  assert.equal(R.evaluateModels({ orders: orders.slice(0, 5) }).status, "insufficient-data");
});

test("a proposed model plugs into the same evaluation", () => {
  const orders = [];
  for (const m of months("2026-01", 12)) orders.push(o("a", m), o("b", m));
  const alwaysHalf = { name: "always-0.5", fit: () => () => 0.5 };
  const r = R.evaluateModels({ orders, models: [R.baselineModel, alwaysHalf] });
  assert.equal(r.best, "baseline-shrunk-rate");
  assert.equal(r.results.find((x) => x.model === "always-0.5").brier, 0.25);
});
