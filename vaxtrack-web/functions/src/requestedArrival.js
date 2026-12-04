"use strict";

/**
 * The Med Rep's requested ARRIVAL at the destination — when the delivery is
 * needed there, never when the Rider leaves the hub.
 *
 * Stored on the order as `requestedArrival`, written only by
 * createOrderWithReservation (firestore.rules lists it in
 * serverOnlyOrderFields), and snapshotted onto the confirmation receipt:
 *
 *   { version: 1, mode: "any_time" }                       within the requested day
 *   { version: 1, mode: "window", start: "HH:MM", end: "HH:MM" }
 *   { version: 1, mode: "before", time: "HH:MM" }
 *   { version: 1, mode: "exact",  time: "HH:MM" }
 *
 * Every time is a 24-hour Asia/Manila wall-clock time on the order's own
 * `requestedDeliveryDate`, at whole-minute precision. 00:00 is midnight at the
 * START of that day; 12:00 is noon. There is no date in the spec, so a browser
 * timezone can never shift it, and nothing here moves a request to another day.
 *
 * Boundaries, at minute precision (arrival A, in minutes since midnight):
 *   window  start <= A <= end, both inclusive. start must be strictly before
 *           end: an end at or before the start is refused, never read as an
 *           overnight window, and an equal pair is refused with a pointer to
 *           "exact" rather than silently converted.
 *   before  A < time, strictly. Arrival AT the cutoff does not satisfy it; the
 *           latest satisfying minute is time − 1. No buffer is added.
 *   exact   A == time.
 *   any_time  any minute of the requested day — NOT midnight, noon or now,
 *           and not a claim that the destination is open all day.
 *
 * Absent, null and { mode: "any_time" } all mean any_time. Legacy orders have
 * no field and read as any_time. `scheduledDeliveryTime` (an Admin reschedule's
 * 'HH:MM', with no documented arrival meaning) is a separate field and is
 * never mapped onto this one.
 *
 * src/services/requestedArrival.js applies the same rules in the browser;
 * tests/requestedArrival.test.js checks the two agree.
 */

const { PolicyError, isoDateOnly } = require("./policy");

const REQUESTED_ARRIVAL_VERSION = 1;
const ARRIVAL_MODES = Object.freeze(["any_time", "window", "before", "exact"]);
const TIME_PATTERN = /^([01][0-9]|2[0-3]):[0-5][0-9]$/;
const MINUTES_PER_DAY = 24 * 60;
const MANILA_OFFSET_MINUTES = 8 * 60;
// The least time between placing an order and the latest arrival it accepts:
// the Dispatcher must assign a rider, the order must be packed and dispatched
// (Cargo Loading), and the rider must ride from the hub. Requests closer than
// this are refused, never quietly moved. any_time carries no time and is not
// checked. The Admin sets it in operationsSettings/ordering
// (functions/src/orderingSettings.js); this is the value used until then.
// src/services/requestedArrival.js uses the same rule.
const DEFAULT_MIN_LEAD_MINUTES = 120;

/** "2 hours", "1 hour 30 minutes", "45 minutes" — the same words the browser uses. */
function formatLeadDuration(minutes) {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  const hours = h === 0 ? "" : h === 1 ? "1 hour" : `${h} hours`;
  const mins = m === 0 ? "" : m === 1 ? "1 minute" : `${m} minutes`;
  return [hours, mins].filter(Boolean).join(" ") || "0 minutes";
}

/** The keys each mode carries, besides `version` and `mode`. */
const MODE_FIELDS = Object.freeze({
  any_time: [],
  window: ["start", "end"],
  before: ["time"],
  exact: ["time"],
});

const ANY_TIME = Object.freeze({ version: REQUESTED_ARRIVAL_VERSION, mode: "any_time" });

function refuse(message, code = "invalid-requested-arrival") {
  throw new PolicyError(code, message);
}

/** 'HH:MM' → minutes since midnight, or null. */
function minutesOf(hhmm) {
  if (typeof hhmm !== "string" || !TIME_PATTERN.test(hhmm)) return null;
  const [h, m] = hhmm.split(":").map(Number);
  return h * 60 + m;
}

function readTime(value, missingMessage) {
  if (value === undefined || value === null || (typeof value === "string" && value.trim() === "")) {
    refuse(missingMessage);
  }
  const text = typeof value === "string" ? value.trim() : "";
  if (!TIME_PATTERN.test(text)) {
    refuse("Enter times as HH:MM, from 00:00 to 23:59.");
  }
  return text;
}

/** Minutes since midnight in Manila for `now`, and the Manila date it falls on. */
function manilaClock(now) {
  const shifted = new Date(now.getTime() + MANILA_OFFSET_MINUTES * 60 * 1000);
  return {
    date: shifted.toISOString().slice(0, 10),
    minute: shifted.getUTCHours() * 60 + shifted.getUTCMinutes(),
  };
}

/**
 * The [earliest, latest] arrival minutes a spec allows on its day, or null for
 * a spec with no satisfying minute. any_time spans the whole day.
 */
function arrivalBounds(spec) {
  switch (spec?.mode) {
    case "window":
      return [minutesOf(spec.start), minutesOf(spec.end)];
    case "before": {
      const t = minutesOf(spec.time);
      return t > 0 ? [0, t - 1] : null;
    }
    case "exact": {
      const t = minutesOf(spec.time);
      return [t, t];
    }
    default:
      return [0, MINUTES_PER_DAY - 1];
  }
}

/**
 * Minutes from `now` to the latest arrival minute `spec` accepts on
 * `requestedDeliveryDate` (negative once it has gone by), or null when the
 * date is not today or tomorrow in Manila: earlier dates are refused by the
 * date check, later ones are always far enough away.
 */
function arrivalLeadMinutes(spec, requestedDeliveryDate, now) {
  const clock = manilaClock(now);
  const dayDiff = typeof requestedDeliveryDate === "string"
    ? Math.round((Date.parse(`${requestedDeliveryDate}T00:00:00Z`) - Date.parse(`${clock.date}T00:00:00Z`)) / 86400000)
    : NaN;
  if (dayDiff !== 0 && dayDiff !== 1) return null;
  const bounds = arrivalBounds(spec);
  if (!bounds) return -1;
  return dayDiff * MINUTES_PER_DAY + bounds[1] - clock.minute;
}

/**
 * The earliest arrival a timed request may name, minLeadMinutes after
 * `now`, worded like the browser's formatArrivalTime: "11:00 AM",
 * "12:00 noon", "12:30 AM tomorrow".
 */
function earliestArrivalLabel(now, minLeadMinutes = DEFAULT_MIN_LEAD_MINUTES) {
  const total = manilaClock(now).minute + minLeadMinutes;
  const m = total % MINUTES_PER_DAY;
  const h = Math.floor(m / 60);
  const time = m === 0 ? "12:00 midnight"
    : m === 12 * 60 ? "12:00 noon"
      : `${h % 12 === 0 ? 12 : h % 12}:${String(m % 60).padStart(2, "0")} ${h < 12 ? "AM" : "PM"}`;
  return total >= MINUTES_PER_DAY ? `${time} tomorrow` : time;
}

/**
 * The canonical spec for a create payload's `requestedArrival`, or a
 * PolicyError. `requestedDeliveryDate` is the already-validated order date and
 * `now` the server's clock: a time that has already passed today is refused.
 */
function normalizeRequestedArrival(value, { requestedDeliveryDate, now, validateFuture = true, minLeadMinutes = DEFAULT_MIN_LEAD_MINUTES }) {
  if (value === undefined || value === null) value = ANY_TIME;
  if (typeof value !== "object" || Array.isArray(value)) {
    refuse("The requested delivery time was malformed.");
  }
  const mode = value.mode;
  if (typeof mode !== "string" || !ARRIVAL_MODES.includes(mode)) {
    refuse("Choose how the delivery time is requested: any time that day, a window, before a time, or an exact time.");
  }
  const allowed = new Set(["version", "mode", ...MODE_FIELDS[mode]]);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) {
      refuse(`A "${mode}" delivery time cannot carry "${key}".`);
    }
  }
  if (value.version !== undefined && value.version !== REQUESTED_ARRIVAL_VERSION) {
    refuse("The requested delivery time uses an unsupported format. Reload the app and try again.");
  }

  let spec;
  if (mode === "any_time") {
    spec = { ...ANY_TIME };
  } else if (mode === "window") {
    const start = readTime(value.start, "Enter both the start and the end of the delivery window.");
    const end = readTime(value.end, "Enter both the start and the end of the delivery window.");
    if (start === end) {
      refuse("The window starts and ends at the same time. Choose \"At an exact time\" instead.");
    }
    if (minutesOf(end) < minutesOf(start)) {
      refuse("The window must end after it starts, on the requested day. Overnight windows are not supported.");
    }
    spec = { version: REQUESTED_ARRIVAL_VERSION, mode, start, end };
  } else {
    const time = readTime(value.time, mode === "before" ? "Enter the time the delivery must arrive before." : "Enter the exact delivery time.");
    if (mode === "before" && time === "00:00") {
      refuse("\"Before 12:00 midnight\" leaves no time on the requested day. Choose a later cutoff.");
    }
    spec = { version: REQUESTED_ARRIVAL_VERSION, mode, time };
  }

  // There are no operating hours (the 7 AM–4 PM rule was removed on
  // 2026-11-13): any time of day may be requested.
  // A request for today whose latest acceptable minute has already gone by
  // could never be met; it is refused rather than quietly moved. One whose
  // latest minute is less than minLeadMinutes away (including just after
  // midnight tomorrow) leaves no time to dispatch, and is refused too. A lead
  // of 0 turns that second check off.
  if (validateFuture && spec.mode !== "any_time") {
    const lead = arrivalLeadMinutes(spec, requestedDeliveryDate, now);
    if (lead !== null && lead < 0) {
      refuse("That requested time has already passed today. Choose a later time or another day.", "requested-arrival-passed");
    }
    if (lead !== null && minLeadMinutes > 0 && lead < minLeadMinutes) {
      refuse(`Choose a delivery time at least ${formatLeadDuration(minLeadMinutes)} from now, so the order can be packed and dispatched. The earliest you can request is ${earliestArrivalLabel(now, minLeadMinutes)}.`, "requested-arrival-too-soon");
    }
  }
  return spec;
}

/**
 * The spec an order carries, read leniently: a missing field (every legacy
 * order) or one that is not a recognisable spec reads as any_time.
 */
function requestedArrivalOf(order) {
  const spec = order?.requestedArrival;
  if (!spec || typeof spec !== "object") return { ...ANY_TIME };
  if (spec.mode === "window" && minutesOf(spec.start) !== null && minutesOf(spec.end) !== null) {
    return { version: REQUESTED_ARRIVAL_VERSION, mode: "window", start: spec.start, end: spec.end };
  }
  if ((spec.mode === "before" || spec.mode === "exact") && minutesOf(spec.time) !== null) {
    return { version: REQUESTED_ARRIVAL_VERSION, mode: spec.mode, time: spec.time };
  }
  return { ...ANY_TIME };
}

/** Orders still expected to arrive: a rider has them, and they are not finished. */
const REQUESTED_ARRIVAL_WATCHED = Object.freeze(["assigned", "loading", "in_transit", "delayed"]);

const millisOf = (value) => {
  if (value == null) return null;
  if (typeof value.toMillis === "function") return value.toMillis();
  if (value instanceof Date) return value.getTime();
  return null;
};

/**
 * The first instant PAST what was requested, in epoch millis: one minute after
 * the latest arrival minute on the order's requested date (Manila), so an
 * arrival at a window's last minute still counts. any_time runs to the end of
 * the day. Null for an order with no valid requested date.
 */
function requestedArrivalDeadlineMs(order) {
  const date = isoDateOnly(order?.requestedDeliveryDate);
  const bounds = arrivalBounds(requestedArrivalOf(order));
  if (date === null || !bounds) return null;
  return Date.parse(`${date}T00:00:00+08:00`) + (bounds[1] + 1) * 60 * 1000;
}

/**
 * What the sweep does with one order at server time `nowMs`, or null for
 * nothing:
 *   { action: "mark", deadlineMs, firstMiss }  past the request (firstMiss false
 *                                              when only the deadline moved);
 *   { action: "clear" }                        marked, but a reschedule moved the
 *                                              request back into the future.
 * An order that left the watched lifecycles keeps its marker as a record.
 */
function requestedArrivalDecision(order, nowMs) {
  const status = typeof order?.status === "string" ? order.status.trim().toLowerCase() : "";
  if (!REQUESTED_ARRIVAL_WATCHED.includes(status)) return null;
  const deadlineMs = requestedArrivalDeadlineMs(order);
  const marked = order.requestedArrivalMissedAt != null;
  if (deadlineMs === null || nowMs < deadlineMs) return marked ? { action: "clear" } : null;
  if (marked && millisOf(order.requestedArrivalDeadlineAt) === deadlineMs) return null;
  return { action: "mark", deadlineMs, firstMiss: !marked };
}

module.exports = {
  DEFAULT_MIN_LEAD_MINUTES,
  formatLeadDuration,
  arrivalLeadMinutes,
  earliestArrivalLabel,
  REQUESTED_ARRIVAL_WATCHED,
  requestedArrivalDeadlineMs,
  requestedArrivalDecision,
  REQUESTED_ARRIVAL_VERSION,
  ARRIVAL_MODES,
  normalizeRequestedArrival,
  requestedArrivalOf,
  arrivalBounds,
  minutesOf,
  manilaClock,
};
