"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { checkoutExpiryOptions } = require("../src/checkoutExpiry");

const NOW = new Date("2026-09-06T02:00:00.000Z"); // Manila 2026-09-06
const b = (id, expiryDate, quantity, extra = {}) => ({
  id, data: { quantity, reservedQuantity: 0, status: "OK", expiryDate, batchId: `B-${id}`, ...extra },
});

test("usable stock and the reason for every excluded batch, in FEFO order", () => {
  const r = checkoutExpiryOptions({
    now: NOW,
    requestedDeliveryDate: "2026-09-10",
    batches: [
      b("later", "2027-03-01", 50, { lotNumber: " LN-77 " }),
      b("expired", "2026-09-05", 50),
      b("good", "2026-09-30", 40, { reservedQuantity: 15 }),
      b("today", "2026-09-06", 50),
      b("onDay", "2026-09-10", 50),
      b("arriving", "2027-01-01", 10, { arrivalDate: "2026-09-12" }),
      b("full", "2027-02-01", 10, { reservedQuantity: 10 }),
      b("recalled", "2027-02-01", 10, { status: "Recalled" }),
      b("noExpiry", null, 10),
      { id: "ghost", data: null },
    ],
  });
  assert.equal(r.deliveryDate, "2026-09-10");
  assert.deepEqual(r.usableBatches.map((x) => [x.inventoryId, x.freeUnits]), [["good", 25], ["later", 50]]);
  assert.equal(r.usableBatches[1].lotNumber, "LN-77");
  assert.equal(r.usableUnits, 75);
  assert.equal(r.earliestUsableExpiry, "2026-09-30");
  assert.equal(r.latestDeliveryDate, "2027-02-28");
  assert.deepEqual(Object.fromEntries(r.excluded.map((x) => [x.inventoryId, x.reason])), {
    expired: "expired",
    today: "expires-today",
    onDay: "expires-before-delivery",
    arriving: "arrives-after-delivery",
    full: "no-free-stock",
    recalled: "unusable",
    noExpiry: "unusable",
  });
});

test("a past or missing delivery date is treated as today, like expiryGuard.usableThrough", () => {
  for (const requestedDeliveryDate of ["2026-09-01", null, "not a date"]) {
    const r = checkoutExpiryOptions({ now: NOW, requestedDeliveryDate, batches: [b("tomorrow", "2026-09-07", 5)] });
    assert.equal(r.deliveryDate, "2026-09-06");
    assert.equal(r.usableUnits, 5);
  }
});

test("nothing usable: empty answer, not an error", () => {
  const r = checkoutExpiryOptions({ now: NOW, requestedDeliveryDate: "2026-12-01", batches: [b("short", "2026-10-01", 5)] });
  assert.deepEqual([r.usableUnits, r.earliestUsableExpiry, r.latestDeliveryDate], [0, null, null]);
  assert.equal(r.excluded[0].reason, "expires-before-delivery");
  assert.deepEqual(checkoutExpiryOptions({ now: NOW, requestedDeliveryDate: "2026-09-10", batches: undefined }).usableBatches, []);
});
