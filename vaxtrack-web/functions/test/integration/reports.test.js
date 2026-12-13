"use strict";

/**
 * getSalesReport against a REAL Firestore (emulator): the period query, and
 * that scope is decided on the server from the caller's own profile.
 * Run: npm run test:emulator.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const admin = require("firebase-admin");

process.env.FIRESTORE_EMULATOR_HOST = process.env.FIRESTORE_EMULATOR_HOST || "127.0.0.1:8181";

const app = admin.initializeApp({ projectId: "demo-vaxtrack-reports" }, "reports-tests");
const db = app.firestore();
const { Timestamp } = admin.firestore;
const { getSalesReport } = require("../../src/reportsOps");

const NOW = new Date("2026-11-30T04:00:00.000Z");
const at = (iso) => Timestamp.fromDate(new Date(iso));

async function seed() {
  for (const c of ["users", "orders", "vaccines", "inventory"]) {
    const snap = await db.collection(c).get();
    await Promise.all(snap.docs.map((d) => d.ref.delete()));
  }
  const users = {
    adm: { role: "admin", status: "approved" },
    disp: { role: "dispatcher", status: "approved" },
    rep1: { role: "salesrep", status: "approved" },
    rep2: { role: "salesrep", status: "approved" },
    rid: { role: "rider", status: "approved" },
    gone: { role: "salesrep", status: "disabled", archivedAtMs: 1 },
  };
  for (const [id, data] of Object.entries(users)) await db.collection("users").doc(id).set(data);
  await db.collection("vaccines").doc("vRab").set({ internalSku: "RAB0000IP01", vaccineName: "Rabies" });
  await db.collection("vaccines").doc("vHep").set({ internalSku: "HEP0P00SA01", vaccineName: "Hepatitis B" });
  await db.collection("inventory").doc("b1").set({ vaccineId: "vRab", quantity: 50, reservedQuantity: 0, status: "OK", expiryDate: "2027-06-30" });
  const line = (productKey, quantity) => ({ productKey, quantity, unitPriceCentavos: 10000, lineTotalCentavos: 10000 * quantity });
  const orders = {
    a: { createdByUid: "rep1", status: "delivered", deliveredAt: at("2026-11-10T03:00:00Z"), createdAt: at("2026-11-08T03:00:00Z"), items: [line("vRab", 10)], orderNumber: "VT-A" },
    b: { createdByUid: "rep2", status: "delivered", deliveredAt: at("2026-11-12T03:00:00Z"), createdAt: at("2026-11-09T03:00:00Z"), items: [line("vHep", 20)], orderNumber: "VT-B" },
    // Delivered at 00:30 Manila on Dec 1 = 16:30 UTC Nov 30: OUTSIDE a November report.
    c: { createdByUid: "rep1", status: "delivered", deliveredAt: at("2026-11-30T16:30:00Z"), createdAt: at("2026-11-29T03:00:00Z"), items: [line("vRab", 99)], orderNumber: "VT-C" },
    // Delivered 07:30 Manila on Nov 1 = 23:30 UTC Oct 31: INSIDE.
    d: { createdByUid: "rep2", status: "delivered", deliveredAt: at("2026-10-31T23:30:00Z"), createdAt: at("2026-10-30T03:00:00Z"), items: [line("vRab", 1)], orderNumber: "VT-D" },
  };
  for (const [id, data] of Object.entries(orders)) await db.collection("orders").doc(id).set(data);
}

const NOV = { from: "2026-11-01", to: "2026-11-30" };
const run = (uid, payload = NOV) => getSalesReport({ db, uid, payload, now: NOW });

test("Admin and Dispatcher see every Med Rep's orders, with the Manila day boundaries respected", async () => {
  await seed();
  for (const uid of ["adm", "disp"]) {
    const r = await run(uid);
    assert.equal(r.scope, "all");
    assert.deepEqual(r.bestSellers.map((x) => [x.sku, x.value]), [["HEP0P00SA01", 20], ["RAB0000IP01", 11]]);
    assert.deepEqual(r.topOrders.map((x) => x.orderNumber), ["VT-B", "VT-A", "VT-D"]);
    assert.equal(r.shortlist.advisory, true);
    assert.equal(r.shortlist.rows.find((x) => x.sku === "RAB0000IP01").freeUnits, 50);
  }
});

test("a Med Rep sees only their own orders and no stock shortlist, whatever they send", async () => {
  await seed();
  const r = await run("rep1");
  assert.equal(r.scope, "own");
  assert.deepEqual(r.bestSellers.map((x) => [x.sku, x.value]), [["RAB0000IP01", 10]]);
  assert.deepEqual(r.topOrders.map((x) => x.orderNumber), ["VT-A"]);
  assert.equal("shortlist" in r, false);
  await assert.rejects(run("rep1", { ...NOV, createdByUid: "rep2" }), { code: "invalid-report-request" });
});

test("riders, disabled or archived accounts and unknown callers get nothing", async () => {
  await seed();
  await assert.rejects(run("rid"), { code: "wrong-role" });
  await assert.rejects(run("gone"), { code: "not-approved" });
  await assert.rejects(run("nobody"), { code: "not-approved" });
});

test("ordered vials use createdAt", async () => {
  await seed();
  const r = await run("adm", { ...NOV, measure: "orderedUnits" });
  // a, b and c were created in November; d on Oct 30.
  assert.deepEqual(r.bestSellers.map((x) => [x.sku, x.value]), [["RAB0000IP01", 109], ["HEP0P00SA01", 20]]);
});
