"use strict";

/**
 * getSuggestedOrders against a REAL Firestore (emulator): Admin only, the
 * latest run's history, and stock as it is at the moment of the call.
 * Run: npm run test:emulator.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const admin = require("firebase-admin");

process.env.FIRESTORE_EMULATOR_HOST = process.env.FIRESTORE_EMULATOR_HOST || "127.0.0.1:8181";

const app = admin.initializeApp({ projectId: "demo-vaxtrack-suggested" }, "suggested-orders-tests");
const db = app.firestore();
const { getSuggestedOrders } = require("../../src/suggestedOrders");
const { buildAnalyticsPlan, applyAnalyticsPlan } = require("../../src/inventoryAnalyticsRun");

const NOW = new Date("2026-12-16T04:00:00.000Z");
const COLLECTIONS = ["users", "orders", "vaccines", "inventory", "inventoryForecasts", "inventoryAnalyticsRuns", "inventoryAnalyticsConfig"];

async function seed({ withRun = true } = {}) {
  for (const c of COLLECTIONS) {
    const snap = await db.collection(c).get();
    await Promise.all(snap.docs.map((d) => d.ref.delete()));
  }
  for (const [id, role] of [["adm", "admin"], ["disp", "dispatcher"], ["rep", "salesrep"], ["rid", "rider"]]) {
    await db.collection("users").doc(id).set({ role, status: "approved" });
  }
  await db.collection("users").doc("off").set({ role: "admin", status: "disabled" });
  await db.collection("vaccines").doc("vacA").set({ internalSku: "SKU-A", vaccineName: "Vaccine A" });
  const stock = { vaccineId: "vacA", quantity: 500, reservedQuantity: 0, status: "OK", expiryDate: "2027-12-31", arrivalDate: "2026-10-01" };
  await db.collection("inventory").doc("b1").set(stock);
  if (!withRun) return;
  const salesHistory = Array.from({ length: 8 }, (_, i) => ({
    id: `s${i}`, data: { vaccineId: "vacA", quantity: 28, saleDate: new Date(Date.UTC(2026, 9, 20 + 7 * i)).toISOString().slice(0, 10) },
  }));
  const plan = buildAnalyticsPlan({
    now: new Date("2026-12-14T04:00:00.000Z"), orders: [], salesHistory, configs: [],
    batches: [{ id: "b1", data: { ...stock, arrivalDate: "2026-10-19" } }],
    vaccines: [{ id: "vacA", data: { internalSku: "SKU-A", vaccineName: "Vaccine A" } }],
  });
  await applyAnalyticsPlan({ db, FieldValue: admin.firestore.FieldValue, plan });
}
const month = async () => (await getSuggestedOrders({ db, uid: "adm", now: NOW })).suggestions.find((s) => s.horizonDays === 30);

test("a stock change shows at once, without a new analytics run", async () => {
  await seed();
  assert.deepEqual([(await month()).predictedDemandQuantity, (await month()).suggestedQuantity], [120, 0]);
  await db.collection("inventory").doc("b1").update({ quantity: 20 });
  assert.deepEqual([(await month()).freeQuantity, (await month()).suggestedQuantity], [20, 100]);
  await db.collection("orders").doc("o1").set({
    status: "pending_dispatch", allocationVersion: 2, allocationOpen: true,
    items: [{ productKey: "vacA", quantity: 30, reservedQuantity: 0, backorderedQuantity: 30 }],
  });
  assert.equal((await month()).suggestedQuantity, 130);
});

test("only an approved Admin gets it", async () => {
  await seed();
  for (const uid of ["disp", "rep", "rid"]) await assert.rejects(getSuggestedOrders({ db, uid, now: NOW }), { code: "wrong-role" });
  for (const uid of ["off", "nobody"]) await assert.rejects(getSuggestedOrders({ db, uid, now: NOW }));
});

test("with no analytics run yet, every vaccine is listed without an invented number", async () => {
  await seed({ withRun: false });
  const r = await getSuggestedOrders({ db, uid: "adm", now: NOW });
  assert.equal(r.salesHistory, null);
  assert.equal(r.suggestions.length, 3);
  assert.equal(r.suggestions[0].suggestedQuantity, null);
});
