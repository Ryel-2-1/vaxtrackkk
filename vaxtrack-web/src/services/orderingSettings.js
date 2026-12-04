// Ordering settings — ONE document, operationsSettings/ordering. Firebase-free,
// so the Admin form, the Med Rep's order form and the tests share one reader
// (the Firestore side is orderingSettingsService.js). The server reads the
// same document the same way (functions/src/orderingSettings.js) and is the
// authority: it re-checks every new order against the saved value.

import { DEFAULT_MIN_LEAD_MINUTES } from "./requestedArrival.js";

export const ORDERING_SETTINGS_COLLECTION = "operationsSettings";
export const ORDERING_SETTINGS_DOC = "ordering";
export const MIN_LEAD_LIMITS = Object.freeze([0, 720]);

/** The settings in use: the saved lead time, else the 2-hour default. */
export function orderingSettingsOf(doc) {
  const v = doc?.minLeadMinutes;
  const ok = Number.isInteger(v) && v >= MIN_LEAD_LIMITS[0] && v <= MIN_LEAD_LIMITS[1];
  return { minLeadMinutes: ok ? v : DEFAULT_MIN_LEAD_MINUTES };
}

/** The Admin form's starting values. */
export function orderingFormValues(doc) {
  return { minLeadMinutes: String(orderingSettingsOf(doc).minLeadMinutes) };
}

/** Validate the Admin form: { ok, value, errors }, value being the document fields. */
export function validateOrderingSettings(input = {}) {
  const raw = input.minLeadMinutes;
  const text = typeof raw === "string" ? raw.trim() : raw;
  const [min, max] = MIN_LEAD_LIMITS;
  if (text === "" || text === null || text === undefined) {
    return { ok: false, value: null, errors: { minLeadMinutes: "Enter the minimum lead time." } };
  }
  const n = typeof text === "number" ? text : Number(text);
  if (!Number.isInteger(n) || n < min || n > max) {
    return { ok: false, value: null, errors: { minLeadMinutes: `Minimum lead time must be a whole number of minutes from ${min} to ${max}.` } };
  }
  return { ok: true, errors: {}, value: { minLeadMinutes: n } };
}
