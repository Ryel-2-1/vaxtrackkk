/**
 * Correlation ids for the server audit log (functions/src/auditLog.js).
 *
 * Every state-changing callable writes one `auditLog` entry per outcome, keyed
 * `{correlationId}__{action}__{outcome}`. A callable payload may carry the
 * reserved `_correlationId` key (8–80 of A-Z a-z 0-9 _ -); the server strips it
 * before the operation runs, so it never changes authorization or what the
 * operation does. Older clients that omit it get a fresh server-made id.
 *
 * One id per intentional submission:
 * - the first send of a submission gets a new opaque id;
 * - sending the SAME submission again (same callable, same payload) before it
 *   has succeeded, within REUSE_WINDOW_MS, is a retry and reuses that id, so
 *   the audit log stores it once per outcome;
 * - a success ends the submission: the next action gets a new id, even with an
 *   identical payload (e.g. deactivate → reactivate → deactivate);
 * - a different payload is a different submission.
 *
 * Independent of business retry keys (e.g. Correct Stock's `requestId`): this
 * module never reads, makes or replaces those; it only adds `_correlationId`.
 */

export const CORRELATION_KEY = "_correlationId";
export const REUSE_WINDOW_MS = 10 * 60 * 1000;
const CORRELATION_RE = /^[A-Za-z0-9_-]{8,80}$/;

/** A new opaque id: 24 random bytes, base64url (32 characters). */
export function newCorrelationId(fillRandom = (bytes) => crypto.getRandomValues(bytes)) {
  const bytes = new Uint8Array(24);
  fillRandom(bytes);
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export const isCorrelationId = (value) => typeof value === "string" && CORRELATION_RE.test(value);

/** Key order never makes two identical submissions look different. */
function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value)
      .filter((k) => k !== CORRELATION_KEY && value[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stableJson(value[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

/**
 * Tracks the open (not yet succeeded) submission per callable.
 * `newId` and `now` are injectable for tests.
 */
export function createCorrelationTracker({ newId = newCorrelationId, now = () => Date.now(), windowMs = REUSE_WINDOW_MS } = {}) {
  const open = new Map(); // callable name -> { key, id, at }
  return {
    /** The id for this submission: reused for a retry, new otherwise. */
    idFor(name, payload) {
      const key = stableJson(payload);
      const t = now();
      const current = open.get(name);
      if (current && current.key === key && t - current.at <= windowMs) return current.id;
      const id = newId();
      open.set(name, { key, id, at: t });
      return id;
    },
    /** The submission went through: the next action gets a new id. */
    succeeded(name, id) {
      if (open.get(name)?.id === id) open.delete(name);
    },
  };
}

/** The tracker shared by the web's callable wrappers. */
export const auditCorrelation = createCorrelationTracker();

/**
 * Send `payload` with its correlation id through `send(payloadWithId)`.
 * On failure the submission stays open, so the user's retry reuses the id.
 */
export async function sendCorrelated(name, payload, send, tracker = auditCorrelation) {
  const id = tracker.idFor(name, payload);
  const result = await send({ ...payload, [CORRELATION_KEY]: id });
  tracker.succeeded(name, id);
  return result;
}

/**
 * Wrap a Firebase callable (`httpsCallable(fns, name)`) so every call goes
 * through sendCorrelated. Use for state-changing callables only; the server
 * does not log read-only ones (auditLog READ_ONLY_CALLABLES).
 */
export const correlated = (name, callableFn, tracker = auditCorrelation) =>
  (payload) => sendCorrelated(name, payload, callableFn, tracker);
