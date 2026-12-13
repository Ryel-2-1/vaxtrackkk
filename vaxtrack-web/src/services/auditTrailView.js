/**
 * Admin Audit Trail — pure presentation model for `auditLog` entries.
 *
 * An entry (functions/src/auditLog.js) is
 *   { actorUid, action, targetType, targetId, outcome, errorCode,
 *     correlationId, source, atMs, details }
 * `action` is either `callable.<name>` (one per server action a person asked
 * for, including refused and failed attempts), a status-change action written
 * by the order trigger (`order.status.<to>`, `dispatch.departed`,
 * `pod.delivered`, `pod.failed`), or a settings change
 * (`config.<created|updated|deleted>.<collection>`).
 *
 * Nothing here touches Firebase; the page and tests share it.
 */

export const OUTCOMES = Object.freeze(["succeeded", "refused", "failed"]);

export const OUTCOME_LABEL = Object.freeze({
  succeeded: "Succeeded",
  refused: "Refused",
  failed: "Failed",
});

export const CATEGORIES = Object.freeze([
  { key: "orders", label: "Orders" },
  { key: "dispatch", label: "Dispatch" },
  { key: "delivery", label: "Delivery" },
  { key: "inventory", label: "Inventory" },
  { key: "invoices", label: "Invoices" },
  { key: "staff", label: "Staff accounts" },
  { key: "settings", label: "Settings" },
  { key: "other", label: "Other" },
]);

/** Server actions a person can ask for: [category, what they did]. */
const CALLABLES = Object.freeze({
  createOrderWithReservation: ["orders", "Placed an order"],
  cancelOrderWithInventoryRelease: ["orders", "Cancelled an order"],
  rescheduleOrderDelivery: ["orders", "Rescheduled a delivery"],
  correctOrderDestination: ["orders", "Corrected an order's destination"],
  requestOrderDestinationChange: ["orders", "Requested a destination change"],
  reviewOrderDestinationChange: ["orders", "Reviewed a destination change"],
  requestZeroRateApproval: ["orders", "Requested zero-rating approval"],
  reviewZeroRateApproval: ["orders", "Reviewed a zero-rating request"],

  assignRiderToOrder: ["dispatch", "Assigned a rider"],
  finalizeRiderDispatch: ["dispatch", "Finalized a dispatch"],
  confirmRiderReturnToHub: ["dispatch", "Confirmed a rider's return to the hub"],
  recheckRiderTripStates: ["dispatch", "Re-checked rider trip status"],
  applyRiderRecovery: ["dispatch", "Recovered a rider's trip"],

  validateDeliveryCompletionGeofence: ["delivery", "Checked the rider is at the destination"],
  markOrderDeliveredWithInventoryConsumption: ["delivery", "Completed a delivery"],
  submitOfflineDeliveryCompletion: ["delivery", "Submitted an offline delivery completion"],
  resolveOfflineCompletionReview: ["delivery", "Reviewed an offline delivery completion"],
  reportDeliveryFailure: ["delivery", "Reported a failed delivery"],
  confirmReturnDisposition: ["delivery", "Confirmed returned stock"],
  requeueFailedOrder: ["delivery", "Re-queued a failed order"],

  addStockBatchWithAllocation: ["inventory", "Added a stock batch"],
  updateBatchMetadata: ["inventory", "Edited a stock batch"],
  correctStockQuantity: ["inventory", "Corrected a stock quantity"],
  voidInventoryBatch: ["inventory", "Voided a stock batch"],
  removeUnusableStock: ["inventory", "Removed unusable stock"],
  setVaccineArchived: ["inventory", "Archived or restored a vaccine"],
  recheckStockAlerts: ["inventory", "Re-checked stock alerts"],

  saveInvoiceDraftForPricedOrder: ["invoices", "Saved an invoice draft"],
  issueInvoiceForPricedOrder: ["invoices", "Issued an invoice"],

  createStaffAccount: ["staff", "Created a staff account"],
  createStaffSetupLink: ["staff", "Created a password setup link"],
  setStaffStatus: ["staff", "Changed a staff account's status"],
  setStaffRole: ["staff", "Changed a staff account's role"],
  archiveStaffAccount: ["staff", "Archived a staff account"],
});

export const STATUS_LABEL = Object.freeze({
  pending_dispatch: "Pending dispatch",
  assigned: "Assigned",
  loading: "Loading",
  in_transit: "In transit",
  delayed: "Delayed",
  delivered: "Delivered",
  delivery_failed: "Delivery failed",
  cancelled: "Cancelled",
});

const statusText = (value) => STATUS_LABEL[value] || (typeof value === "string" && value ? value.replace(/_/g, " ") : "unknown");

const CONFIG_LABEL = Object.freeze({
  operationsSettings: "operations settings",
  inventoryAnalyticsConfig: "forecast settings",
});

/** "createOrderWithReservation" → "create order with reservation" (an unknown action stays readable). */
function humanize(name) {
  return String(name || "")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[._]/g, " ")
    .trim()
    .toLowerCase();
}

/** { category, label, recordedBy } for an action string. recordedBy: "person" | "system". */
export function describeAction(action) {
  const text = typeof action === "string" ? action : "";
  if (text.startsWith("callable.")) {
    const name = text.slice("callable.".length);
    const known = CALLABLES[name];
    if (known) return { category: known[0], label: known[1], recordedBy: "person" };
    const words = humanize(name);
    return { category: "other", label: words ? words[0].toUpperCase() + words.slice(1) : "Unknown action", recordedBy: "person" };
  }
  if (text === "dispatch.departed") return { category: "dispatch", label: "Order left with the rider", recordedBy: "system" };
  if (text === "pod.delivered") return { category: "delivery", label: "Order marked delivered", recordedBy: "system" };
  if (text === "pod.failed") return { category: "delivery", label: "Order marked delivery failed", recordedBy: "system" };
  if (text.startsWith("order.status.")) {
    return { category: "orders", label: `Order status changed to ${statusText(text.slice("order.status.".length))}`, recordedBy: "system" };
  }
  const config = /^config\.(created|updated|deleted)\.(.+)$/.exec(text);
  if (config) {
    const what = CONFIG_LABEL[config[2]] || humanize(config[2]);
    const verb = { created: "Created", updated: "Changed", deleted: "Deleted" }[config[1]];
    return { category: "settings", label: `${verb} ${what}`, recordedBy: "system" };
  }
  const words = humanize(text);
  return { category: "other", label: words ? words[0].toUpperCase() + words.slice(1) : "Unknown action", recordedBy: "system" };
}

/** A staff member's display name from a users/{uid} document. */
export function personLabel(user) {
  if (!user) return null;
  const name = [user.fullName, user.name, user.displayName].find((v) => typeof v === "string" && v.trim());
  return name ? name.trim() : (typeof user.email === "string" && user.email ? user.email : null);
}

const ROLE_LABEL = Object.freeze({ admin: "Admin", dispatcher: "Dispatcher", salesrep: "Med Rep", rider: "Rider" });

/** Who did it: "Name (Role)", "System" for no actor, or "Unknown account" for a uid not in the directory. */
export function actorLabel(actorUid, usersById) {
  if (!actorUid) return "System";
  const user = usersById?.get?.(actorUid);
  if (!user) return "Unknown account";
  const name = personLabel(user) || "Unnamed account";
  const role = ROLE_LABEL[user.role];
  return role ? `${name} (${role})` : name;
}

const TARGET_LABEL = Object.freeze({
  order: "Order",
  user: "Staff account",
  inventory: "Stock batch",
  vaccine: "Vaccine",
  inventoryReturn: "Returned stock",
  invoice: "Invoice",
  riderTrip: "Rider trip",
  zeroRateRequest: "Zero-rating request",
  request: "Request",
  operationsSettings: "Settings",
  inventoryAnalyticsConfig: "Forecast settings",
});

/** The order id(s) an entry names. A multi-order target is stored as "<first>+<n more>". */
export function orderIdsOf(entry) {
  if (entry?.targetType !== "order" || typeof entry.targetId !== "string") return [];
  const match = /^(.+)\+(\d+)$/.exec(entry.targetId);
  return [match ? match[1] : entry.targetId];
}

/** The record the entry is about, in words. Order ids become order numbers when known. */
export function targetLabel(entry, { orderNumbers, usersById } = {}) {
  const type = entry?.targetType;
  const id = entry?.targetId;
  if (!type || !id) return "—";
  if (type === "order") {
    const match = /^(.+)\+(\d+)$/.exec(id);
    const first = match ? match[1] : id;
    const number = orderNumbers?.get?.(first);
    const base = number || `Order ${first}`;
    return match ? `${base} and ${match[2]} more` : base;
  }
  // A new order's request key (the order has no id until it is created).
  if (type === "request") return entry.action === "callable.createOrderWithReservation" ? "New order" : "Request";
  if (type === "user") {
    const name = personLabel(usersById?.get?.(id));
    return name ? `Staff: ${name}` : `Staff account ${id}`;
  }
  const label = TARGET_LABEL[type] || humanize(type);
  return `${label} ${id}`;
}

/** Plain-words detail lines for the expanded row (never raw JSON). */
export function detailLines(entry) {
  const lines = [];
  const d = entry?.details && typeof entry.details === "object" ? entry.details : null;
  if (d && ("from" in d || "to" in d)) {
    lines.push(`Status: ${d.from ? statusText(d.from) : "new order"} → ${statusText(d.to)}`);
  }
  if (d && Array.isArray(d.changedFields) && d.changedFields.length > 0) {
    for (const field of d.changedFields) {
      lines.push(`${field}: ${formatValue(d.before?.[field])} → ${formatValue(d.after?.[field])}`);
    }
  }
  if (entry?.targetType === "request" && entry.targetId) lines.push(`Request key: ${entry.targetId}`);
  if (entry?.errorCode) lines.push(`Reason code: ${entry.errorCode}`);
  if (entry?.source) lines.push(`Recorded by: ${entry.source === "callable" ? "server action" : "automatic record"}`);
  if (entry?.correlationId) lines.push(`Reference: ${entry.correlationId}`);
  return lines;
}

function formatValue(value) {
  if (value === null || value === undefined || value === "") return "(none)";
  if (Array.isArray(value)) return value.length ? value.map(formatValue).join(", ") : "(none)";
  if (typeof value === "object") return "(changed)";
  return String(value);
}

/** "13 Dec 2026, 4:05 PM" in Manila time. */
export function formatAuditTime(ms) {
  if (!Number.isFinite(ms)) return "—";
  return new Date(ms).toLocaleString("en-PH", {
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZone: "Asia/Manila",
  });
}

/** The first 8 characters of a correlation id, enough to tell entries apart on screen. */
export function shortReference(correlationId) {
  return typeof correlationId === "string" ? correlationId.slice(0, 8) : "";
}

// ---------------------------------------------------------------- dates

const DAY_MS = 86400000;
export const MAX_RANGE_DAYS = 92;

/** 'YYYY-MM-DD' in Manila for an instant. */
export function manilaDate(ms) {
  return new Date(ms + 8 * 3600000).toISOString().slice(0, 10);
}

/** The default range: the last 7 Manila days, today included. */
export function defaultRange(nowMs = Date.now()) {
  return { from: manilaDate(nowMs - 6 * DAY_MS), to: manilaDate(nowMs) };
}

/**
 * The query bounds for a Manila date range: { fromMs, toMs } with toMs
 * exclusive (the start of the day after `to`), or { error } in plain words.
 */
export function rangeBounds({ from, to }) {
  const valid = (s) => typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s) && Number.isFinite(Date.parse(`${s}T00:00:00+08:00`));
  if (!valid(from) || !valid(to)) return { error: "Choose both a start and an end date." };
  const fromMs = Date.parse(`${from}T00:00:00+08:00`);
  const toMs = Date.parse(`${to}T00:00:00+08:00`) + DAY_MS;
  if (toMs <= fromMs) return { error: "The end date must be on or after the start date." };
  if (toMs - fromMs > MAX_RANGE_DAYS * DAY_MS) return { error: `Choose a range of ${MAX_RANGE_DAYS} days or fewer.` };
  return { fromMs, toMs };
}

// ---------------------------------------------------------------- rows + filters

/** One display row per entry. */
export function auditRow(entry, lookups = {}) {
  const action = describeAction(entry?.action);
  return {
    id: entry.id,
    atMs: Number(entry.atMs),
    time: formatAuditTime(Number(entry.atMs)),
    actorUid: entry.actorUid || null,
    actor: actorLabel(entry.actorUid, lookups.usersById),
    category: action.category,
    action: action.label,
    recordedBy: action.recordedBy,
    target: targetLabel(entry, lookups),
    outcome: OUTCOMES.includes(entry.outcome) ? entry.outcome : "failed",
    errorCode: entry.errorCode || null,
    correlationId: entry.correlationId || "",
    reference: shortReference(entry.correlationId),
    details: detailLines(entry),
  };
}

/**
 * Rows matching the filters. `search` matches the person, action, record,
 * reason code and reference (case-insensitive); the reference matches by prefix
 * too, so a short reference copied from the table finds the full entry.
 */
export function filterAuditRows(rows, { category = "all", outcome = "all", actorUid = "all", search = "" } = {}) {
  const term = String(search || "").trim().toLowerCase();
  return rows.filter((row) => {
    if (category !== "all" && row.category !== category) return false;
    if (outcome !== "all" && row.outcome !== outcome) return false;
    if (actorUid !== "all") {
      if (actorUid === "system" ? row.actorUid !== null : row.actorUid !== actorUid) return false;
    }
    if (!term) return true;
    const haystack = `${row.actor} ${row.action} ${row.target} ${row.errorCode || ""} ${row.correlationId}`.toLowerCase();
    return haystack.includes(term);
  });
}

/** Counts for the summary cards. */
export function summarize(rows) {
  const out = { total: rows.length, succeeded: 0, refused: 0, failed: 0 };
  for (const row of rows) out[row.outcome] = (out[row.outcome] || 0) + 1;
  return out;
}

/** People who appear in the rows, for the "Person" filter: [{ value, label }], System last. */
export function actorOptions(rows) {
  const seen = new Map();
  let system = false;
  for (const row of rows) {
    if (row.actorUid === null) system = true;
    else if (!seen.has(row.actorUid)) seen.set(row.actorUid, row.actor);
  }
  const options = [...seen.entries()].map(([value, label]) => ({ value, label })).sort((a, b) => a.label.localeCompare(b.label));
  if (system) options.push({ value: "system", label: "System" });
  return options;
}

// ---------------------------------------------------------------- export

export const CSV_HEADERS = Object.freeze(["Time (Manila)", "Person", "Action", "Record", "Outcome", "Reason code", "Reference"]);

/**
 * A spreadsheet cell that cannot run as a formula: a value starting with
 * = + - @ (or a tab/carriage return) gets a leading apostrophe.
 */
export function safeCell(value) {
  const text = value === null || value === undefined ? "" : String(value);
  return /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
}

export function csvRows(rows) {
  return rows.map((row) => [
    row.time,
    row.actor,
    row.action,
    row.target,
    OUTCOME_LABEL[row.outcome] || row.outcome,
    row.errorCode || "",
    row.correlationId,
  ].map(safeCell));
}
