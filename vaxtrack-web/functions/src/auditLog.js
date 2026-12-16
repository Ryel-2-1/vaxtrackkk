"use strict";

/**
 * The shared audit envelope and the `auditLog` collection (2026-12-06).
 *
 * VaxTrack already keeps domain ledgers, each written in the transaction that
 * makes the change it describes:
 *   staffAccountEvents          staff created / status / role / archived
 *   inventoryAuditEvents        batch edits, corrections, voids, removals
 *   inventoryAllocationEvents   reservations, releases, consumption (deterministic ids)
 *   orders/{id}/statusEvents    every order status change, from any writer (trigger)
 * Those stay the source of truth for WHAT changed. They do not record attempts
 * that were refused or failed, they have no common shape, and nothing ties one
 * user action across them. `auditLog` adds that, without touching their
 * content (the allocation ledger compares documents for idempotency, so its
 * fields must not change between retries):
 *
 *   auditLog/{id} = { v, actorUid, action, targetType, targetId, outcome,
 *                     errorCode, correlationId, source, atMs, at, details }
 *
 *   outcome       "succeeded" | "refused" (a PolicyError: the business rule
 *                 said no) | "failed" (anything else)
 *   correlationId one id per user action. A callable takes it from the
 *                 reserved `_correlationId` payload key (stripped before the
 *                 operation sees the payload) or makes one; a trigger uses its
 *                 CloudEvent id, which is the same on every redelivery.
 *   id            deterministic: {correlationId}__{action}__{outcome}. A
 *                 retried trigger or a client retry with the same correlation
 *                 id and the same outcome lands on the same document and is
 *                 written once (create; "already exists" is a no-op).
 *
 * Readable only by an approved Admin (firestore.rules); written only here.
 * Never contains payload content: the target is taken from known id fields
 * only, and `details` passes through redact().
 */

const crypto = require("node:crypto");

const AUDIT_LOG = "auditLog";
const AUDIT_SCHEMA_VERSION = 1;
/** Version of the `audit` envelope embedded in domain ledgers (staffAccountEvents). */
const STAFF_AUDIT_SCHEMA = 1;
const OUTCOMES = Object.freeze(["succeeded", "refused", "failed"]);
const CORRELATION_KEY = "_correlationId";
const CORRELATION_RE = /^[A-Za-z0-9_-]{8,80}$/;

/**
 * Callables that only read. They are not audited: a read changes nothing and
 * would only add a write per page view. Everything else is.
 */
const READ_ONLY_CALLABLES = Object.freeze(new Set([
  "getOrderMedRepNames",
  "listMedRepDoctorAddresses",
  "getCancelledShipmentAudit",
  "getStaffEmailVerification",
  "previewRiderRecovery",
  "getReservationProvenance",
  "getSalesReport",
  "getSuggestedOrders",
]));

/** Payload keys that name the affected record, in priority order: [key, targetType]. */
const TARGET_KEYS = Object.freeze([
  ["orderId", "order"],
  ["targetUid", "user"],
  ["riderUid", "user"],
  ["riderId", "user"],
  ["inventoryId", "inventory"],
  ["batchId", "inventory"],
  ["vaccineId", "vaccine"],
  ["returnId", "inventoryReturn"],
  ["invoiceId", "invoice"],
  ["tripId", "riderTrip"],
  ["zeroRateRequestId", "zeroRateRequest"],
  ["requestId", "request"],
]);

const ID_RE = /^[^/\s]{1,200}$/;

function newCorrelationId() {
  return crypto.randomUUID();
}

function validCorrelationId(value) {
  return typeof value === "string" && CORRELATION_RE.test(value);
}

/**
 * Split the reserved correlation key off a callable payload. The operation
 * always receives the payload WITHOUT it (many validators refuse unknown keys).
 * An absent or malformed id is replaced by a fresh one, never trusted.
 */
function takeCorrelationId(data) {
  if (!data || typeof data !== "object" || Array.isArray(data) || !Object.prototype.hasOwnProperty.call(data, CORRELATION_KEY)) {
    return { correlationId: newCorrelationId(), data, clientSupplied: false };
  }
  const { [CORRELATION_KEY]: supplied, ...rest } = data;
  return validCorrelationId(supplied)
    ? { correlationId: supplied, data: rest, clientSupplied: true }
    : { correlationId: newCorrelationId(), data: rest, clientSupplied: false };
}

/** { type, id } of the affected record, from known id keys only; else { type: null, id: null }. */
function targetFromPayload(payload) {
  if (payload && typeof payload === "object" && !Array.isArray(payload)) {
    for (const [key, type] of TARGET_KEYS) {
      const value = payload[key];
      if (typeof value === "string" && ID_RE.test(value)) return { type, id: value };
    }
    if (Array.isArray(payload.orderIds) && payload.orderIds.length > 0) {
      const ids = payload.orderIds.filter((v) => typeof v === "string" && ID_RE.test(v));
      if (ids.length > 0) return { type: "order", id: ids.length === 1 ? ids[0] : `${ids[0]}+${ids.length - 1}` };
    }
  }
  return { type: null, id: null };
}

// ---------------------------------------------------------------- redaction

/** Field names whose VALUES never leave the server in logs or audit details. */
const SENSITIVE_KEY_RE = /(pass(word)?|secret|token|api[-_]?key|authorization|cookie|session|credential|setup[-_]?link|reset[-_]?link|link|email|phone|mobile|address|street|lat(itude)?$|lng$|lon(gitude)?$|coord|location|signature|photo|image|proof|tin$|tax[-_]?id|birth|name$|fullname|displayname|notes?$|reason$|instructions?)/i;
const EMAIL_RE = /[^\s@<>"']+@[^\s@<>"']+\.[A-Za-z]{2,}/g;
const PHONE_RE = /(?:\+?63|0)9\d{2}[\s-]?\d{3}[\s-]?\d{4}/g;
const BEARER_RE = /\b(bearer|token|key)[=:\s]+[A-Za-z0-9._~+/-]{12,}=*/gi;
const URL_SECRET_RE = /([?&](?:oobCode|apiKey|token|key|code|sig|signature)=)[^&\s]+/gi;
const MAX_DEPTH = 4;
const MAX_STRING = 300;

/** A string with emails, PH mobile numbers, bearer tokens and URL secrets masked, and capped in length. */
function redactText(value) {
  const text = String(value)
    .replace(URL_SECRET_RE, "$1[redacted]")
    .replace(BEARER_RE, "$1 [redacted]")
    .replace(EMAIL_RE, "[email]")
    .replace(PHONE_RE, "[phone]");
  return text.length > MAX_STRING ? `${text.slice(0, MAX_STRING)}…` : text;
}

/**
 * A copy safe to log or store: sensitive keys become "[redacted]", strings are
 * masked by redactText, depth and array length are bounded. Numbers, booleans
 * and null pass through. Never mutates the input.
 */
function redact(value, depth = 0) {
  if (value === null || value === undefined) return value ?? null;
  if (typeof value === "string") return redactText(value);
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (value instanceof Date) return value.toISOString();
  if (depth >= MAX_DEPTH) return "[truncated]";
  if (Array.isArray(value)) return value.slice(0, 20).map((v) => redact(v, depth + 1));
  if (typeof value === "object") {
    const out = {};
    for (const [key, v] of Object.entries(value).slice(0, 40)) {
      out[key] = SENSITIVE_KEY_RE.test(key) ? "[redacted]" : redact(v, depth + 1);
    }
    return out;
  }
  return `[${typeof value}]`;
}

/**
 * Structured error report for Cloud Logging: what failed, where, under which
 * correlation id — never the payload, the message of an unknown error (it can
 * echo user input), or a stack with values. PolicyErrors are expected refusals
 * and carry their stable code.
 */
function errorReport({ error, context, correlationId = null, uid = null, details = undefined }) {
  const policy = error?.name === "PolicyError" && typeof error.code === "string";
  return {
    context: typeof context === "string" ? context : null,
    correlationId,
    actorUid: typeof uid === "string" ? uid : null,
    errorType: error?.constructor?.name ?? typeof error,
    errorCode: policy ? error.code : (typeof error?.code === "string" || typeof error?.code === "number" ? String(error.code) : null),
    // A PolicyError message is our own fixed sentence; any other message may
    // contain user data, so it is masked.
    message: policy ? error.message : redactText(error?.message ?? ""),
    stackTop: typeof error?.stack === "string" ? redactText(error.stack.split("\n").slice(0, 3).join(" | ")) : null,
    ...(details !== undefined ? { details: redact(details) } : {}),
  };
}

// ---------------------------------------------------------------- envelope

/** The `audit` map embedded in a domain ledger record. */
function auditEnvelope({ schema = STAFF_AUDIT_SCHEMA, actorUid = null, action, target, outcome = "succeeded", correlationId = null, errorCode = null }) {
  return {
    audit: {
      v: schema,
      actorUid: typeof actorUid === "string" ? actorUid : null,
      action,
      targetType: target?.type ?? null,
      targetId: target?.id ?? null,
      outcome: OUTCOMES.includes(outcome) ? outcome : "failed",
      errorCode: errorCode ?? null,
      correlationId: correlationId ?? null,
    },
  };
}

function classifyOutcome(error) {
  if (!error) return { outcome: "succeeded", errorCode: null };
  if (error?.name === "PolicyError" && typeof error.code === "string") return { outcome: "refused", errorCode: error.code };
  return { outcome: "failed", errorCode: "internal" };
}

const safeIdPart = (v) => String(v).replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 120);

/** A trigger's CloudEvent id as a valid correlation id (same on every redelivery). */
function triggerCorrelationId(eventId) {
  return String(eventId ?? "").replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 80).padEnd(8, "_");
}

function auditDocId({ correlationId, action, outcome }) {
  return `${safeIdPart(correlationId)}__${safeIdPart(action)}__${safeIdPart(outcome)}`;
}

/** A complete auditLog document (without the server timestamp). Pure. */
function buildAuditEntry({ actorUid = null, action, target = { type: null, id: null }, outcome, errorCode = null, correlationId, source, atMs, details = null }) {
  if (typeof action !== "string" || action === "") throw new Error("audit action required");
  if (!validCorrelationId(correlationId)) throw new Error("audit correlationId invalid");
  if (!OUTCOMES.includes(outcome)) throw new Error(`audit outcome invalid: ${outcome}`);
  return {
    v: AUDIT_SCHEMA_VERSION,
    actorUid: typeof actorUid === "string" ? actorUid : null,
    action,
    targetType: target?.type ?? null,
    targetId: target?.id ?? null,
    outcome,
    errorCode: errorCode ?? null,
    correlationId,
    source,
    atMs,
    details: details == null ? null : redact(details),
  };
}

/**
 * Write one entry, exactly once per (correlationId, action, outcome).
 * Returns { recorded: true } or { recorded: false, reason: "duplicate" }.
 */
async function recordAudit({ db, FieldValue, entry }) {
  const ref = db.collection(AUDIT_LOG).doc(auditDocId(entry));
  try {
    await ref.create({ ...entry, at: FieldValue.serverTimestamp() });
    return { recorded: true, id: ref.id };
  } catch (error) {
    // gRPC 6 = ALREADY_EXISTS: the same event was already recorded (a retry).
    if (error?.code === 6 || error?.code === "already-exists" || /already exists/i.test(error?.message ?? "")) {
      return { recorded: false, reason: "duplicate", id: ref.id };
    }
    throw error;
  }
}

/**
 * Run one callable operation and record its outcome. The audit write never
 * changes the caller's result: if it fails, that is logged (redacted) and the
 * operation's own result or error is returned unchanged.
 *
 *   run({ data, correlationId }) → the operation, with the payload stripped
 *   of `_correlationId`.
 */
async function runAudited({ db, FieldValue, name, uid, data, now = new Date(), run, logger = null }) {
  const { correlationId, data: payload } = takeCorrelationId(data);
  if (READ_ONLY_CALLABLES.has(name)) return run({ data: payload, correlationId });

  let result;
  let failure = null;
  try {
    result = await run({ data: payload, correlationId });
  } catch (error) {
    failure = error;
  }
  const { outcome, errorCode } = classifyOutcome(failure);
  try {
    await recordAudit({
      db,
      FieldValue,
      entry: buildAuditEntry({
        actorUid: uid,
        action: `callable.${name}`,
        target: targetFromPayload(payload),
        outcome,
        errorCode,
        correlationId,
        source: "callable",
        atMs: now.getTime(),
      }),
    });
  } catch (auditError) {
    logger?.error?.("audit write failed", errorReport({ error: auditError, context: `audit:${name}`, correlationId, uid }));
  }
  if (failure) {
    if (failure && typeof failure === "object" && !("correlationId" in failure)) {
      try { failure.correlationId = correlationId; } catch { /* frozen error: fine */ }
    }
    throw failure;
  }
  return result;
}

// ---------------------------------------------------------------- config changes

/** Configuration documents an Admin writes from the browser, audited by trigger. */
const AUDITED_CONFIG = Object.freeze({
  operationsSettings: "operationsSettings/{settingId}",
  inventoryAnalyticsConfig: "inventoryAnalyticsConfig/{vaccineId}",
});

const BOOKKEEPING = new Set(["updatedAt", "updatedByUid", "createdAt"]);

function sameValue(a, b) {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

/** Plain-JSON form of a Firestore value (Timestamps → ms). */
function plain(value) {
  if (value && typeof value.toMillis === "function") return value.toMillis();
  if (Array.isArray(value)) return value.map(plain);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, plain(v)]));
  return value;
}

/**
 * The audit entry for one config document write, or null when nothing but
 * bookkeeping changed. The actor is the document's own `updatedByUid`, which
 * firestore.rules pins to the writer (operationsSettings) — never guessed.
 */
function configChangeEntry({ collection, docId, before, after, eventId, atMs }) {
  const b = before ? plain(before) : {};
  const a = after ? plain(after) : {};
  const keys = [...new Set([...Object.keys(b), ...Object.keys(a)])].filter((k) => !BOOKKEEPING.has(k)).sort();
  const changed = keys.filter((k) => !sameValue(b[k], a[k]));
  if (changed.length === 0 && before && after) return null;
  const action = !before ? "config.created" : !after ? "config.deleted" : "config.updated";
  return buildAuditEntry({
    actorUid: (after?.updatedByUid ?? before?.updatedByUid) || null,
    action: `${action}.${collection}`,
    target: { type: collection, id: docId },
    outcome: "succeeded",
    correlationId: triggerCorrelationId(eventId),
    source: "trigger",
    atMs,
    details: {
      changedFields: changed,
      before: Object.fromEntries(changed.map((k) => [k, b[k] ?? null])),
      after: Object.fromEntries(changed.map((k) => [k, a[k] ?? null])),
    },
  });
}

/** The audit entry for an order status change (recordOrderStatusEvent's derived event). */
function orderStatusEntry({ orderId, statusEvent, eventId, atMs }) {
  if (!statusEvent) return null;
  const to = statusEvent.to;
  // Dispatch and proof-of-delivery outcomes get their own action names so the
  // log can be filtered by them; every other transition is order.status.
  const action = to === "in_transit" && statusEvent.from !== "delayed" ? "dispatch.departed"
    : to === "delivered" ? "pod.delivered"
    : to === "delivery_failed" ? "pod.failed"
    : `order.status.${to}`;
  return buildAuditEntry({
    actorUid: statusEvent.actorUid ?? null,
    action,
    target: { type: "order", id: orderId },
    outcome: "succeeded",
    correlationId: triggerCorrelationId(eventId),
    source: "trigger",
    atMs,
    details: { from: statusEvent.from ?? null, to, riderId: statusEvent.riderId ?? null },
  });
}

module.exports = {
  AUDIT_LOG,
  AUDIT_SCHEMA_VERSION,
  STAFF_AUDIT_SCHEMA,
  OUTCOMES,
  CORRELATION_KEY,
  READ_ONLY_CALLABLES,
  AUDITED_CONFIG,
  newCorrelationId,
  validCorrelationId,
  takeCorrelationId,
  targetFromPayload,
  redact,
  redactText,
  errorReport,
  auditEnvelope,
  classifyOutcome,
  auditDocId,
  triggerCorrelationId,
  buildAuditEntry,
  recordAudit,
  runAudited,
  configChangeEntry,
  orderStatusEntry,
};
