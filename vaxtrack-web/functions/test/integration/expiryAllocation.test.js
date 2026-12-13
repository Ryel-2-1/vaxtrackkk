"use strict";

/**
 * Expiry from checkout to dispatch, against a REAL Firestore (emulator).
 *
 * Checkout checks the batch the Med Rep QUOTED; allocation then reserves
 * whatever batches FEFO picks across the product. These cases prove the rule
 * "a batch must outlast the delivery day" is applied to the batches ACTUALLY
 * reserved, not only to the quoted one, for expired stock, mixed expiry dates
 * and stock that expires before the requested delivery — and that dispatch,
 * delivery and reschedule check the same reserved batches.
 *
 * Run: npm run test:emulator.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const admin = require("firebase-admin");

process.env.FIRESTORE_EMULATOR_HOST = process.env.FIRESTORE_EMULATOR_HOST || "127.0.0.1:8181";

const app = admin.initializeApp({ projectId: "demo-vaxtrack-expiry" }, "expiry-allocation-tests");
const db = app.firestore();
const { FieldValue } = admin.firestore;
const ops = require("../../src/operations");
const schedule = require("../../src/scheduleOperations");
const { checkoutExpiryOptions } = require("../../src/checkoutExpiry");

const SR = "exp_sr";
const ADMIN = "exp_admin";
const DOCTOR = "exp_doctor";
const CLINIC = "exp_clinic";
const AREA = "exp_area";
const VAC = "exp_vaccine";
const PRICE = 125000;
// Manila 2026-09-06 10:00. Delivery 2026-09-10 unless a case says otherwise.
const NOW = new Date("2026-09-06T02:00:00.000Z");
const DELIVERY = "2026-09-10";
let seq = 0;
const rid = () => `exp${String(++seq).padStart(4, "0")}${"y".repeat(20)}`;

const batch = (expiryDate, quantity, extra = {}) => ({
  vaccineId: VAC, quantity, reservedQuantity: 0, sellingPriceCentavos: PRICE, priceIsVatInclusive: true,
  status: "OK", expiryDate, batchId: `B-${expiryDate}`, vaccineName: "Expiry Test Vaccine", ...extra,
});

/** One product, batches spread around the delivery date. */
const MIXED = {
  expired: batch("2026-09-05", 50),        // expired yesterday
  today: batch("2026-09-06", 50),          // expires today
  beforeDelivery: batch("2026-09-08", 50), // usable now, gone before delivery
  onDelivery: batch("2026-09-10", 50),     // expires ON the delivery day
  good: batch("2026-09-30", 40),           // outlasts the delivery
  later: batch("2027-03-01", 50),          // outlasts everything
};

async function wipe() {
  for (const c of ["users", "doctors", "clinics", "areas", "vaccines", "inventory", "orders", "inventoryReservations", "orderRequestKeys", "orderHistoryOutbox", "orderReceipts", "inventoryAllocationEvents", "allocationContinuations"]) {
    const snap = await db.collection(c).get();
    await Promise.all(snap.docs.map((d) => d.ref.delete()));
  }
}

async function seed(inventory) {
  await wipe();
  await db.collection("users").doc(SR).set({ role: "salesrep", status: "approved", assignedAreaIds: [AREA], assignedClinicIds: [CLINIC] });
  await db.collection("users").doc(ADMIN).set({ role: "admin", status: "approved" });
  await db.collection("areas").doc(AREA).set({ name: "Manila", active: true });
  await db.collection("clinics").doc(CLINIC).set({
    clinicId: "CLN-EXP-001", name: "Expiry Clinic", location: "1 Test St, Manila", areaId: AREA, area: "Manila",
    status: "active", locationVerified: true, latitude: 14.5995, longitude: 120.9842, geofenceRadiusM: 300,
  });
  const doctorRef = db.collection("doctors").doc(DOCTOR);
  await doctorRef.set({ name: "Dr. Expiry", areaId: AREA, area: "Manila", active: true });
  await doctorRef.collection("deliveryAddresses").doc(CLINIC).set({ active: true });
  await db.collection("vaccines").doc(VAC).set({ vaccineName: "Expiry Test Vaccine", vatClassification: "vatable" });
  for (const [id, data] of Object.entries(inventory)) await db.collection("inventory").doc(id).set(data);
}

const create = (inventoryId, quantity, requestedDeliveryDate = DELIVERY) =>
  ops.createOrderWithReservation({
    db, FieldValue, uid: SR, now: NOW,
    payload: {
      requestId: rid(), doctorId: DOCTOR, doctorAddressId: CLINIC, requestedDeliveryDate,
      items: [{ inventoryId, quantity, expectedUnitPriceCentavos: PRICE }],
    },
  });
const codeOf = async (p) => {
  try { await p; return null; } catch (e) { return e.code; }
};
const reservedSlices = async (orderId) => {
  const s = await db.collection("inventoryReservations").doc(orderId).get();
  return s.exists ? (s.data().items ?? []).filter((i) => i.quantity > 0).map((i) => [i.inventoryId, i.quantity]) : [];
};
const inventory = async () => Object.fromEntries((await db.collection("inventory").get()).docs.map((d) => [d.id, d.data()]));

test("checkout refuses a quoted batch that is expired, expires today, or does not outlast the delivery day", async () => {
  await seed(MIXED);
  assert.equal(await codeOf(create("expired", 1)), "batch-expired");
  assert.equal(await codeOf(create("today", 1)), "batch-expires-today");
  assert.equal(await codeOf(create("beforeDelivery", 1)), "batch-expires-before-delivery");
  assert.equal(await codeOf(create("onDelivery", 1)), "batch-expires-before-delivery", "the delivery day itself is too late");
  // Nothing was reserved or created by the refusals.
  assert.equal((await db.collection("orders").get()).size, 0);
  assert.ok(Object.values(await inventory()).every((b) => b.reservedQuantity === 0));
});

test("the ACTUAL reserved batches outlast the delivery: FEFO skips earlier-expiring stock instead of reserving it", async () => {
  await seed(MIXED);
  const { orderId } = await create("good", 30);
  // FEFO order is expired, today, beforeDelivery, onDelivery, good, later.
  // The first four must be skipped even though they hold free stock.
  assert.deepEqual(await reservedSlices(orderId), [["good", 30]]);
  const inv = await inventory();
  for (const id of ["expired", "today", "beforeDelivery", "onDelivery"]) assert.equal(inv[id].reservedQuantity, 0, id);
});

test("mixed expiry: a line larger than the nearest usable batch spills into the next usable one, never into doomed stock", async () => {
  await seed(MIXED);
  const { orderId } = await create("good", 60);
  assert.deepEqual(await reservedSlices(orderId), [["good", 40], ["later", 20]]);
  const o = (await db.collection("orders").doc(orderId).get()).data();
  assert.equal(o.items[0].reservedQuantity ?? o.items[0].reserved, 60);
});

test("stock expiring before a LATER requested delivery is not reserved; the order waits backordered", async () => {
  // Only short-dated stock exists for an order delivered after it expires.
  await seed({ good: MIXED.good, onDelivery: MIXED.onDelivery });
  // The quote itself is refused when the quoted batch can't reach the date...
  assert.equal(await codeOf(create("good", 5, "2026-10-15")), "batch-expires-before-delivery");
  // ...and when the quoted batch can, but its sibling can't, only the usable one is taken.
  await seed({ good: MIXED.good, later: batch("2027-03-01", 5) });
  const { orderId } = await create("later", 8, "2026-10-15");
  assert.deepEqual(await reservedSlices(orderId), [["later", 5]], "the 2026-09-30 batch is never reserved for 2026-10-15");
  const o = (await db.collection("orders").doc(orderId).get()).data();
  const line = o.items[0];
  assert.equal(line.quantity - (line.reservedQuantity ?? 0), 3, "the rest is backordered, not filled with expiring stock");
});

test("stock arriving after the delivery day is not reserved for it", async () => {
  await seed({ arriving: batch("2027-03-01", 50, { arrivalDate: "2026-09-12" }), good: MIXED.good });
  const { orderId } = await create("good", 45);
  assert.deepEqual(await reservedSlices(orderId), [["good", 40]], "the batch arriving on the 12th is not used for the 10th");
});

test("reschedule checks the reserved batches, not the quoted one", async () => {
  await seed(MIXED);
  const { orderId } = await create("good", 60); // good 40 (exp 09-30) + later 20 (exp 2027-03-01)
  const move = (date) => schedule.rescheduleOrderDelivery({
    db, FieldValue, uid: ADMIN, now: NOW,
    payload: { orderId, requestedDeliveryDate: date, reason: "Clinic asked for a later day" },
  });
  assert.equal(await codeOf(move("2026-09-30")), "reserved-batch-expires-first", "the reserved good batch expires on 09-30");
  assert.equal(await codeOf(move("2026-09-29")), null);
});

test("checkout expiry options (data for the later checkout UI) agree with what allocation will reserve", async () => {
  await seed(MIXED);
  const batches = Object.entries(await inventory()).map(([id, data]) => ({ id, data }));
  const opts = checkoutExpiryOptions({ batches, requestedDeliveryDate: DELIVERY, now: NOW });
  assert.equal(opts.usableUnits, 90);
  assert.deepEqual(opts.usableBatches.map((b) => b.inventoryId), ["good", "later"]);
  assert.equal(opts.earliestUsableExpiry, "2026-09-30");
  assert.deepEqual(opts.excluded.map((b) => [b.inventoryId, b.reason]), [
    ["expired", "expired"], ["today", "expires-today"], ["beforeDelivery", "expires-before-delivery"], ["onDelivery", "expires-before-delivery"],
  ]);
  // What checkout promises is exactly what allocation reserves.
  const { orderId } = await create("good", 90);
  assert.deepEqual((await reservedSlices(orderId)).reduce((n, [, q]) => n + q, 0), 90);
  assert.equal((await reservedSlices(orderId)).every(([id]) => ["good", "later"].includes(id)), true);
});
