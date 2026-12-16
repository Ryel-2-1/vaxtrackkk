"use strict";

/**
 * VaxTrack trusted server boundary.
 *
 * Eight explicit callables — create+reserve, cancel+release, deliver+consume,
 * destination request/review, retired legacy correction, and two invoice operations. Each names one business
 * action. Deliberately NOT a generic "update status", "adjust inventory" or
 * "write invoice" entry point: a generic mutation function would put the
 * lifecycle and the pricing straight back in the caller's hands, which is
 * exactly what this boundary exists to remove.
 *
 * RUNTIME / REGION
 *   nodejs22  — GA in firebase-tools 15.17.0 (deprecates 2027-04-30).
 *   asia-southeast1 — present in firebase-functions 6.6.0's gen-2
 *   `SupportedRegion` union, and the same region as staging Firestore, so a
 *   transaction does not cross a region boundary on every call.
 *   Gen 2 (firebase-functions/v2).
 *   minInstances 0 — nothing idle is reserved, so staging costs nothing at rest.
 *   maxInstances 10 — a deliberately low ceiling. These are low-volume
 *   operator actions; the cap bounds accidental cost far below anything the
 *   real workload needs.
 *
 * ⚠️ APP CHECK IS NOT ENFORCED BY DEFAULT. Enforcement is a per-project switch,
 * ENFORCE_APP_CHECK, read at deploy time from functions/.env.<projectId>
 * (e.g. functions/.env.vaxtrack-staging: ENFORCE_APP_CHECK=true). Until it is
 * set, these callables authenticate the USER but do not attest the CLIENT: a
 * valid signed-in token from any client reaches them. Firebase Authentication
 * is not App Check and is not claimed to be.
 *
 * Turn it on for a project only once EVERY client of that project sends App
 * Check tokens: the web app (reCAPTCHA Enterprise, src/firebase.js) AND the
 * rider app, which calls markOrderDeliveredWithInventoryConsumption. Enforcing
 * before the rider app is attested would refuse every delivery completion.
 * Enabling it in production remains a required RELEASE-SECURITY GATE.
 *
 * PRICING IS SERVER-AUTHORITATIVE. Each inventory batch owns a VAT-exclusive
 * clinic selling price in PHP centavos (`sellingPriceCentavos`, integer > 0),
 * written only by an admin. `createOrderWithReservation` reads that price from
 * the batch INSIDE the reservation transaction and writes an immutable snapshot
 * onto the order. The caller supplies no price at all — only the price it
 * EXPECTED, which is compared and, on any difference in either direction,
 * refuses the checkout with `price-changed` for human review. A batch with no
 * valid price cannot be ordered; the catalog shows it disabled and says why.
 *
 * Orders placed before this checkpoint carry no `pricingVersion` and keep the
 * manual invoice-time pricing they have always had. Nothing back-fills a price
 * onto them: an invented figure would misstate what a clinic was charged.
 */

const { setGlobalOptions } = require("firebase-functions/v2");
const { onCall, HttpsError } = require("firebase-functions/v2/https");
const { onDocumentWritten } = require("firebase-functions/v2/firestore");
const { onSchedule } = require("firebase-functions/v2/scheduler");
const logger = require("firebase-functions/logger");
const admin = require("firebase-admin");

const { PolicyError } = require("./src/policy");
const operations = require("./src/operations");
const zeroRateRequests = require("./src/zeroRateRequests");
const destinationOperations = require("./src/destinationOperations");
const scheduleOperations = require("./src/scheduleOperations");
const orderMedRepNames = require("./src/orderMedRepNames");
const medRepDestinations = require("./src/medRepDestinations");
const cancelledShipmentAudit = require("./src/cancelledShipmentAudit");
const invoiceOperations = require("./src/invoiceOperations");
const statusEvents = require("./src/statusEvents");
const inventoryWorkflow = require("./src/inventoryWorkflow");
const inventoryRemoval = require("./src/inventoryRemoval");
const batchMetadata = require("./src/batchMetadata");
const inventoryVisibilityOps = require("./src/inventoryVisibilityOps");
const allocation = require("./src/allocation");
const failureReturn = require("./src/failureReturn");
const orderHistoryOutbox = require("./src/orderHistoryOutbox");
const riderTrackingOps = require("./src/riderTrackingOps");
const deliveryTimingOps = require("./src/deliveryTimingOps");
const riderDispatchOps = require("./src/riderDispatchOps");
const riderLocationStaleOps = require("./src/riderLocationStaleOps");
const arrivalProximityOps = require("./src/arrivalProximityOps");
const offlineCompletionOps = require("./src/offlineCompletionOps");
const staffAccounts = require("./src/staffAccounts");
const auditLog = require("./src/auditLog");
const reportsOps = require("./src/reportsOps");
const suggestedOrders = require("./src/suggestedOrders");
const stockAlertsOps = require("./src/stockAlertsOps");
const riderPushOps = require("./src/riderPushOps");
const requestedArrivalOps = require("./src/requestedArrivalOps");
const riderRecoveryOps = require("./src/riderRecoveryOps");
const { qaResetConfig } = require("./src/riderRecovery");

admin.initializeApp();
const db = admin.firestore();
// The modular import is the same FieldValue; the namespaced
// `admin.firestore.FieldValue` is undefined inside the Functions emulator's
// wrapped admin SDK, which made every server timestamp fail locally.
const { FieldValue } = require("firebase-admin/firestore");

setGlobalOptions({
  region: "asia-southeast1",
  minInstances: 0,
  maxInstances: 10,
  memory: "256MiB",
  timeoutSeconds: 60,
});

/**
 * Map a domain failure to a callable error.
 *
 * The stable `code` travels in `details` so the client can branch on it
 * without parsing prose, while `message` stays the sentence a user reads. An
 * unexpected error is logged with its type only and returned as `internal` —
 * never echoed back, so a stack trace or a document value cannot leak.
 */
function toHttpsError(error, context) {
  if (error instanceof PolicyError) {
    const map = {
      "unauthenticated": "unauthenticated",
      "profile-missing": "permission-denied",
      "wrong-role": "permission-denied",
      "not-approved": "permission-denied",
      "not-assigned-rider": "permission-denied",
      "order-not-found": "not-found",
      "destination-not-found": "not-found",
      "destination-legacy": "failed-precondition",
      "destination-unchanged": "failed-precondition",
      "destination-changed": "aborted",
      "destination-request-stale": "aborted",
      "destination-request-changed": "aborted",
      "destination-request-not-found": "not-found",
      "destination-request-pending": "failed-precondition",
      "order-owner-missing": "failed-precondition",
      "not-order-owner": "permission-denied",
      "workflow-updated": "failed-precondition",
      "invoice-destination-changed": "aborted",
      "clinic-not-found": "not-found",
      "inventory-not-found": "not-found",
      "reservation-not-found": "failed-precondition",
      "reservation-already-settled": "failed-precondition",
      "invalid-status-transition": "failed-precondition",
      "cancellation-not-eligible": "failed-precondition",
      // A Delayed delivery must be resumed (in transit) before proof/completion.
      "delivery-delayed": "failed-precondition",
      "proof-missing": "failed-precondition",
      "invoice-missing": "failed-precondition",
      "evidence-not-yours": "failed-precondition",
      // Clinic delivery geofence (deliveryGeofence.js): the Rider is not
      // provably at the destination right now. Retryable once that changes.
      "delivery-outside-geofence": "failed-precondition",
      "rider-location-stale": "failed-precondition",
      "rider-location-inaccurate": "failed-precondition",
      "rider-location-unavailable": "failed-precondition",
      "rider-location-mocked": "failed-precondition",
      "delivery-destination-invalid": "failed-precondition",
      // Offline delivery completion (offlineCompletion.js).
      "no-pending-review": "failed-precondition",
      "review-changed": "aborted",
      "note-required": "invalid-argument",
      "insufficient-stock": "failed-precondition",
      "batch-expired": "failed-precondition",
      "batch-expires-today": "failed-precondition",
      "batch-expires-before-delivery": "failed-precondition",
      "batch-unavailable": "failed-precondition",
      "inventory-migration-required": "failed-precondition",
      "inventory-invalid-quantity": "failed-precondition",
      "inventory-invalid-reserved": "failed-precondition",
      "inventory-invariant-broken": "failed-precondition",
      "batch-unpriced": "failed-precondition",
      // A batch whose price was recorded VAT-exclusive (before the VAT-inclusive
      // rule) stays unorderable until an Admin re-confirms it. Never reinterpreted.
      "batch-price-convention-legacy": "failed-precondition",
      "price-convention-required": "failed-precondition",
      "price-not-confirmed": "failed-precondition",
      "invalid-requested-date": "invalid-argument",
      "requested-date-required": "invalid-argument",
      // ---- invoice pricing ----
      "invoice-not-found": "not-found",
      "order-not-priced": "failed-precondition",
      "order-has-no-items": "failed-precondition",
      "order-snapshot-invalid": "failed-precondition",
      "invoice-already-issued": "failed-precondition",
      "invalid-invoice-status": "failed-precondition",
      "discount-exceeds-subtotal": "failed-precondition",
      // Negotiated pricing (negotiatedPricing.js): a changed price must be a
      // valid amount and explained.
      "invalid-agreed-price": "invalid-argument",
      "negotiation-reason-required": "invalid-argument",
      // Statutory (SC/PWD) line discounts.
      "invalid-statutory-discount": "invalid-argument",
      "statutory-discount-type-required": "invalid-argument",
      "statutory-discount-exceeds-line": "invalid-argument",
      "eligibility-not-confirmed": "invalid-argument",
      "discount-recorded-per-line": "failed-precondition",
      // Someone changed the stored base pricing out from under the draft.
      "invoice-base-mismatch": "aborted",
      "invoice-total-mismatch": "aborted",
      // `aborted` — like an idempotency conflict, the state moved underneath
      // the caller. It is retryable, but only after a human has looked.
      "price-changed": "aborted",
      "idempotency-conflict": "aborted",
      // Inventory allocation, failure returns and stock addition.
      "order-not-fully-reserved": "failed-precondition",
      "order-not-failed": "failed-precondition",
      "legacy-order-not-requeueable": "failed-precondition",
      "inventory-quantity-unconfirmed": "failed-precondition",
      "batch-id-exists": "already-exists",
      "vaccine-not-found": "not-found",
      "invalid-stock-batch": "invalid-argument",
      "unknown-field": "invalid-argument",
      "return-not-found": "not-found",
      "return-already-resolved": "failed-precondition",
      "invalid-disposition": "invalid-argument",
      "invalid-notes": "invalid-argument",
      // Admin inventory removal controls (inventoryRemoval.js).
      "vaccine-archived": "failed-precondition",
      "batch-voided": "failed-precondition",
      "batch-in-use": "failed-precondition",
      "batch-usage-unproven": "failed-precondition",
      "insufficient-free-stock": "failed-precondition",
      "insufficient-quarantined-stock": "failed-precondition",
      "removal-reason-not-applicable": "failed-precondition",
      "invalid-archive-request": "invalid-argument",
      "invalid-removal-action": "invalid-argument",
      "invalid-removal-quantity": "invalid-argument",
      "invalid-removal-reason": "invalid-argument",
      "reason-required": "invalid-argument",
      "reason-too-long": "invalid-argument",
      "invalid-request-id": "invalid-argument",
      // Correct Stock (inventoryRemoval.correctStockQuantity).
      "stock-changed": "aborted",
      "correction-unchanged": "failed-precondition",
      "correction-below-held": "failed-precondition",
      "correction-expired-decrease": "failed-precondition",
      "invalid-correction-quantity": "invalid-argument",
      "invalid-correction-request": "invalid-argument",
      "invalid-correction-reason": "invalid-argument",
      // An order-history record with this id already holds different content.
      // Nothing was written or changed (orderHistory.js).
      "history-integrity-conflict": "failed-precondition",
      // Rider trips (riderDispatchOps.js).
      "rider-not-found": "not-found",
      "not-a-rider": "failed-precondition",
      "rider-not-approved": "failed-precondition",
      "rider-on-trip": "failed-precondition",
      "rider-returning": "failed-precondition",
      "rider-state-unknown": "failed-precondition",
      "order-not-pending": "failed-precondition",
      "order-already-assigned": "failed-precondition",
      "order-not-dispatchable": "failed-precondition",
      "order-not-loaded": "failed-precondition",
      "scheduled-date-not-reached": "failed-precondition",
      "scheduled-date-missing": "failed-precondition",
      "scheduled-date-invalid": "failed-precondition",
      "trip-not-forming": "failed-precondition",
      "trip-not-settled": "failed-precondition",
      "trip-full": "failed-precondition",
      // The trip moved underneath the caller — refresh, then retry.
      "trip-changed": "aborted",
      // Admin Rider recovery (riderRecoveryOps.js).
      "recovery-stale": "aborted",
      "recovery-blocked": "failed-precondition",
      "recovery-too-large": "failed-precondition",
      "qa-reset-disabled": "permission-denied",
      // SC/PWD discounts are no longer offered for new orders (policy.js).
      "statutory-discount-unavailable": "failed-precondition",
      "zero-rate-review-pending": "failed-precondition",
      // A batch above 5,000 vials needs the Admin's confirmation (policy.js).
      "large-quantity-unconfirmed": "failed-precondition",
      // Stock alerts (stockAlertsOps.js).
      "too-many-products": "failed-precondition",
      // Staff accounts (staffAccounts.js).
      "invalid-staff": "invalid-argument",
      "email-in-use": "already-exists",
      "staff-not-found": "not-found",
      "staff-not-active": "failed-precondition",
      "already-signed-in": "failed-precondition",
      "self-change": "failed-precondition",
      "last-admin": "failed-precondition",
      "account-rejected": "failed-precondition",
      "status-change-not-allowed": "failed-precondition",
      "role-unchanged": "failed-precondition",
      // Med Rep rescheduling (scheduleOperations.js).
      "reschedule-after-departure": "failed-precondition",
      "reschedule-reason-required": "invalid-argument",
      // Reserved stock still on its way (expiryGuard.arrivesBy).
      "reserved-batch-arrives-later": "failed-precondition",
      // A reserved batch no longer covers the delivery day (expiryGuard.js):
      // dispatch / delivery (expired) and reschedule (expires first). These
      // used to fall through to invalid-argument (2026-12-06).
      "reserved-batch-expired": "failed-precondition",
      "reserved-batch-expires-first": "failed-precondition",
      // First approval of an applicant whose email is not verified (staffAccounts.js).
      "email-not-verified": "failed-precondition",
      // Staff archive (staffAccounts.archiveStaffAccount, 2026-12-06).
      "account-archived": "failed-precondition",
      "archive-blocked-open-deliveries": "failed-precondition",
      // Sales reports (reports.js): a malformed period or measure.
      "invalid-report-request": "invalid-argument",
    };
    const httpsCode = map[error.code] ?? "invalid-argument";
    return new HttpsError(httpsCode, error.message, {
      code: error.code,
      ...(error.details ? { info: error.details } : {}),
    });
  }
  // Structured and redacted (auditLog.errorReport): no payload, no raw
  // message of an unknown error, a correlation id to find the audit entry.
  logger.error("Unhandled callable failure", auditLog.errorReport({
    error, context, correlationId: error?.correlationId ?? null,
  }));
  return new HttpsError("internal", "Something went wrong. Please try again.");
}

/** Shared entry: require authentication, then run the operation. */
// Per-project App Check enforcement (see the header). Read once, at deploy.
const ENFORCE_APP_CHECK = process.env.ENFORCE_APP_CHECK === "true";

function callable(name, run) {
  return onCall({ enforceAppCheck: ENFORCE_APP_CHECK }, async (request) => {
    const uid = request.auth?.uid;
    if (!uid) {
      throw new HttpsError("unauthenticated", "Please sign in and try again.");
    }
    try {
      // `now` is the server's clock, taken once per invocation so a retried
      // transaction cannot see the expiry cutoff move underneath it.
      // `email` is the caller's Firebase Auth email from the verified ID
      // token (null when the account has none) — never a client-sent value.
      const email = typeof request.auth?.token?.email === "string" ? request.auth.token.email : null;
      const now = new Date();
      // Every state-changing callable records its outcome (succeeded /
      // refused / failed) in auditLog under one correlation id
      // (src/auditLog.js runAudited). The payload reaches the operation
      // without the reserved _correlationId key.
      return await auditLog.runAudited({
        db, FieldValue, name, uid, data: request.data ?? {}, now, logger,
        run: ({ data, correlationId }) => run({ db, FieldValue, uid, email, data, now, correlationId }),
      });
    } catch (error) {
      throw toHttpsError(error, name);
    }
  });
}

exports.createOrderWithReservation = callable(
  "createOrderWithReservation",
  // `email` (from the verified token) is snapshotted onto the order's
  // confirmation receipt; it never decides anything.
  ({ db, FieldValue, uid, email, data, now }) =>
    operations.createOrderWithReservation({
      db, FieldValue, uid, email, payload: data, now,
    })
);

exports.requestZeroRateApproval = callable(
  "requestZeroRateApproval",
  ({ db, FieldValue, uid, data, now }) => zeroRateRequests.requestZeroRateApproval({ db, FieldValue, uid, payload: data, now })
);

exports.reviewZeroRateApproval = callable(
  "reviewZeroRateApproval",
  ({ db, FieldValue, uid, data }) => zeroRateRequests.reviewZeroRateApproval({ db, FieldValue, uid, payload: data })
);

exports.getOrderMedRepNames = callable(
  "getOrderMedRepNames",
  ({ db, uid, data }) => orderMedRepNames.getOrderMedRepNames({ db, uid, payload: data })
);

exports.listMedRepDoctorAddresses = callable(
  "listMedRepDoctorAddresses",
  ({ db, uid, data }) => medRepDestinations.listMedRepDoctorAddresses({ db, uid, payload: data })
);

exports.getCancelledShipmentAudit = callable(
  "getCancelledShipmentAudit",
  ({ db, uid, data }) => cancelledShipmentAudit.getCancelledShipmentAudit({ db, uid, payload: data })
);

exports.correctOrderDestination = callable(
  "correctOrderDestination",
  // Keep the deployed legacy endpoint fail-closed: older web bundles must
  // never bypass the Med Rep approval by calling its former immediate write.
  () => { throw new PolicyError("workflow-updated", "Reload the app. Destination changes now require Med Rep approval."); }
);

exports.requestOrderDestinationChange = callable(
  "requestOrderDestinationChange",
  ({ db, FieldValue, uid, data }) =>
    destinationOperations.requestOrderDestinationChange({ db, FieldValue, uid, payload: data })
);

exports.reviewOrderDestinationChange = callable(
  "reviewOrderDestinationChange",
  ({ db, FieldValue, uid, data }) =>
    destinationOperations.reviewOrderDestinationChange({ db, FieldValue, uid, payload: data })
);

// Admin-only: move an order's delivery date/time, before or after rider
// assignment or dispatch. Records who/when and a scheduleEvents entry; never
// touches price, VAT, discount, inventory, destination or status.
exports.rescheduleOrderDelivery = callable(
  "rescheduleOrderDelivery",
  ({ db, FieldValue, uid, data, now }) =>
    scheduleOperations.rescheduleOrderDelivery({ db, FieldValue, uid, payload: data, now })
);

exports.cancelOrderWithInventoryRelease = callable(
  "cancelOrderWithInventoryRelease",
  ({ db, FieldValue, uid, email, data, now }) => {
    if (Object.keys(data).some((key) => !["orderId", "reason"].includes(key))) {
      throw new PolicyError("unknown-field", "Only the order and cancellation reason may be submitted.");
    }
    return operations.cancelOrderWithInventoryRelease({
      db,
      FieldValue,
      uid,
      email,
      orderId: data.orderId,
      reason: data.reason,
      now,
    });
  }
);

// Rider preflight before evidence upload: inside the delivery geofence now?
// Reads only. The completion below repeats the decision authoritatively.
exports.validateDeliveryCompletionGeofence = callable(
  "validateDeliveryCompletionGeofence",
  ({ db, uid, data, now }) =>
    // `payload` is checked to carry the order id ONLY (no status, destination,
    // radius or location may be supplied by the client).
    operations.validateDeliveryCompletionGeofence({ db, uid, orderId: data.orderId, payload: data, now })
);

// Offline completion (src/offlineCompletion.js): the Rider recorded the handoff
// on the phone with GPS but no signal; sent once back online. Verified records
// complete through the same transaction as a live completion; the rest wait for
// a Dispatcher/Admin decision (resolveOfflineCompletionReview).
exports.submitOfflineDeliveryCompletion = callable(
  "submitOfflineDeliveryCompletion",
  ({ db, FieldValue, uid, email, data, now }) =>
    offlineCompletionOps.submitOfflineDeliveryCompletion({ db, FieldValue, uid, email, payload: data, now })
);

exports.resolveOfflineCompletionReview = callable(
  "resolveOfflineCompletionReview",
  ({ db, FieldValue, uid, email, data, now }) =>
    offlineCompletionOps.resolveOfflineCompletionReview({ db, FieldValue, uid, email, payload: data, now })
);

// Staff accounts (src/staffAccounts.js): only an approved Admin; the rules
// stop browsers creating profiles or changing staff role/status directly.
exports.createStaffAccount = callable(
  "createStaffAccount",
  ({ db, FieldValue, uid, email, data, now }) =>
    staffAccounts.createStaffAccount({ db, authAdmin: admin.auth(), FieldValue, uid, email, payload: data, now })
);

exports.createStaffSetupLink = callable(
  "createStaffSetupLink",
  ({ db, FieldValue, uid, email, data, now }) =>
    staffAccounts.createStaffSetupLink({ db, authAdmin: admin.auth(), FieldValue, uid, email, payload: data, now })
);

exports.getStaffEmailVerification = callable(
  "getStaffEmailVerification",
  ({ db, uid, data }) => staffAccounts.getStaffEmailVerification({ db, authAdmin: admin.auth(), uid, payload: data })
);

exports.setStaffStatus = callable(
  "setStaffStatus",
  ({ db, FieldValue, uid, email, data, now, correlationId }) =>
    staffAccounts.setStaffStatus({ db, FieldValue, authAdmin: admin.auth(), uid, email, payload: data, now, correlationId })
);

exports.setStaffRole = callable(
  "setStaffRole",
  ({ db, FieldValue, uid, email, data, now, correlationId }) =>
    staffAccounts.setStaffRole({ db, FieldValue, uid, email, payload: data, now, correlationId })
);

// Read-only sales reports (src/reports.js), scoped by the caller's role on the
// server: best sellers by SKU, Top 5 orders, advisory Top 20 shortlist.
exports.getSalesReport = callable(
  "getSalesReport",
  ({ db, uid, data, now }) => reportsOps.getSalesReport({ db, uid, payload: data, now })
);

// Read-only, Admin only: vials to order per vaccine, from the saved sales
// history and the stock, waiting orders and busy seasons as they are now.
exports.getSuggestedOrders = callable(
  "getSuggestedOrders",
  ({ db, uid, now }) => suggestedOrders.getSuggestedOrders({ db, uid, now })
);

// Soft delete: keeps users/{uid} for history, removes all access (2026-12-06).
exports.archiveStaffAccount = callable(
  "archiveStaffAccount",
  ({ db, FieldValue, uid, email, data, now, correlationId }) =>
    staffAccounts.archiveStaffAccount({ db, FieldValue, authAdmin: admin.auth(), uid, email, payload: data, now, correlationId })
);

exports.markOrderDeliveredWithInventoryConsumption = callable(
  "markOrderDeliveredWithInventoryConsumption",
  ({ db, FieldValue, uid, email, data, now }) =>
    operations.markOrderDeliveredWithInventoryConsumption({
      db,
      FieldValue,
      uid,
      email,
      orderId: data.orderId,
      payload: data,
      now,
    })
);

/**
 * Invoice pricing for SERVER-PRICED orders only.
 *
 * Two named operations, not a generic invoice mutation entry point. Neither
 * accepts a base price, quantity or total: those are read from the order inside
 * the transaction. The caller supplies presentation text and explicit
 * adjustments, and nothing else is even accepted as input.
 *
 * Orders with no `pricingVersion` do not reach these at all — they keep the
 * existing client-side manual invoice path unchanged.
 */
exports.saveInvoiceDraftForPricedOrder = callable(
  "saveInvoiceDraftForPricedOrder",
  ({ db, FieldValue, uid, data, now }) =>
    invoiceOperations.saveInvoiceDraftForPricedOrder({ db, FieldValue, uid, payload: data, now })
);

exports.issueInvoiceForPricedOrder = callable(
  "issueInvoiceForPricedOrder",
  ({ db, FieldValue, uid, data, now }) =>
    invoiceOperations.issueInvoiceForPricedOrder({ db, FieldValue, uid, payload: data, now })
);

/**
 * Order status history (see src/statusEvents.js).
 *
 * Fires on every write to an order and records an event only when the status
 * actually changed. Its own `firstDispatchedAt` stamp re-fires it with an
 * unchanged status, which records nothing — so it cannot loop.
 */
// ---------------------------------------------------------------- inventory
//
// Stock addition, delivery failure, return disposition and failed-order requeue
// (src/inventoryWorkflow.js). Allocation itself is src/allocation.js.

exports.addStockBatchWithAllocation = callable(
  "addStockBatchWithAllocation",
  ({ db, FieldValue, uid, data, now }) =>
    inventoryWorkflow.addStockBatchWithAllocation({ db, FieldValue, uid, payload: data, now })
);

exports.updateBatchMetadata = callable(
  "updateBatchMetadata",
  ({ db, FieldValue, uid, email, data, now }) =>
    batchMetadata.updateBatchMetadata({ db, FieldValue, uid, email, payload: data, now })
);

exports.reportDeliveryFailure = callable(
  "reportDeliveryFailure",
  ({ db, FieldValue, uid, email, data, now }) =>
    inventoryWorkflow.reportDeliveryFailure({ db, FieldValue, uid, email, payload: data, now })
);

exports.confirmReturnDisposition = callable(
  "confirmReturnDisposition",
  ({ db, FieldValue, uid, data, now }) =>
    inventoryWorkflow.confirmReturnDisposition({ db, FieldValue, uid, payload: data, now })
);

exports.requeueFailedOrder = callable(
  "requeueFailedOrder",
  ({ db, FieldValue, uid, email, data, now }) =>
    inventoryWorkflow.requeueFailedOrder({ db, FieldValue, uid, email, payload: data, now })
);

// ---------------------------------------------------------------- rider trips
//
// One server-owned state per Rider (riderDispatchStates/{uid}) and a
// server-generated trip id (riderTrips). Orders join a trip only before
// departure; Finalize Dispatch sends the whole trip; once every trip order is
// settled the Rider is returning_to_hub until a Dispatcher/Admin confirms the
// physical return. Assignment and departure are refused to every client by
// firestore.rules — these callables are the only path.
exports.assignRiderToOrder = callable(
  "assignRiderToOrder",
  ({ db, FieldValue, uid, email, data, now }) =>
    riderDispatchOps.assignRiderToOrder({ db, FieldValue, uid, email, payload: data, now })
);

exports.finalizeRiderDispatch = callable(
  "finalizeRiderDispatch",
  ({ db, FieldValue, uid, email, data, now }) =>
    riderDispatchOps.finalizeRiderDispatch({ db, FieldValue, uid, email, payload: data, now })
);

exports.confirmRiderReturnToHub = callable(
  "confirmRiderReturnToHub",
  ({ db, FieldValue, uid, data }) => riderDispatchOps.confirmRiderReturnToHub({ db, FieldValue, uid, payload: data })
);

// Repair for a trip state a missed or failed trigger event left stale: a
// Dispatcher/Admin re-derives the named Riders' state from their orders (the
// same transaction the trigger runs). Never frees a Rider after a departure.
exports.recheckRiderTripStates = callable(
  "recheckRiderTripStates",
  ({ db, FieldValue, uid, data }) => riderDispatchOps.recheckRiderTripStates({ db, FieldValue, uid, payload: data })
);

// Admin Rider recovery (src/riderRecoveryOps.js): a read-only preview, then
// confirm_return or qa_reset against that preview's version.
//
// QA trip reset is STAGING/DEMO ONLY and fails closed: it needs BOTH an allowed
// project id (never production) AND QA_RIDER_RESET_ENABLED=true in
// functions/.env.<projectId>, read at deploy. A browser setting decides nothing.
const RIDER_QA_RESET = qaResetConfig({
  projectId: process.env.GCLOUD_PROJECT || (() => {
    try {
      return JSON.parse(process.env.FIREBASE_CONFIG || "{}").projectId;
    } catch {
      return null;
    }
  })(),
  flag: process.env.QA_RIDER_RESET_ENABLED,
});

exports.previewRiderRecovery = callable(
  "previewRiderRecovery",
  ({ db, uid, data }) => riderRecoveryOps.previewRiderRecovery({ db, uid, payload: data, config: RIDER_QA_RESET })
);

exports.applyRiderRecovery = callable(
  "applyRiderRecovery",
  ({ db, FieldValue, uid, email, data }) =>
    riderRecoveryOps.applyRiderRecovery({ db, FieldValue, uid, email, payload: data, config: RIDER_QA_RESET })
);

exports.getReservationProvenance = callable(
  "getReservationProvenance",
  ({ db, uid, data, now }) => inventoryWorkflow.getReservationProvenance({ db, uid, payload: data, now })
);

// Admin inventory removal controls (src/inventoryRemoval.js): archive/restore a
// vaccine, void a provably unused batch, quarantine/dispose unusable vials.
// Each is one transaction with an immutable inventoryAuditEvents entry.
exports.setVaccineArchived = callable(
  "setVaccineArchived",
  ({ db, FieldValue, uid, email, data }) => inventoryRemoval.setVaccineArchived({ db, FieldValue, uid, email, payload: data })
);

exports.voidInventoryBatch = callable(
  "voidInventoryBatch",
  ({ db, FieldValue, uid, email, data }) => inventoryRemoval.voidInventoryBatch({ db, FieldValue, uid, email, payload: data })
);

// Correct Stock moved here from a direct client write (firestore.rules now
// refuse every client change to a stock counter): category + reason, stale
// figure check, held-units floor, expired-stock rule, permanent audit.
exports.correctStockQuantity = callable(
  "correctStockQuantity",
  ({ db, FieldValue, uid, email, data, now }) =>
    inventoryRemoval.correctStockQuantity({ db, FieldValue, uid, email, payload: data, now })
);

exports.removeUnusableStock = callable(
  "removeUnusableStock",
  ({ db, FieldValue, uid, email, data, now }) =>
    inventoryRemoval.removeUnusableStock({ db, FieldValue, uid, email, payload: data, now })
);

// Safety net. The callables allocate synchronously; these re-run allocation
// when free stock grows by any path (including an admin stock correction) or an
// order newly joins the queue — e.g. if a synchronous round lost a race.
// Allocation is idempotent and writes nothing when there is nothing to do, so
// its own writes re-triggering these are harmless no-ops.
// Separate from allocation: list housekeeping must never block reservations.
exports.observeInventoryVisibility = onDocumentWritten(
  { document: "inventory/{inventoryId}", retry: true },
  async (event) => inventoryVisibilityOps.observeInventoryWrite({
    db, before: event.data?.before, after: event.data?.after, now: new Date(),
  })
);

// NEW scheduled job: deploy separately with explicit staging approval.
// Starts legacy clocks from observation; never invents historical depletion.
exports.reviewInventoryVisibility = onSchedule(
  { schedule: "every day 03:00", timeZone: "Asia/Manila", timeoutSeconds: 540, maxInstances: 1 },
  async () => {
    const result = await inventoryVisibilityOps.reviewInventoryVisibilityRun({
      db, FieldPath: admin.firestore.FieldPath, now: new Date(),
      // The same daily pass re-checks stock and expiry alerts, so a batch that
      // crosses an expiry boundary with no stock change still alerts.
      observe: async (args) => {
        const visibility = await inventoryVisibilityOps.observeProductInventory(args);
        await stockAlertsOps.reviewProductStockAlerts({ db, FieldValue, vaccineId: args.vaccineId, now: args.now });
        return visibility;
      },
      logFailure: (detail) => logger.error("inventory visibility review deferred", detail),
    });
    logger.info("inventory visibility review", result);
  }
);

// Stock and expiry alerts (src/stockAlerts.js): low / out of stock per vaccine,
// expiring / expired per batch. Admin-only alerts; opened, updated and cleared
// by the server. A separate trigger so a failure here never blocks allocation.
exports.reviewStockAlertsOnInventoryWrite = onDocumentWritten(
  { document: "inventory/{inventoryId}", retry: true },
  async (event) => stockAlertsOps.reviewStockAlertsForInventoryWrite({
    db, FieldValue, before: event.data?.before, after: event.data?.after, now: new Date(),
  })
);

// A changed safety stock takes effect at once, not at the next stock change.
exports.reviewStockAlertsOnConfigWrite = onDocumentWritten(
  { document: "inventoryAnalyticsConfig/{vaccineId}", retry: true },
  async (event) => stockAlertsOps.reviewProductStockAlerts({ db, FieldValue, vaccineId: event.params.vaccineId, now: new Date() })
);

// Admin "Check stock now" (Alerts page): runs the review across the catalog.
exports.recheckStockAlerts = callable(
  "recheckStockAlerts",
  ({ db, FieldValue, uid, now }) => stockAlertsOps.recheckStockAlerts({ db, FieldValue, uid, now })
);

// Rider push notifications (src/riderPush.js): new assignment, reassignment,
// cancellation and offline-review decisions, sent through FCM to the Rider's
// own devices. Best effort and NOT retried, so nobody is notified twice.
exports.notifyRiderOnOrderWrite = onDocumentWritten(
  { document: "orders/{orderId}", retry: false },
  async (event) => riderPushOps.notifyRiderOnOrderWrite({
    db,
    messaging: admin.messaging(),
    FieldValue,
    orderId: event.params.orderId,
    before: event.data?.before?.exists ? event.data.before.data() : null,
    after: event.data?.after?.exists ? event.data.after.data() : null,
    log: (detail) => logger.warn("rider push not delivered", detail),
  })
);

exports.allocateOnInventoryWrite = onDocumentWritten(
  { document: "inventory/{inventoryId}", retry: true },
  async (event) => {
    const before = event.data?.before?.exists ? event.data.before.data() : null;
    const after = event.data?.after?.exists ? event.data.after.data() : null;
    const now = new Date();
    const productKeys = inventoryWorkflow.productKeysForInventoryWrite(before, after, now);
    if (productKeys.length === 0) return;
    await allocation.allocateProducts({ db, FieldValue, productKeys, now, source: { operation: "allocateOnInventoryWrite" } });
  }
);

exports.allocateOnOrderWrite = onDocumentWritten(
  { document: "orders/{orderId}", retry: true },
  async (event) => {
    const before = event.data?.before?.exists ? event.data.before.data() : null;
    const after = event.data?.after?.exists ? event.data.after.data() : null;
    const productKeys = inventoryWorkflow.productKeysForOrderWrite(before, after);
    if (productKeys.length === 0) return;
    await allocation.allocateProducts({
      db,
      FieldValue,
      productKeys,
      now: new Date(),
      source: { operation: "allocateOnOrderWrite" },
    });
  }
);

// Allocation that outgrew one bounded run continues here (allocation.js
// allocateProduct → allocationContinuations/{productKey}). Each link exists only
// because the previous one made progress, and a chain is capped, so it always
// ends; marking a finished record "done" re-triggers this as a no-op.
exports.continueAllocation = onDocumentWritten(
  { document: "allocationContinuations/{productKey}", retry: true },
  async (event) => {
    const after = event.data?.after?.exists ? event.data.after.data() : null;
    await allocation.runContinuation({
      db,
      FieldValue,
      productKey: event.params.productKey,
      data: after,
      now: new Date(),
    });
  }
);

// Order history outbox (src/orderHistoryOutbox.js). Every new order's creation
// transaction creates orderHistoryOutbox/{orderId} { status: "pending" }; this
// records the order's initial-allocation outcome if the placing call did not
// (it stopped between transactions, or its allocation failed). retry: true, so
// a transient failure is retried; the marker makes a duplicate impossible, and
// marking it "done" re-fires this trigger as a no-op.
exports.materializeOrderHistory = onDocumentWritten(
  { document: "orderHistoryOutbox/{orderId}", retry: true },
  async (event) => {
    const after = event.data?.after?.exists ? event.data.after.data() : null;
    if (!after || after.status !== "pending") return;
    const result = await orderHistoryOutbox.materializeInitialHistory({
      db,
      FieldValue,
      orderId: event.params.orderId,
      now: new Date(),
      materializedBy: "materializeOrderHistory",
      allocate: true,
    });
    if (result.reason === "integrity-conflict") {
      logger.error("materializeOrderHistory: integrity conflict, nothing overwritten", {
        orderId: event.params.orderId,
        fields: result.fields,
      });
    }
  }
);

// TEMPORARY COMPATIBILITY (Rider builds released before reportDeliveryFailure).
// Those builds write in_transit|delayed → delivery_failed directly; while the
// rules still accept that one write, this settles its stock exactly like the
// callable (reserved → return-pending + a pending return). Remove together with
// legacyRiderFailureWritesAllowed() in firestore.rules.
exports.settleClientReportedFailure = onDocumentWritten(
  { document: "orders/{orderId}", retry: true },
  async (event) => {
    const before = event.data?.before?.exists ? event.data.before.data() : null;
    const after = event.data?.after?.exists ? event.data.after.data() : null;
    const result = await failureReturn.settleClientReportedFailure({
      db,
      FieldValue,
      orderId: event.params.orderId,
      before,
      after,
    });
    // Adoption telemetry for the rollout: every hit is an OLD Rider build still
    // writing failures directly. Phase 2 (strict rules) waits until this stops.
    // Ids only — no reason text, no personal data.
    if (result) {
      logger.info("legacy-rider-failure-write", {
        orderId: event.params.orderId,
        riderUid: after?.deliveryFailedByUid ?? null,
        settled: result.settled === true,
      });
    }
  }
);

exports.recordOrderStatusEvent = onDocumentWritten(
  // retry: a transient failure must not lose a history entry. Safe because the
  // CloudEvent id is the event document id, so a redelivery is a no-op.
  { document: "orders/{orderId}", retry: true },
  async (event) => {
    const before = event.data?.before?.exists ? event.data.before.data() : null;
    const after = event.data?.after?.exists ? event.data.after.data() : null;
    const statusEvent = statusEvents.deriveStatusEvent({ before, after });
    if (!statusEvent) return;

    const orderId = event.params.orderId;
    try {
      const result = await statusEvents.recordStatusEvent({
        db,
        orderId,
        eventId: event.id,
        event: statusEvent,
        at: event.data.after.updateTime,
        // The dispatch event also freezes the delivery-timing baseline from
        // this write's own snapshot (statusEvents.recordStatusEvent).
        after,
        FieldValue,
        Timestamp: admin.firestore.Timestamp,
      });
      if (!result.recorded) {
        logger.info("recordOrderStatusEvent: skipped", { orderId, reason: result.reason });
      }
      // The same change in the common audit log (dispatch.departed,
      // pod.delivered, pod.failed, order.status.*). The CloudEvent id is the
      // correlation id, so a redelivery writes nothing new.
      await auditLog.recordAudit({
        db, FieldValue,
        entry: auditLog.orderStatusEntry({
          orderId, statusEvent, eventId: event.id,
          atMs: event.data.after.updateTime?.toMillis?.() ?? Date.now(),
        }),
      });
    } catch (error) {
      // Rethrown so the platform retries; the event id keeps a retry idempotent.
      logger.error("recordOrderStatusEvent failed", { orderId, code: error?.code ?? null });
      throw error;
    }
  }
);

// Configuration changes an Admin makes from the browser (ordering lead time,
// routing hub, forecast busy months): one auditLog entry per real change,
// keyed by the CloudEvent id so a redelivery is a no-op (src/auditLog.js).
function auditConfigTrigger(collection) {
  return onDocumentWritten(
    { document: auditLog.AUDITED_CONFIG[collection], retry: true },
    async (event) => {
      const before = event.data?.before?.exists ? event.data.before.data() : null;
      const after = event.data?.after?.exists ? event.data.after.data() : null;
      const docId = event.params.settingId ?? event.params.vaccineId;
      const entry = auditLog.configChangeEntry({
        collection, docId, before, after, eventId: event.id,
        atMs: (event.data?.after?.updateTime ?? event.data?.before?.updateTime)?.toMillis?.() ?? Date.now(),
      });
      if (!entry) return;
      try {
        await auditLog.recordAudit({ db, FieldValue, entry });
      } catch (error) {
        logger.error("config audit failed", auditLog.errorReport({ error, context: `auditConfig:${collection}` }));
        throw error;
      }
    }
  );
}
exports.auditOperationsSettingsChange = auditConfigTrigger("operationsSettings");
exports.auditAnalyticsConfigChange = auditConfigTrigger("inventoryAnalyticsConfig");

// ---------------------------------------------------------------- rider tracking
//
// Rider live location + route deviation (src/riderTracking.js is the contract,
// src/riderTrackingOps.js the transactions). The Rider app only REPORTS its
// position (riderLocations/{uid}) and which order it is navigating
// (riderNavigationSessions/{uid}); every deviation decision, alert and event is
// made here, so a client can never forge one. All handlers are retry-safe: they
// re-read the current documents in a transaction and replays are no-ops.

exports.trackRiderLocation = onDocumentWritten(
  { document: "riderLocations/{riderUid}", retry: true },
  async (event) => {
    const after = event.data?.after?.exists ? event.data.after.data() : null;
    if (!after || after.riderUid !== event.params.riderUid) return;
    const before = event.data?.before?.exists ? event.data.before.data() : null;
    const result = await riderTrackingOps.processLocationWrite({
      db,
      FieldValue,
      riderUid: event.params.riderUid,
      location: after,
      // The previous fix: continuity is judged from it, so an unchanged
      // deviation state never has to be rewritten per sample.
      previous: before,
    });
    // Ids and outcome only — never coordinates.
    if (result.event) logger.info("route-deviation-transition", { riderUid: event.params.riderUid, event: result.event });
    // A fresh fix ends an open stale-location incident at once (one read when
    // there is none). Never allowed to fail or retry the deviation work above:
    // the 5-minute sweep resolves it anyway.
    try {
      await riderLocationStaleOps.resolveStaleOnFix({
        db, FieldValue, Timestamp: admin.firestore.Timestamp, riderUid: event.params.riderUid, now: new Date(),
      });
    } catch (error) {
      logger.warn("stale-location resolve deferred", { errorType: error?.constructor?.name ?? typeof error });
    }
    // The Rider's trusted trail (src/offlineCompletion.js), against which an
    // offline delivery record is checked. Never fails the work above.
    try {
      await offlineCompletionOps.recordTrailPoint({ db, riderUid: event.params.riderUid, location: after, nowMs: Date.now() });
    } catch (error) {
      logger.warn("location-trail deferred", { errorType: error?.constructor?.name ?? typeof error });
    }
    // Arrival proximity (src/arrivalProximity.js): near the destination, and
    // still not completed after 15 minutes. Advisory; never changes an order.
    // Never fails the work above — the next fix re-evaluates from the store.
    try {
      await arrivalProximityOps.processLocationProximity({
        db, FieldValue, riderUid: event.params.riderUid, location: after, nowMs: Date.now(),
      });
    } catch (error) {
      logger.warn("arrival-proximity deferred", { errorType: error?.constructor?.name ?? typeof error });
    }
  }
);

exports.trackNavigationSession = onDocumentWritten(
  { document: "riderNavigationSessions/{riderUid}", retry: true },
  async (event) => {
    const after = event.data?.after?.exists ? event.data.after.data() : null;
    const before = event.data?.before?.exists ? event.data.before.data() : null;
    // A write that only confirms a navigation fix is skipped (no transaction).
    await riderTrackingOps.handleSessionWrite({ db, FieldValue, riderUid: event.params.riderUid, after, before });
  }
);

// Trip membership and settlement after ANY order change: a cancellation before
// departure leaves the forming trip; delivered / cancelled / failed / requeued
// orders settle it; the last one moves the Rider to returning_to_hub. Also
// folds in assignments written directly by a client during the rollout window
// (before the rules forbid it) — logged as anomalies, never silently dropped.
exports.reconcileRiderDispatchOnOrderWrite = onDocumentWritten(
  { document: "orders/{orderId}", retry: true },
  async (event) => {
    const before = event.data?.before?.exists ? event.data.before.data() : null;
    const after = event.data?.after?.exists ? event.data.after.data() : null;
    const results = await riderDispatchOps.reconcileRiderOnOrderWrite({ db, FieldValue, before, after });
    for (const r of results) {
      if (r.anomalies?.length) {
        logger.warn("rider-dispatch-anomaly", { orderId: event.params.orderId, riderUid: r.riderUid, anomalies: r.anomalies });
      }
      // Fail closed: an assigned order whose status cannot be placed leaves the
      // Rider's state untouched, and every trip decision for them is refused.
      if (r.unknown) {
        logger.error("rider-dispatch-unknown-order", { orderId: event.params.orderId, riderUid: r.riderUid, orderIds: r.orderIds });
      }
      if (r.recovered) {
        logger.warn("rider-dispatch-recovered", { orderId: event.params.orderId, riderUid: r.riderUid, state: r.state });
      }
    }
  }
);

exports.syncRiderTrackingOnOrderWrite = onDocumentWritten(
  { document: "orders/{orderId}", retry: true },
  async (event) => {
    const before = event.data?.before?.exists ? event.data.before.data() : null;
    const after = event.data?.after?.exists ? event.data.after.data() : null;
    await riderTrackingOps.handleOrderWrite({ db, FieldValue, orderId: event.params.orderId, before, after });
    // An order that left transit clears its arrival proximity and resolves its
    // awaiting-completion alert (idempotent; retried with the trigger).
    await arrivalProximityOps.settleProximityOnOrderWrite({ db, FieldValue, orderId: event.params.orderId, before, after });
  }
);

// ---------------------------------------------------------------- delivery timing
//
// Automatic delivery timing (src/deliveryTiming.js): every 5 minutes, the
// orders whose next timing check is DUE (timingActive && timingNextCheckAt <=
// now; composite index in firestore.indexes.json) move forward on_time →
// at_risk → delayed by SERVER time. Never changes the lifecycle status and
// never blocks proof or completion; the first "delayed" records one history
// event and one alert. Each processed order leaves the due set, so a backlog
// drains oldest-first; overlapping or retried runs are no-ops.
// Operational alerts, every 5 minutes: late deliveries (the dispatch-frozen
// ETA + grace) and stale rider locations (src/riderLocationStaleOps.js). Two
// independent passes: a failure in one never skips the other, and each is
// retried by the next run (both decide from the documents as stored then).
exports.evaluateDeliveryTiming = onSchedule(
  { schedule: "every 5 minutes", timeZone: "Asia/Manila" },
  async () => {
    const now = new Date();
    const Timestamp = admin.firestore.Timestamp;
    let failed = null;
    try {
      const counts = await deliveryTimingOps.evaluateDeliveryTimingRun({ db, FieldValue, Timestamp, now });
      if (counts.scanned > 0) logger.info("delivery-timing", counts);
    } catch (error) {
      failed = error;
      logger.error("delivery-timing pass failed", { errorType: error?.constructor?.name ?? typeof error });
    }
    // Late against what was REQUESTED, a separate fact from late against the route.
    try {
      const counts = await requestedArrivalOps.evaluateRequestedArrivalRun({ db, FieldValue, Timestamp, now });
      if (counts.marked + counts.cleared + counts.failed > 0) logger.info("requested-arrival", counts);
    } catch (error) {
      failed = failed ?? error;
      logger.error("requested-arrival pass failed", { errorType: error?.constructor?.name ?? typeof error });
    }
    try {
      const counts = await riderLocationStaleOps.evaluateStaleLocationsRun({ db, FieldValue, Timestamp, now });
      if (counts.riders > 0) logger.info("stale-locations", counts);
    } catch (error) {
      failed = failed ?? error;
      logger.error("stale-locations pass failed", { errorType: error?.constructor?.name ?? typeof error });
    }
    if (failed) throw failed;
  }
);

// Retention: precise location is never kept indefinitely (src/riderTracking.js RETENTION).
exports.purgeRiderTrackingData = onSchedule(
  { schedule: "every 6 hours", timeZone: "Asia/Manila" },
  async () => {
    const counts = await riderTrackingOps.purgeExpiredTrackingData({
      db,
      Timestamp: admin.firestore.Timestamp,
      now: new Date(),
    });
    logger.info("rider-tracking-retention", counts);
  }
);
