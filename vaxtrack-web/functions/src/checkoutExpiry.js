"use strict";

/**
 * Checkout expiry data (2026-12-06): what one product's batches can actually
 * supply for a requested delivery date, and why the rest cannot. Prepared for
 * the later checkout UI pass, which today only learns about expiry from a
 * refusal after "Place order".
 *
 * It answers with the SAME functions allocation uses (allocation.allocatableUnits,
 * expiryGuard.outlastsDate / arrivesBy, compareFefo), so the checkout can never
 * promise stock that allocation would skip:
 *
 *   usableBatches         FEFO order, each { inventoryId, batchId, lotNumber,
 *                         expiryDate, arrivalDate, freeUnits } — the batches
 *                         allocation may reserve for that date
 *   usableUnits           their free units in total (others' reservations excluded)
 *   earliestUsableExpiry  the first expiry that still works (or null)
 *   latestDeliveryDate    the last delivery date the longest-dated usable stock
 *                         still serves: the day before its expiry (or null)
 *   excluded              every other batch with a reason: expired,
 *                         expires-today, expires-before-delivery (expiry on or
 *                         before the date), arrives-after-delivery,
 *                         no-free-stock, unusable (status, void, counters)
 *
 * Advisory only: the server re-checks everything inside the order transaction.
 * Pure: no Firestore. Batches are { id, data } as read from `inventory`.
 */

const { allocatableUnits, compareFefo } = require("./allocation");
const { outlastsDate, arrivesBy } = require("./expiryGuard");
const { isoDateOnly, manilaDateString } = require("./policy");

function dayBefore(iso) {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}

function exclusionReason(data, deliveryDate, today) {
  const expiry = isoDateOnly(data?.expiryDate);
  if (expiry === null) return "unusable";
  if (expiry < today) return "expired";
  if (expiry === today) return "expires-today";
  if (!outlastsDate(data, deliveryDate)) return "expires-before-delivery";
  if (!arrivesBy(data, deliveryDate)) return "arrives-after-delivery";
  return null;
}

function checkoutExpiryOptions({ batches, requestedDeliveryDate, now = new Date() }) {
  const today = manilaDateString(now);
  const requested = isoDateOnly(requestedDeliveryDate);
  // Same as expiryGuard.usableThrough: never earlier than today.
  const deliveryDate = requested && requested > today ? requested : today;
  const sorted = [...(Array.isArray(batches) ? batches : [])]
    .filter((b) => b && typeof b.id === "string" && b.data && typeof b.data === "object")
    .sort(compareFefo);

  const usableBatches = [];
  const excluded = [];
  for (const { id, data } of sorted) {
    const view = {
      inventoryId: id,
      batchId: typeof data?.batchId === "string" ? data.batchId : null,
      lotNumber: typeof data?.lotNumber === "string" && data.lotNumber.trim() ? data.lotNumber.trim() : null,
      expiryDate: isoDateOnly(data?.expiryDate),
      arrivalDate: isoDateOnly(data?.arrivalDate),
    };
    const dateReason = exclusionReason(data, deliveryDate, today);
    if (dateReason) {
      excluded.push({ ...view, reason: dateReason });
      continue;
    }
    const free = allocatableUnits(data, now);
    if (free <= 0) {
      // allocatableUnits is 0 for a bad status, a void or corrupt counters too.
      excluded.push({ ...view, reason: data && Number(data.quantity) - Number(data.reservedQuantity ?? 0) <= 0 ? "no-free-stock" : "unusable" });
      continue;
    }
    usableBatches.push({ ...view, freeUnits: free });
  }

  const longest = usableBatches.reduce((max, b) => (b.expiryDate > (max ?? "") ? b.expiryDate : max), null);
  return {
    deliveryDate,
    usableBatches,
    usableUnits: usableBatches.reduce((n, b) => n + b.freeUnits, 0),
    earliestUsableExpiry: usableBatches[0]?.expiryDate ?? null,
    latestDeliveryDate: longest ? dayBefore(longest) : null,
    excluded,
  };
}

module.exports = { checkoutExpiryOptions };
