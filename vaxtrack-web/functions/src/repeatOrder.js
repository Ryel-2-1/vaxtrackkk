"use strict";

/**
 * "Probability this order repeats next month" (2026-12-06) — a SEPARATE
 * question from the forecast quantity (forecastEngine.js). Pure.
 *
 * THE EVENT (proposed; every part is a parameter until the client confirms):
 *   unit         "customer"      the customer orders anything next month, or
 *                "customer-sku"  the customer orders THIS SKU again next month
 *   customer     the order's doctorId (orders are doctor-first); the clinic
 *                (clinicDocId) when there is no doctor
 *   counts       orders not cancelled (any status that reached the books)
 *   month        Manila calendar month of createdAt (when it was ordered)
 *   window       next calendar month (M → M+1)
 *   whose orders every Med Rep's (the customer repeats, whoever books it);
 *                filter the input to scope it differently
 *
 * MODELS. A model is { name, fit(observations) → predict(key) → p }.
 *   baselineModel   the key's own repeat rate, shrunk toward the population
 *                   rate: (repeats + k·base) / (chances + k), k = PRIOR_WEIGHT
 *   baseRateModel   the population rate for everyone (the floor any model must beat)
 *   lastMonthModel  1 if the key ordered last month, else 0 (naive)
 * Proposed models must beat the baseline on HELD-OUT months (evaluateModels)
 * before anyone relies on them.
 *
 * INSUFFICIENT DATA. predictRepeat returns { status: "insufficient-data" }
 * instead of a number when the key has fewer than MIN_CHANCES months that
 * could have repeated, or the history spans fewer than MIN_MONTHS months. The
 * imported salesHistory has no customer, so it cannot feed this at all.
 */

const MIN_MONTHS = 6;
const MIN_CHANCES = 3;
const PRIOR_WEIGHT = 2;
const COUNTED_EXCLUDE = new Set(["cancelled"]);
const MANILA_OFFSET_MS = 8 * 60 * 60 * 1000;

function monthOf(value) {
  let ms = null;
  if (value && typeof value.toMillis === "function") ms = value.toMillis();
  else if (value instanceof Date) ms = value.getTime();
  else if (Number.isFinite(value)) ms = value;
  if (!Number.isFinite(ms)) return null;
  return new Date(ms + MANILA_OFFSET_MS).toISOString().slice(0, 7);
}

function nextMonth(ym) {
  const [y, m] = ym.split("-").map(Number);
  return m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, "0")}`;
}

function monthsBetween(a, b) {
  const [ya, ma] = a.split("-").map(Number);
  const [yb, mb] = b.split("-").map(Number);
  return (yb - ya) * 12 + (mb - ma);
}

const nonEmpty = (v) => (typeof v === "string" && v.trim() ? v.trim() : null);

/**
 * Orders → Map(key → Set(months ordered)). [skuOfLine] maps an order line to
 * its SKU (reports.skuFor / resolveLineProduct); needed for "customer-sku".
 */
function activityByKey(orders, { unit = "customer", skuOfLine = (l) => nonEmpty(l?.sku) } = {}) {
  const activity = new Map();
  let firstMonth = null;
  let lastMonth = null;
  for (const { data } of Array.isArray(orders) ? orders : []) {
    if (!data || COUNTED_EXCLUDE.has(String(data.status ?? "").trim().toLowerCase())) continue;
    const customer = nonEmpty(data.doctorId) ?? nonEmpty(data.clinicDocId);
    const month = monthOf(data.createdAt);
    if (!customer || !month) continue;
    firstMonth = !firstMonth || month < firstMonth ? month : firstMonth;
    lastMonth = !lastMonth || month > lastMonth ? month : lastMonth;
    const keys = unit === "customer-sku"
      ? [...new Set((Array.isArray(data.items) ? data.items : []).map(skuOfLine).filter(Boolean))].map((sku) => `${customer}|${sku}`)
      : [customer];
    for (const key of keys) {
      const months = activity.get(key) ?? new Set();
      months.add(month);
      activity.set(key, months);
    }
  }
  return { activity, firstMonth, lastMonth };
}

/**
 * Observations up to (not including) [beforeMonth]: for every key and every
 * month M it ordered, where M+1 < beforeMonth, did it order in M+1?
 * → [{ key, month, repeated }]
 */
function observations(activity, beforeMonth) {
  const out = [];
  for (const [key, months] of activity) {
    for (const month of months) {
      const next = nextMonth(month);
      if (next >= beforeMonth) continue;
      out.push({ key, month, repeated: months.has(next) });
    }
  }
  return out;
}

function tally(obs) {
  const byKey = new Map();
  let repeats = 0;
  for (const o of obs) {
    const t = byKey.get(o.key) ?? { chances: 0, repeats: 0 };
    t.chances += 1;
    if (o.repeated) {
      t.repeats += 1;
      repeats += 1;
    }
    byKey.set(o.key, t);
  }
  return { byKey, base: obs.length ? repeats / obs.length : null, total: obs.length };
}

const baselineModel = {
  name: "baseline-shrunk-rate",
  fit(obs) {
    const { byKey, base } = tally(obs);
    return (key) => {
      if (base === null) return null;
      const t = byKey.get(key) ?? { chances: 0, repeats: 0 };
      return (t.repeats + PRIOR_WEIGHT * base) / (t.chances + PRIOR_WEIGHT);
    };
  },
};

const baseRateModel = {
  name: "population-base-rate",
  fit(obs) {
    const { base } = tally(obs);
    return () => base;
  },
};

/** Needs the activity map to know "last month"; fit receives it via obs.activity. */
function lastMonthModelFor(activity) {
  return {
    name: "ordered-last-month",
    fit() {
      return (key, month) => (activity.get(key)?.has(month) ? 1 : 0);
    },
  };
}

/**
 * The repeat probability for [key] in the month after [month], or
 * { status: "insufficient-data", reason } when history cannot support it.
 */
function predictRepeat({ orders, key, month, unit = "customer", skuOfLine, model = baselineModel }) {
  const { activity, firstMonth } = activityByKey(orders, { unit, skuOfLine });
  if (!firstMonth || monthsBetween(firstMonth, month) + 1 < MIN_MONTHS) {
    return { status: "insufficient-data", reason: `needs at least ${MIN_MONTHS} months of order history` };
  }
  const obs = observations(activity, nextMonth(month));
  const mine = obs.filter((o) => o.key === key).length;
  if (mine < MIN_CHANCES) {
    return { status: "insufficient-data", reason: `this ${unit === "customer" ? "customer" : "customer and SKU"} has ordered in fewer than ${MIN_CHANCES} months that could have repeated` };
  }
  const p = model.fit(obs)(key, month);
  if (p === null) return { status: "insufficient-data", reason: "no repeat history at all" };
  return { status: "ok", probability: Math.round(p * 1000) / 1000, chances: mine, model: model.name, event: { unit, from: month, to: nextMonth(month) } };
}

/**
 * Rolling hold-out: for each of the last [holdoutMonths] target months T (that
 * have a following month in the data), fit on everything before T, predict
 * for every key that ordered in T, score against whether it ordered in T+1.
 * Brier score (lower is better) and log loss per model; also counts.
 */
function evaluateModels({ orders, unit = "customer", skuOfLine, holdoutMonths = 3, models }) {
  const { activity, firstMonth, lastMonth } = activityByKey(orders, { unit, skuOfLine });
  if (!firstMonth || monthsBetween(firstMonth, lastMonth) + 1 < MIN_MONTHS + 1) {
    return { status: "insufficient-data", reason: `needs at least ${MIN_MONTHS + 1} months of order history to hold any out` };
  }
  const candidates = models ?? [baselineModel, baseRateModel, lastMonthModelFor(activity)];
  // Target months: the last ones whose NEXT month is still inside the data.
  const targets = [];
  for (let m = lastMonth; targets.length < holdoutMonths; ) {
    const prev = (() => {
      const [y, mo] = m.split("-").map(Number);
      return mo === 1 ? `${y - 1}-12` : `${y}-${String(mo - 1).padStart(2, "0")}`;
    })();
    if (monthsBetween(firstMonth, prev) + 1 < MIN_MONTHS) break;
    targets.unshift(prev);
    m = prev;
  }
  const scores = candidates.map((model) => ({ model: model.name, n: 0, brier: 0, logLoss: 0 }));
  for (const target of targets) {
    const train = observations(activity, target);
    const truth = [];
    for (const [key, months] of activity) {
      if (months.has(target)) truth.push({ key, repeated: months.has(nextMonth(target)) });
    }
    candidates.forEach((model, i) => {
      const predict = model.fit(train);
      for (const t of truth) {
        const raw = predict(t.key, target);
        if (raw === null || raw === undefined) continue;
        const p = Math.min(1 - 1e-6, Math.max(1e-6, raw));
        const y = t.repeated ? 1 : 0;
        scores[i].n += 1;
        scores[i].brier += (p - y) ** 2;
        scores[i].logLoss += -(y * Math.log(p) + (1 - y) * Math.log(1 - p));
      }
    });
  }
  const results = scores.map((s) => ({
    model: s.model,
    predictions: s.n,
    brier: s.n ? Math.round((s.brier / s.n) * 10000) / 10000 : null,
    logLoss: s.n ? Math.round((s.logLoss / s.n) * 10000) / 10000 : null,
  }));
  const ranked = [...results].filter((r) => r.brier !== null).sort((a, b) => a.brier - b.brier);
  return { status: "ok", unit, heldOutMonths: targets, results, best: ranked[0]?.model ?? null };
}

module.exports = {
  MIN_MONTHS,
  MIN_CHANCES,
  PRIOR_WEIGHT,
  monthOf,
  nextMonth,
  activityByKey,
  observations,
  baselineModel,
  baseRateModel,
  lastMonthModelFor,
  predictRepeat,
  evaluateModels,
};
