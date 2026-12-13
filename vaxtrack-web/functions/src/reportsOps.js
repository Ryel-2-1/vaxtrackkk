"use strict";

/**
 * getSalesReport (read-only callable, 2026-12-06): the reports in reports.js
 * over live data, scoped on the SERVER by the caller's role — a Med Rep's
 * request can never widen to other Med Reps' orders.
 *
 * Reads: orders whose measure date (deliveredAt or createdAt) falls in the
 * period — one single-field range query, so no composite index; the Med Rep
 * filter is applied in memory — plus the vaccine catalog and, for the
 * shortlist, the inventory batches. At a few thousand orders per period this
 * should move to a server-maintained daily summary (see
 * docs/backend-pass-2026-12/reports-and-forecasting.md).
 */

const { loadUser } = require("./operations");
const R = require("./reports");

const MANILA_OFFSET_MS = 8 * 60 * 60 * 1000;
/** Manila midnight of an ISO date, as a Date. */
const manilaStart = (iso) => new Date(Date.parse(`${iso}T00:00:00Z`) - MANILA_OFFSET_MS);
const manilaEndExclusive = (iso) => new Date(manilaStart(iso).getTime() + 24 * 60 * 60 * 1000);

async function getSalesReport({ db, uid, payload, now = new Date() }) {
  const scope = R.scopeFor(await loadUser(db, uid), uid);
  const { measure, from, to } = R.parseReportRequest(payload ?? {}, now);
  const field = R.MEASURES[measure].dateField;

  const [orderSnap, vaccineSnap, batchSnap] = await Promise.all([
    db.collection("orders").where(field, ">=", manilaStart(from)).where(field, "<", manilaEndExclusive(to)).get(),
    db.collection("vaccines").get(),
    db.collection("inventory").get(),
  ]);
  const docs = (snap) => snap.docs.map((d) => ({ id: d.id, data: d.data() }));
  const orders = docs(orderSnap);
  const vaccines = docs(vaccineSnap);
  const batches = docs(batchSnap);
  const args = { orders, vaccines, batches, scope, measure, from, to };

  const sellers = R.bestSellersBySku(args);
  return {
    measure,
    measureLabel: R.MEASURES[measure].label,
    from,
    to,
    scope: scope.kind,
    bestSellers: sellers.rows,
    unresolvedLines: sellers.unresolvedLines,
    topOrders: R.topOrders(args).rows,
    // Stock position is shown only to roles that manage stock.
    ...(scope.kind === "all" ? { shortlist: R.stockPlanningShortlist({ ...args, now }) } : {}),
  };
}

module.exports = { getSalesReport, manilaStart, manilaEndExclusive };
