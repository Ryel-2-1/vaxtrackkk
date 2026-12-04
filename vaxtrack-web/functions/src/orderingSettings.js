"use strict";

/**
 * Ordering settings: ONE document, operationsSettings/ordering, written by the
 * Admin (Settings → Routing → Ordering) and read here when a Med Rep places an
 * order. firestore.rules validOrderingSettings allows exactly these fields;
 * src/services/orderingSettings.js reads the document the same way.
 *
 *   minLeadMinutes  least time between placing an order and the latest arrival
 *                   a timed request accepts (0–720; 0 turns the check off).
 *
 * A missing, unreadable or out-of-range value means the default, never "no
 * check": the default protects dispatch until an Admin decides otherwise.
 */

const { DEFAULT_MIN_LEAD_MINUTES } = require("./requestedArrival");

const ORDERING_SETTINGS_COLLECTION = "operationsSettings";
const ORDERING_SETTINGS_DOC = "ordering";
const MIN_LEAD_LIMITS = Object.freeze([0, 720]);

function orderingSettingsOf(doc) {
  const v = doc?.minLeadMinutes;
  const ok = Number.isInteger(v) && v >= MIN_LEAD_LIMITS[0] && v <= MIN_LEAD_LIMITS[1];
  return { minLeadMinutes: ok ? v : DEFAULT_MIN_LEAD_MINUTES };
}

/** The settings document's reference, for a transaction to read. */
function orderingSettingsRef(db) {
  return db.collection(ORDERING_SETTINGS_COLLECTION).doc(ORDERING_SETTINGS_DOC);
}

module.exports = {
  ORDERING_SETTINGS_COLLECTION,
  ORDERING_SETTINGS_DOC,
  MIN_LEAD_LIMITS,
  orderingSettingsOf,
  orderingSettingsRef,
};
