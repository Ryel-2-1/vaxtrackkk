"use strict";

/**
 * The three inventory-affecting operations, as Admin SDK transactions.
 *
 * `db`, `FieldValue` and `now` are injected so the whole layer runs against the
 * Firestore emulator in tests without the Functions emulator in the way. All
 * authorization decisions are made here from the SERVER-loaded user document —
 * nothing an authorization decision depends on comes from the caller.
 *
 * Firestore retries a transaction callback on contention, so every callback
 * below is pure with respect to state outside it: nothing is mutated in an
 * enclosing scope and every result is returned from the callback.
 */

const {
  DESTINATION_VERSION,
  PRICING_VERSION,
  PRICE_CURRENCY,
  PRICE_IS_VAT_INCLUSIVE,
  centavosToPesos,
  sumLineTotalsCentavos,
  PolicyError,
  isoDateOnly,
  buildOrderDestinationSnapshot,
  canonicalRequestFingerprint,
  evaluateBatch,
  isLegacyOrder,
  resolveLineVatClassification,
  territoryOf,
  assertOrderWithinTerritory,
  settleBatch,
  validateCreatePayload,
  validateDocumentId,
  validateReason,
  validateRequestId,
  normalizeRequestedDeliveryDate,
  CANCELLABLE_FROM,
  cancellationReturnsForInspection,
  DELIVERABLE_FROM,
  assertOnlyOrderIdPayload,
  DELAYED_NOT_COMPLETABLE_MESSAGE,
  HOME_ADDRESS_ID,
  isVaccineArchived,
} = require("./policy");
const { RIDER_LOCATIONS, evaluateDeliveryGeofence } = require("./deliveryGeofence");
const { readPriceConvention } = require("./pricingConfig");
const { quoteUnitPrice } = require("./vatQuote");
const { approvedCartMatches } = require("./zeroRateApproval");
const { deliveryEvidenceProblem } = require("./deliveryEvidence");
const { statusUpdatedByEmailValue } = require("./attribution");
const { potentiallyCancellable } = require("./preDepartureCancellation");
const { settleFailureReturn, RETURN_SOURCES } = require("./failureReturn");
const {
  ALLOCATION_VERSION_BACKORDER,
  allocationPriorityKey,
  initialAllocationLines,
  summarizeAllocation,
  unitsByBatch,
  allocateProducts,
  usageMark,
} = require("./allocation");
const {
  OUTBOX,
  buildOrderReceipt,
  orderPlacedEvent,
  initialHistoryMarker,
  cancellationEvent,
  consumptionEvent,
  prepareEvents,
  createPreparedEvents,
  prepareReceipt,
  createPreparedReceipt,
} = require("./orderHistory");
const { materializeInitialHistory } = require("./orderHistoryOutbox");
const { normalizeRequestedArrival } = require("./requestedArrival");
const { orderingSettingsOf, orderingSettingsRef } = require("./orderingSettings");
const {
  priceOrderLine,
  summarizeAgreement,
  priceAdjustmentAuditRecord,
  priceAdjustmentAuditId,
  statutoryDiscountAuditRecord,
  statutoryDiscountAuditId,
} = require("./negotiatedPricing");
const { usableThrough, assertBatchesCover } = require("./expiryGuard");

const ORDERS = "orders";
const INVENTORY = "inventory";
const VACCINES = "vaccines";
const RESERVATIONS = "inventoryReservations";
const REQUEST_KEYS = "orderRequestKeys";
const USERS = "users";
const DOCTORS = "doctors";
const DOCTOR_ADDRESSES = "deliveryAddresses";
const CLINICS = "clinics";
const AREAS = "areas";
/** Server-only: one immutable record per negotiated order line. */
const PRICE_ADJUSTMENTS = "orderPriceAdjustments";
/** Server-only: one immutable record per statutory-discounted order line. */
const STATUTORY_DISCOUNTS = "orderStatutoryDiscounts";

/** Role/status gate. Both are read from the server-side user document. */
function requireRole(userData, role) {
  if (!userData) {
    throw new PolicyError("profile-missing", "Your account profile could not be found.");
  }
  const actual = typeof userData.role === "string" ? userData.role.trim().toLowerCase() : "";
  const status = typeof userData.status === "string" ? userData.status.trim().toLowerCase() : "";
  if (actual !== role) {
    throw new PolicyError("wrong-role", "Your account is not allowed to do this.");
  }
  if (status !== "approved") {
    throw new PolicyError("not-approved", "Your account is not approved.");
  }
}

/** Load the caller's own user document. Never trusts a caller-supplied role. */
async function loadUser(db, uid) {
  const snap = await db.collection(USERS).doc(uid).get();
  return snap.exists ? snap.data() : null;
}

/**
 * Create an order and reserve its stock, atomically.
 *
 * Reads (idempotency key, Doctor, destination, Area, and every batch) all
 * happen before any write, as Firestore requires. On success the order, the reservation and every
 * `reservedQuantity` increment commit together or not at all — there is no
 * window in which an order exists without its reservation.
 */
// statutoryDiscountsOffered: tests only (an order placed before SC/PWD was
// withdrawn). index.js never passes it.
async function createOrderWithReservation({ db, FieldValue, uid, email = null, payload, now, statutoryDiscountsOffered = false }) {
  const result = await createOrderTransaction({ db, FieldValue, uid, email, payload, now, statutoryDiscountsOffered });
  const { productKeys, ...response } = result;
  // Allocation runs AFTER the order commits, per product, in its own bounded
  // transactions — so a new order competes for stock in priority order instead
  // of jumping ahead of waiting higher-priority orders. A failure here leaves a
  // valid, fully-backordered order; the inventory/order triggers retry it.
  let allocationFailed = false;
  if (!response.replayed && Array.isArray(productKeys) && productKeys.length > 0) {
    try {
      await allocateProducts({
        db,
        FieldValue,
        productKeys,
        now,
        source: { operation: "createOrderWithReservation", triggeredBy: { uid, role: "salesrep" } },
      });
    } catch (error) {
      allocationFailed = true;
      console.error("createOrderWithReservation: allocation deferred", { orderId: response.orderId, code: error?.code ?? null });
    }
  }
  // The reservation at confirmation (orderHistoryOutbox.js). Normal path: this
  // call completed the first allocation pass above, so it records the outcome
  // now. If allocation failed, it leaves the marker pending for the trigger,
  // which runs its own pass first. A replay finishes a marker the original
  // call left pending. Either way the outbox marker created with the order
  // guarantees the record; this only makes it immediate.
  if (!allocationFailed) {
    try {
      await materializeInitialHistory({
        db,
        FieldValue,
        orderId: response.orderId,
        now,
        materializedBy: response.replayed ? "createOrderWithReservation:replay" : "createOrderWithReservation",
        allocate: response.replayed === true,
      });
    } catch (error) {
      console.error("createOrderWithReservation: initial history deferred to the outbox trigger", { orderId: response.orderId, code: error?.code ?? null });
    }
  }
  const orderSnap = await db.collection(ORDERS).doc(response.orderId).get();
  return { ...response, allocation: allocationFromOrder(orderSnap.exists ? orderSnap.data() : null) };
}

/**
 * The allocation block a confirmation screen shows: per line, requested /
 * reserved / backordered, and the order's state. Null for an order that does
 * not use backorder-aware allocation.
 */
function allocationFromOrder(order) {
  if (!order || order.allocationVersion !== ALLOCATION_VERSION_BACKORDER) return null;
  const items = Array.isArray(order.items) ? order.items : [];
  return {
    allocationState: order.allocationState ?? null,
    lines: items.map((i) => ({
      inventoryId: i.inventoryId ?? null,
      productKey: i.productKey ?? null,
      name: i.name ?? null,
      quantity: i.quantity,
      reservedQuantity: i.reservedQuantity ?? 0,
      backorderedQuantity: i.backorderedQuantity ?? i.quantity,
    })),
  };
}

async function createOrderTransaction({ db, FieldValue, uid, email = null, payload, now, statutoryDiscountsOffered = false }) {
  const userData = await loadUser(db, uid);
  requireRole(userData, "salesrep");

  const requestId = validateRequestId(payload?.requestId);
  const { doctorId, doctorAddressId, items } = validateCreatePayload(payload, { statutoryDiscountsOffered });
  const zeroRateRequestId = payload?.zeroRateRequestId == null
    ? null : validateDocumentId(payload.zeroRateRequestId, "Select an approved zero-rating request.");
  // Parse the immutable request before looking up its key. A committed order
  // must remain recoverable after its requested time/day passes. Clock checks
  // apply only to NEW keys, inside the transaction, before any write.
  const requestedDeliveryDate = normalizeRequestedDeliveryDate(
    payload?.requestedDeliveryDate,
    now,
    { allowPast: true }
  );
  const requestedArrival = normalizeRequestedArrival(payload?.requestedArrival, {
    requestedDeliveryDate,
    now,
    validateFuture: false,
  });

  // v3 binds both date and arrival. Older keys retain their original hash;
  // their unbound schedule is also checked against the committed order below.
  const fingerprint = canonicalRequestFingerprint({
    uid,
    doctorId,
    doctorAddressId,
    items,
    schedule: { requestedDeliveryDate, requestedArrival },
    zeroRateRequestId,
  });
  const arrivalFingerprint = canonicalRequestFingerprint({
    uid, doctorId, doctorAddressId, items, schedule: { requestedArrival },
  });
  const legacyFingerprint = canonicalRequestFingerprint({
    uid,
    doctorId,
    doctorAddressId,
    items,
  });

  // Allocated outside the transaction so the id — and therefore the order
  // number derived from it — stays stable across a retry.
  const orderRef = db.collection(ORDERS).doc();
  const orderNumber = `VT-ORD-${now.getTime()}-${orderRef.id.slice(0, 4).toUpperCase()}`;

  const keyRef = db.collection(REQUEST_KEYS).doc(`${uid}__${requestId}`);
  const doctorRef = db.collection(DOCTORS).doc(doctorId);
  const doctorAddressRef = doctorRef
    .collection(DOCTOR_ADDRESSES)
    .doc(doctorAddressId);
  const zeroRateRef = zeroRateRequestId ? db.collection("zeroRateRequests").doc(zeroRateRequestId) : null;

  return db.runTransaction(async (tx) => {
    // ---- reads ----
    const keySnap = await tx.get(keyRef);
    if (keySnap.exists) {
      const prior = keySnap.data();
      const version = prior.fingerprintVersion ?? 1;
      const expected = version === 3 ? fingerprint : version === 2 ? arrivalFingerprint : version === 1 ? legacyFingerprint : null;
      if (!expected || prior.fingerprint !== expected) {
        throw new PolicyError(
          "idempotency-conflict",
          "This checkout was already submitted with different contents. Start a new order."
        );
      }
      // A retry of the SAME request. Return what the first call committed and
      // write nothing — this is what makes five simultaneous submits one order.
      //
      // The committed order is re-read so a replay reports the SAME
      // server-generated prices as the original call. Without this a retry
      // would hand the confirmation screen nothing to show and it would fall
      // back to the client's own expectation, which is the exact figure the
      // whole boundary exists to stop anyone trusting.
      const priorSnap = await tx.get(db.collection(ORDERS).doc(prior.orderId));
      if (!priorSnap.exists) {
        throw new PolicyError("order-not-found", "The original order could not be recovered. Check Order Tracking and contact an administrator before placing another order.");
      }
      const original = priorSnap.data();
      const originalArrival = normalizeRequestedArrival(original.requestedArrival, {
        requestedDeliveryDate: original.requestedDeliveryDate, now, validateFuture: false,
      });
      if (original.requestedDeliveryDate !== requestedDeliveryDate ||
          JSON.stringify(originalArrival) !== JSON.stringify(requestedArrival)) {
        throw new PolicyError("idempotency-conflict", "This checkout was already submitted with a different delivery date or time. Check Order Tracking before starting another order.");
      }
      return {
        orderId: prior.orderId,
        orderNumber: prior.orderNumber,
        replayed: true,
        requestedDeliveryDate: original.requestedDeliveryDate,
        requestedArrival: originalArrival,
        pricing: pricingFromOrder(priorSnap.exists ? priorSnap.data() : null),
        destination: destinationFromOrder(
          priorSnap.exists ? priorSnap.data() : null
        ),
      };
    }

    // No committed order exists under this key: past requests are still
    // refused, and so are requests closer than the Admin's minimum lead time
    // (operationsSettings/ordering; 2 hours until one is saved). The caller
    // cannot opt out of these checks through its payload.
    normalizeRequestedDeliveryDate(requestedDeliveryDate, now);
    const orderingSnap = await tx.get(orderingSettingsRef(db));
    const { minLeadMinutes } = orderingSettingsOf(orderingSnap.exists ? orderingSnap.data() : null);
    normalizeRequestedArrival(requestedArrival, { requestedDeliveryDate, now, minLeadMinutes });

    const doctorSnap = await tx.get(doctorRef);
    const doctorAddressSnap = await tx.get(doctorAddressRef);
    if (!doctorSnap.exists) {
      throw new PolicyError("doctor-not-found", "That doctor no longer exists.");
    }
    if (!doctorAddressSnap.exists) {
      throw new PolicyError(
        "destination-not-found",
        "That delivery address is no longer linked to this doctor."
      );
    }

    const doctor = doctorSnap.data();
    const relationship = doctorAddressSnap.data();
    let clinic = null;
    let destinationAreaId;

    if (doctorAddressId === HOME_ADDRESS_ID) {
      destinationAreaId = validateDocumentId(
        relationship.areaId,
        "That Home address is not assigned to a valid Area."
      );
    } else {
      const clinicRef = db.collection(CLINICS).doc(doctorAddressId);
      const clinicSnap = await tx.get(clinicRef);
      if (!clinicSnap.exists) {
        throw new PolicyError(
          "clinic-not-found",
          "The selected clinic no longer exists."
        );
      }
      clinic = clinicSnap.data();
      destinationAreaId = validateDocumentId(
        clinic.areaId,
        "That clinic is not assigned to a valid Area."
      );
    }

    const areaSnap = await tx.get(
      db.collection(AREAS).doc(destinationAreaId)
    );
    const destination = buildOrderDestinationSnapshot({
      doctorId,
      doctorAddressId,
      doctor,
      relationship,
      clinic,
      area: areaSnap.exists ? areaSnap.data() : null,
    });

    // ---- territory ----
    // The caller's assignment is re-read INSIDE the transaction, so the one
    // that counts is the one current when this order commits — an Admin who
    // removes a territory mid-checkout wins. The role/status gate repeats on
    // this read for the same reason. Nothing has been written yet, so a
    // refusal here leaves no order, reservation, request key or counter change.
    const callerSnap = await tx.get(db.collection(USERS).doc(uid));
    const caller = callerSnap.exists ? callerSnap.data() : null;
    requireRole(caller, "salesrep");
    const linksSnap = await tx.get(doctorRef.collection(DOCTOR_ADDRESSES));
    assertOrderWithinTerritory({
      territory: territoryOf(caller),
      doctorLinks: linksSnap.docs.map((d) => ({ ...d.data(), id: d.id })),
      destination: {
        type: destination.orderFields.destinationType,
        areaId: destination.orderFields.destinationAreaId,
        clinicDocId: destination.orderFields.clinicDocId,
      },
    });

    // A pending review belongs to the order, even if the client omits its ID.
    // Use the existing owner index; filter the exact reviewed destination/cart
    // here so an unrelated request never holds up this checkout. Read inside
    // the transaction so an Admin decision is current when the order commits.
    const ownReviews = await tx.get(db.collection("zeroRateRequests").where("requesterUid", "==", uid));
    if (ownReviews.docs.some((snap) => {
      const request = snap.data();
      return request.status === "pending" && request.doctorId === doctorId &&
        request.doctorAddressId === doctorAddressId &&
        request.requestedDeliveryDate === requestedDeliveryDate &&
        approvedCartMatches(request.items, items);
    })) {
      throw new PolicyError("zero-rate-review-pending", "Wait for Admin to approve or deny this order’s zero-rating request before finalizing. Nothing was placed.");
    }

    const zeroRateSnap = zeroRateRef ? await tx.get(zeroRateRef) : null;
    const zeroRateRequest = zeroRateSnap?.exists ? zeroRateSnap.data() : null;
    if (zeroRateRef && (
      !zeroRateRequest || zeroRateRequest.status !== "approved" ||
      zeroRateRequest.requesterUid !== uid || zeroRateRequest.doctorId !== doctorId ||
      zeroRateRequest.doctorAddressId !== doctorAddressId ||
      zeroRateRequest.requestedDeliveryDate !== requestedDeliveryDate ||
      zeroRateRequest.consumedByOrderId
    )) {
      throw new PolicyError("zero-rate-approval-invalid", "The zero-rating approval is unavailable or does not match this order. Request a new review before placing it.");
    }
    if (zeroRateRequest) {
      if (!approvedCartMatches(zeroRateRequest.items, items)) {
        throw new PolicyError("zero-rate-approval-invalid", "The approved vaccine list or vial counts differ from this order. Request a new review.");
      }
    }

    const invRefs = items.map((i) => db.collection(INVENTORY).doc(i.inventoryId));
    const invSnaps = [];
    for (const ref of invRefs) {
      invSnaps.push(await tx.get(ref));
    }

    // ---- decide ----
    const evaluated = items.map((line, index) => {
      const snap = invSnaps[index];
      return evaluateBatch({
        // The Firestore DOCUMENT id, taken from the snapshot itself. A stored
        // field named `id` inside the data is never consulted.
        inventoryId: snap.id,
        data: snap.exists ? snap.data() : null,
        requested: line.quantity,
        // Compared against the batch's live price, never used as one. A
        // difference in either direction refuses the checkout.
        expectedUnitPriceCentavos: line.expectedUnitPriceCentavos,
        now,
        // A future order: the batch is the line's quote, not a promise of its
        // shelf. A shortfall is backordered; dispatch waits for full stock.
        allowBackorder: true,
      });
    });

    // A quoted batch must outlast the delivery day: one that expires on or
    // before it would reach the clinic with no shelf life left.
    evaluated.forEach((line, index) => {
      const expiry = isoDateOnly(invSnaps[index].data()?.expiryDate);
      if (expiry !== null && expiry <= requestedDeliveryDate) {
        throw new PolicyError(
          "batch-expires-before-delivery",
          `One batch expires on ${expiry}, on or before the delivery date ${requestedDeliveryDate}. Remove it or choose an earlier delivery date.`,
          { inventoryId: line.inventoryId ?? null, expiryDate: expiry }
        );
      }
    });

    // ---- VAT classification (per item) ----
    // Each batch resolves to its vaccine product through `vaccineId`, and the
    // product's Admin-set classification is read HERE, inside the transaction.
    // A missing or unclassified product refuses the whole order before any
    // write — no order, reservation, request key or stock change. The caller
    // cannot send a classification at all (validateCreatePayload refuses
    // unknown line keys), so the snapshot is always the product's own value.
    const vaccineSnaps = new Map();
    for (const snap of invSnaps) {
      const vaccineId = snap.exists ? snap.data().vaccineId : null;
      if (typeof vaccineId === "string" && vaccineId && !vaccineId.includes("/") && !vaccineSnaps.has(vaccineId)) {
        vaccineSnaps.set(vaccineId, await tx.get(db.collection(VACCINES).doc(vaccineId)));
      }
    }
    // An ARCHIVED product is refused for new orders here, on the server — the
    // catalog hiding it is only a convenience. Read in this transaction, so an
    // archive that commits first always wins. Existing orders are untouched.
    for (const vSnap of vaccineSnaps.values()) {
      if (vSnap.exists && isVaccineArchived(vSnap.data())) {
        const name = typeof vSnap.data().vaccineName === "string" && vSnap.data().vaccineName.trim()
          ? vSnap.data().vaccineName.trim()
          : "This vaccine";
        throw new PolicyError("vaccine-archived", `${name} has been archived and can no longer be ordered.`, {
          vaccineId: vSnap.id,
        });
      }
    }
    const lineVat = evaluated.map((e, index) => {
      const batch = invSnaps[index].exists ? invSnaps[index].data() : null;
      const vSnap = batch ? vaccineSnaps.get(batch.vaccineId) : null;
      return resolveLineVatClassification({
        inventoryId: e.inventoryId,
        batch,
        vaccine: vSnap && vSnap.exists ? vSnap.data() : null,
      });
    });
    if (zeroRateRequest && !lineVat.includes("vatable")) {
      throw new PolicyError("zero-rate-no-vatable-lines", "This order has no VATable items to zero-rate. Place it under its ordinary tax classification.");
    }
    // The canonical SKU is the catalog vaccine's internalSku, snapshotted per
    // line so the receipt and the history keep the identifier the order used.
    const lineSku = invSnaps.map((snap) => {
      const v = snap.exists ? vaccineSnaps.get(snap.data().vaccineId) : null;
      const sku = v && v.exists ? v.data().internalSku : null;
      return typeof sku === "string" && sku.trim() !== "" ? sku.trim() : null;
    });

    // ---- negotiated pricing (negotiatedPricing.js) ----
    // The STANDARD price is the batch's, read inside this transaction (and
    // already proven equal to what the Med Rep reviewed — price-changed
    // otherwise). The AGREED price is the Med Rep's, shape-checked with its
    // reason by validateCreatePayload. Every total and the VAT breakdown are
    // computed HERE, in integers; the caller sends none of them.
    const quotedLines = evaluated.map((e, index) => {
      const quote = quoteUnitPrice({
        enteredCentavos: e.unitPriceCentavos,
        priceIsVatInclusive: invSnaps[index].data().priceIsVatInclusive,
        productVatClassification: lineVat[index],
        approvedZeroRate: Boolean(zeroRateRequest),
      });
      if (quote.unitPriceCentavos !== (items[index].expectedQuotedUnitPriceCentavos ?? items[index].expectedUnitPriceCentavos)) {
        throw new PolicyError("price-changed", "The batch price or its VAT basis changed. Review the order price again before placing it.");
      }
      return quote;
    });
    const pricedLines = evaluated.map((e, index) =>
      priceOrderLine({
        quantity: e.quantity,
        standardUnitPriceCentavos: quotedLines[index].unitPriceCentavos,
        agreedUnitPriceCentavos: items[index].agreedUnitPriceCentavos,
        negotiationReason: items[index].negotiationReason,
        statutoryDiscountType: items[index].statutoryDiscountType,
        statutoryDiscountCentavos: items[index].statutoryDiscountCentavos,
        eligibilityConfirmed: items[index].eligibilityConfirmed,
        vatClassification: quotedLines[index].vatClassification,
      })
    );
    const agreement = summarizeAgreement(pricedLines);
    const subtotalCentavos = sumLineTotalsCentavos(pricedLines);
    const orderItems = evaluated.map((e, index) => ({
      inventoryId: e.inventoryId,
      batchId: e.batchId,
      name: e.name,
      chain: e.chain,
      quantity: e.quantity,
      // Money: the standard price from the batch and the agreed price the Med
      // Rep negotiated, with every total derived from them in integers.
      // `unitPriceCentavos` / `lineTotalCentavos` are the price CHARGED (the
      // agreed one) — the fields every invoice, receipt and confirmation reads.
      // Immutable after placement: no client can write order items.
      ...pricedLines[index],
      // Decimal pesos, derived. The invoice module and every invoice already
      // written speak this; centavos above stay the authoritative figure.
      unitPrice: centavosToPesos(pricedLines[index].unitPriceCentavos),
      // Immutable VAT snapshot from the vaccine product at this instant (set by
      // priceOrderLine from lineVat). A later re-classification changes future
      // items only.
      // The product this line is DEMAND for. Allocation reserves any eligible
      // batch of it (FEFO); the quoted batch above only fixes price and VAT.
      productKey: invSnaps[index].data().vaccineId,
      ...(lineSku[index] ? { sku: lineSku[index] } : {}),
    }));
    const allocationLines = initialAllocationLines(orderItems);
    const allocationSummary = summarizeAllocation(allocationLines, { open: true });

    // ---- writes ----
    // No stock counter changes here: the order is written fully backordered and
    // the allocation engine reserves for it — in priority order — right after.

    const orderData = {
      orderNumber,
      status: "pending_dispatch",
      ...destination.orderFields,
      destinationSnapshotAt: FieldValue.serverTimestamp(),
      clinicLocationSnapshotAt: FieldValue.serverTimestamp(),
      quantity: orderItems.reduce((sum, i) => sum + i.quantity, 0),
      unit: "vials",
      vaccineName:
        orderItems.length === 1
          ? orderItems[0].name
          : `${orderItems[0].name} +${orderItems.length - 1} more`,
      vaccineType: orderItems[0].chain ?? "",
      priority: payload?.priority === "Urgent" ? "Urgent" : "Standard",
      deliveryInstructions:
        typeof payload?.deliveryInstructions === "string"
          ? payload.deliveryInstructions.trim().slice(0, 1000)
          : "",
      // Always present on a new order: normalizeRequestedDeliveryDate has
      // already refused a missing or invalid one.
      requestedDeliveryDate,
      items: allocationLines,
      // When the delivery is needed at the destination on that date — never a
      // departure time, an estimate or a promise. Always written, any_time
      // included, so a new order states it rather than leaving it implied.
      requestedArrival,
      // ---- immutable price snapshot ----
      //
      // What this clinic was quoted, at this instant, in integers. A later
      // price change on the batch does not reach back into a placed order:
      // re-deriving a total from today's catalog would misreport what was
      // actually agreed. The currency and the VAT convention (prices are
      // VAT-inclusive — pricingConfig.js) are RECORDED rather than implied, so
      // no future reader has to infer which convention applied.
      pricingVersion: PRICING_VERSION,
      priceCurrency: PRICE_CURRENCY,
      priceIsVatInclusive: PRICE_IS_VAT_INCLUSIVE,
      // The AGREED total — what is charged and invoiced.
      subtotalCentavos,
      subtotal: centavosToPesos(subtotalCentavos),
      pricedAt: FieldValue.serverTimestamp(),
      // ---- negotiated pricing snapshot ----
      // The standard total at confirmation, the net adjustment (signed), whether
      // any line was negotiated, and the VAT breakdown of the agreed total.
      // subtotalCentavos above is the NEGOTIATED subtotal (Σ quantity × agreed
      // price), before statutory discounts; finalTotalCentavos is what the
      // clinic is charged. The negotiated adjustment and the statutory
      // discounts are separate figures — never one combined amount.
      priceAgreementVersion: agreement.priceAgreementVersion,
      standardSubtotalCentavos: agreement.standardSubtotalCentavos,
      negotiatedAdjustmentTotalCentavos: agreement.negotiatedAdjustmentTotalCentavos,
      priceNegotiated: agreement.priceNegotiated,
      statutoryDiscountTotalCentavos: agreement.statutoryDiscountTotalCentavos,
      statutoryDiscountApplied: agreement.statutoryDiscountApplied,
      finalTotalCentavos: agreement.finalTotalCentavos,
      vatSummary: agreement.vatSummary,
      ...(zeroRateRequest ? { zeroRateApproval: {
        requestId: zeroRateRequestId,
        approvedByUid: zeroRateRequest.reviewedByUid,
        approvedAt: zeroRateRequest.reviewedAt,
        reason: zeroRateRequest.reason,
      } } : {}),
      // ---- allocation (backorder-aware; see allocation.js) ----
      allocationVersion: ALLOCATION_VERSION_BACKORDER,
      // The reservation document is active (possibly still empty).
      allocationStatus: "reserved",
      allocationState: allocationSummary.allocationState,
      allocationOpen: true,
      backorderedProductKeys: allocationSummary.backorderedProductKeys,
      allocationCreatedAtMillis: now.getTime(),
      allocationPriorityKey: allocationPriorityKey(
        {
          priority: payload?.priority === "Urgent" ? "Urgent" : "Standard",
          requestedDeliveryDate,
          allocationCreatedAtMillis: now.getTime(),
        },
        orderRef.id
      ),
      reservedAt: FieldValue.serverTimestamp(),
      reservedByUid: uid,
      assignedRiderId: null,
      assignedRiderName: null,
      createdByRole: "sales_rep",
      createdByUid: uid,
      createdAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    };
    // ---- history: READ phase (orderHistory.js), still before any write ----
    // The Order Confirmation Receipt — the order exactly as accepted — and the
    // first ledger entry. Both are create-only: an existing identical record is
    // left as it is, a different one aborts this transaction (integrity
    // conflict), and the order cannot commit without them.
    const preparedReceipt = await prepareReceipt(tx, {
      db,
      orderId: orderRef.id,
      receipt: buildOrderReceipt({
        orderId: orderRef.id,
        orderNumber,
        requestId,
        uid,
        user: userData,
        email,
        orderFields: orderData,
        items: orderItems,
        FieldValue,
      }),
    });
    const preparedHistory = await prepareEvents(tx, {
      db,
      events: [orderPlacedEvent({
        orderId: orderRef.id,
        order: orderData,
        actor: { actorUid: uid, actorRole: "salesrep" },
      })],
    });

    // ---- writes (continued) ----
    tx.set(orderRef, orderData);
    if (zeroRateRef) tx.update(zeroRateRef, {
      status: "used", consumedByOrderId: orderRef.id,
      consumedAt: FieldValue.serverTimestamp(),
    });
    // Each quoted batch is now referenced by an order line, so it can never be
    // voided (allocation.usageMark). Once per batch; later quotes write nothing.
    const marked = new Set();
    invSnaps.forEach((snap) => {
      if (marked.has(snap.id)) return;
      marked.add(snap.id);
      const mark = usageMark(snap.data(), FieldValue, "order_quote");
      if (Object.keys(mark).length > 0) tx.update(snap.ref, mark);
    });
    createPreparedReceipt(tx, preparedReceipt);
    createPreparedEvents(tx, { FieldValue, prepared: preparedHistory });
    // The pricing audits, in this same transaction — so an order exists with
    // its audit records or not at all. Two SEPARATE immutable records: one per
    // negotiated line (orderPriceAdjustments) and one per statutory-discounted
    // line (orderStatutoryDiscounts); a line with both has one of each. Actor
    // and time are the server's (verified uid, serverTimestamp); the ids are
    // deterministic and `create` refuses to overwrite.
    orderItems.forEach((line, lineIndex) => {
      const audit = { orderId: orderRef.id, orderNumber, lineIndex, line, uid, requestId, FieldValue };
      if (line.priceNegotiated) {
        tx.create(
          db.collection(PRICE_ADJUSTMENTS).doc(priceAdjustmentAuditId(orderRef.id, lineIndex)),
          priceAdjustmentAuditRecord(audit)
        );
      }
      if (line.statutoryDiscountCentavos > 0) {
        tx.create(
          db.collection(STATUTORY_DISCOUNTS).doc(statutoryDiscountAuditId(orderRef.id, lineIndex)),
          statutoryDiscountAuditRecord(audit)
        );
      }
    });
    // The initial-allocation outbox marker: the order's first allocation pass
    // runs after this commit, and whoever completes it records the outcome —
    // the callable below, or the materializeOrderHistory trigger if the call
    // stops first (orderHistoryOutbox.js). Never left permanently unrecorded.
    tx.create(
      db.collection(OUTBOX).doc(orderRef.id),
      initialHistoryMarker({
        orderId: orderRef.id,
        orderNumber,
        medRepUid: uid,
        productKeys: allocationSummary.backorderedProductKeys,
        FieldValue,
      })
    );

    // Empty until the allocation engine reserves: one slice per (line, batch).
    tx.set(db.collection(RESERVATIONS).doc(orderRef.id), {
      orderId: orderRef.id,
      allocationVersion: ALLOCATION_VERSION_BACKORDER,
      status: "reserved",
      items: [],
      inventoryIds: [],
      createdAt: FieldValue.serverTimestamp(),
      createdByUid: uid,
    });

    tx.set(keyRef, {
      uid,
      fingerprint,
      fingerprintVersion: 3,
      orderId: orderRef.id,
      orderNumber,
      createdAt: FieldValue.serverTimestamp(),
    });

    // The prices the SERVER wrote, returned so the confirmation screen shows
    // what was actually recorded rather than what the client asked for. The two
    // agree by construction — a difference would have been refused above — but
    // displaying the server's copy means the screen cannot drift from the
    // document even if that ever stops being true.
    return {
      orderId: orderRef.id,
      orderNumber,
      replayed: false,
      requestedDeliveryDate,
      requestedArrival,
      productKeys: allocationSummary.backorderedProductKeys,
      destination: destination.response,
      pricing: {
        items: orderItems.map(pricingLineView),
        subtotalCentavos,
        standardSubtotalCentavos: agreement.standardSubtotalCentavos,
        negotiatedAdjustmentTotalCentavos: agreement.negotiatedAdjustmentTotalCentavos,
        priceNegotiated: agreement.priceNegotiated,
        statutoryDiscountTotalCentavos: agreement.statutoryDiscountTotalCentavos,
        finalTotalCentavos: agreement.finalTotalCentavos,
        vatSummary: agreement.vatSummary,
        priceCurrency: PRICE_CURRENCY,
        priceIsVatInclusive: PRICE_IS_VAT_INCLUSIVE,
        pricingVersion: PRICING_VERSION,
      },
    };
  });
}

/**
 * One priced line as the confirmation screen sees it — the same shape for a
 * first call and a replay. An order placed before negotiated pricing reads as
 * "agreed = standard": nothing about it is reinterpreted.
 */
function pricingLineView(i) {
  const standardUnit = i.standardUnitPriceCentavos ?? i.unitPriceCentavos;
  const standardLine = i.standardLineTotalCentavos ?? i.lineTotalCentavos;
  return {
    inventoryId: i.inventoryId ?? null,
    batchId: i.batchId ?? null,
    name: i.name ?? null,
    quantity: i.quantity,
    unitPriceCentavos: i.unitPriceCentavos,
    lineTotalCentavos: i.lineTotalCentavos,
    standardUnitPriceCentavos: standardUnit,
    standardLineTotalCentavos: standardLine,
    agreedUnitPriceCentavos: i.agreedUnitPriceCentavos ?? i.unitPriceCentavos,
    negotiatedGrossCentavos: i.negotiatedGrossCentavos ?? i.lineTotalCentavos,
    negotiatedAdjustmentCentavos: i.negotiatedAdjustmentCentavos ?? 0,
    priceNegotiated: i.priceNegotiated === true,
    negotiationReason: i.negotiationReason ?? null,
    statutoryDiscountType: i.statutoryDiscountType ?? null,
    statutoryDiscountCentavos: i.statutoryDiscountCentavos ?? 0,
    finalLineTotalCentavos: i.finalLineTotalCentavos ?? i.lineTotalCentavos,
    lineVatCentavos: i.lineVatCentavos ?? null,
    vatClassification: i.vatClassification ?? null,
  };
}

/**
 * The pricing block of an already-committed order, for a replayed create.
 *
 * Returns null rather than a zeroed shape when the order cannot be read: a
 * confirmation screen must show nothing rather than ₱0.00, which would read as
 * a real price.
 */
function pricingFromOrder(order) {
  if (!order || order.pricingVersion !== PRICING_VERSION) return null;
  const items = Array.isArray(order.items) ? order.items : [];
  return {
    items: items.map(pricingLineView),
    subtotalCentavos: order.subtotalCentavos,
    standardSubtotalCentavos: order.standardSubtotalCentavos ?? order.subtotalCentavos,
    negotiatedAdjustmentTotalCentavos: order.negotiatedAdjustmentTotalCentavos ?? 0,
    priceNegotiated: order.priceNegotiated === true,
    statutoryDiscountTotalCentavos: order.statutoryDiscountTotalCentavos ?? 0,
    finalTotalCentavos: order.finalTotalCentavos ?? order.subtotalCentavos,
    vatSummary: order.vatSummary ?? null,
    priceCurrency: order.priceCurrency ?? PRICE_CURRENCY,
    // The order's own recorded convention — a replay never re-labels it.
    priceIsVatInclusive: readPriceConvention(order.priceIsVatInclusive),
    pricingVersion: PRICING_VERSION,
  };
}

/**
 * The destination block of an already-committed order, for an idempotent
 * replay. Returning null for a legacy or unreadable order is deliberate: the
 * client must never invent a destination from its previous selection after the
 * server has reported that an order already exists.
 */
function destinationFromOrder(order) {
  if (!order || order.destinationVersion !== DESTINATION_VERSION) return null;

  return {
    doctorId: order.doctorId ?? null,
    doctorName: order.doctorName ?? null,
    doctorAddressId: order.doctorAddressId ?? null,
    type: order.destinationType ?? null,
    name: order.destinationName ?? null,
    displayName: order.clinicName ?? null,
    address: order.deliveryAddress ?? order.clinicAddress ?? null,
    areaId: order.destinationAreaId ?? null,
    area: order.destinationArea ?? null,
    latitude: order.destinationLat,
    longitude: order.destinationLng,
    geofenceRadiusM: order.destinationGeofenceRadiusM,
    clinicDocId: order.clinicDocId ?? null,
    ...(order.clinicId ? { clinicId: order.clinicId } : {}),
  };
}

/**
 * Cancel an order and settle its reservation exactly once.
 *
 * Before the vials are handled (Pending Dispatch, Assigned, or Loading with
 * nothing confirmed as loaded) the reserved units never left the warehouse:
 * they are released and go straight to the next waiting order. Once handled —
 * Loading with the order confirmed as loaded in Cargo Loading, In Transit or
 * Delayed (cancellationReturnsForInspection, decided from the stored order) —
 * they go to return-pending under one return (`<orderId>_cancel`) that an
 * Admin resolves with confirmReturnDisposition: nothing becomes available and
 * nothing is reallocated until then.
 *
 * A legacy order (no allocationVersion) still cancels — its delivery lifecycle
 * is untouched — but moves no stock and gets an explicit reconciliation marker
 * rather than an invented allocation.
 */
async function cancelOrderWithInventoryRelease({ db, FieldValue, uid, email = null, orderId, reason, now = new Date() }) {
  const result = await cancelOrderTransaction({ db, FieldValue, uid, email, orderId, reason });
  const { releasedProductKeys = [], actorRole, ...response } = result;
  // Released stock goes straight to the next waiting order, by priority.
  let reallocated = [];
  if (releasedProductKeys.length > 0) {
    try {
      reallocated = await allocateProducts({
        db,
        FieldValue,
        productKeys: releasedProductKeys,
        now,
        source: { operation: "cancelOrderWithInventoryRelease", triggeredBy: { uid, role: actorRole } },
      });
    } catch (error) {
      console.error("cancelOrderWithInventoryRelease: reallocation deferred", { orderId, code: error?.code ?? null });
    }
  }
  return { ...response, reallocated: reallocated.flatMap((r) => r.allocations) };
}

async function cancelOrderTransaction({ db, FieldValue, uid, email, orderId, reason }) {
  if (typeof uid !== "string" || !uid || uid.includes("/")) {
    throw new PolicyError("unauthenticated", "Please sign in before cancelling an order.");
  }
  if (typeof orderId !== "string" || orderId.trim() === "" || orderId.includes("/")) {
    throw new PolicyError("invalid-payload", "That order could not be identified.");
  }
  const cancelReason = validateReason(reason, "reason for cancelling");

  const orderRef = db.collection(ORDERS).doc(orderId);
  const reservationRef = db.collection(RESERVATIONS).doc(orderId);

  return db.runTransaction(async (tx) => {
    // Read approval/role in this transaction too: revocation races must retry.
    const userSnap = await tx.get(db.collection(USERS).doc(uid));
    const userData = userSnap.exists ? userSnap.data() : null;
    const actorRole = typeof userData?.role === "string" ? userData.role.trim().toLowerCase() : "";
    if (!userData) throw new PolicyError("profile-missing", "Your account profile could not be found.");
    if (!["admin", "salesrep", "dispatcher"].includes(actorRole)) {
      throw new PolicyError("wrong-role", "Your account is not allowed to cancel orders.");
    }
    requireRole(userData, actorRole);
    const orderSnap = await tx.get(orderRef);
    if (!orderSnap.exists) {
      throw new PolicyError("order-not-found", "That order no longer exists.");
    }
    const order = orderSnap.data();
    // Ownership is the creation transaction's field, never an email or payload.
    // Check BEFORE replay so another Med Rep cannot probe a cancelled order.
    if (actorRole === "salesrep" && order.createdByUid !== uid) {
      throw new PolicyError("not-order-owner", "You can only cancel orders you placed.");
    }
    const reservationSnap = await tx.get(reservationRef);
    const reservation = reservationSnap.exists ? reservationSnap.data() : null;

    // Idempotent replay: already cancelled AND already settled means the first
    // call succeeded. Return it without releasing a second time.
    if (order.status === "cancelled") {
      if (actorRole !== "dispatcher" && (order.cancellationScope !== "pre_departure" ||
          reservation?.status !== "released" || reservation.settlementType !== "cancelled")) {
        throw new PolicyError("cancellation-not-eligible", "This order is already closed. Refresh its details before continuing.");
      }
      // `returned`: a failed delivery whose units were already in
      // return-pending when it was cancelled — that cancel moved no stock, so
      // a retry has nothing to do either.
      if (!reservation || reservation.status === "released" || reservation.status === "returned") {
        return { orderId, status: "cancelled", released: false, replayed: true };
      }
      throw new PolicyError(
        "reservation-already-settled",
        "This order is cancelled but its stock was already settled differently."
      );
    }

    if (actorRole !== "dispatcher") {
      if (!potentiallyCancellable(order) || reservation?.status !== "reserved" || reservation.orderId !== orderId ||
          !Array.isArray(reservation.items) || reservation.items.some((item) =>
            typeof item?.inventoryId !== "string" || !item.inventoryId || item.inventoryId.includes("/") ||
            !Number.isSafeInteger(item.quantity) || item.quantity <= 0)) {
        throw new PolicyError("cancellation-not-eligible",
          "This order cannot be cancelled here. Loading, departure or stock custody is already recorded, or needs review. Contact the Dispatcher or Admin.");
      }
      // A forming trip is the only trustworthy pre-departure assignment. Read
      // it alongside the order so Finalize Dispatch conflicts with this cancel.
      if (order.dispatchTripId) {
        const tripSnap = await tx.get(db.collection("riderTrips").doc(order.dispatchTripId));
        const trip = tripSnap.exists ? tripSnap.data() : null;
        if (!trip || trip.status !== "forming" || trip.riderUid !== order.assignedRiderId ||
            !Array.isArray(trip.orderIds) || !trip.orderIds.includes(orderId) ||
            trip.departedAt != null || trip.departedByUid != null) {
          throw new PolicyError("cancellation-not-eligible", "This rider's trip has departed or needs review. Refresh the order and contact the Dispatcher.");
        }
      }
    }

    if (!CANCELLABLE_FROM.includes(order.status)) {
      throw new PolicyError(
        "invalid-status-transition",
        "This order can no longer be cancelled."
      );
    }

    const legacy = isLegacyOrder(order);
    const settlements = [];
    const releasedProductKeys = new Set();
    // A failed delivery whose units already went to return-pending holds no
    // reservation: cancelling it moves no stock (the return is resolved by an
    // admin disposition, not here).
    let alreadyReturned = !legacy && reservation?.status === "returned";

    // A failed delivery whose units are STILL reserved goes through the same
    // return-pending settlement as every failure: the vials went out with a
    // rider and came back unchecked, so they are never released straight to
    // available. Version 2: reported by an older Rider build before the
    // compatibility trigger settled it. Version 1: failed under the old design,
    // which kept a failure's stock reserved — nothing proves those vials are
    // back on the shelf, so they are inspected like any other return.
    let failureSettlement = null;
    if (
      !legacy &&
      order.status === "delivery_failed" &&
      reservation?.status === "reserved"
    ) {
      failureSettlement = await settleFailureReturn(tx, {
        db,
        FieldValue,
        orderId,
        order,
        reservationRef,
        reservation,
        reason: order.deliveryFailureReason ?? null,
        reportedByUid: order.deliveryFailedByUid ?? null,
        sourceOperation: "cancelOrderWithInventoryRelease",
      });
      alreadyReturned = true;
    }

    // Cancelled once the vials were handled — confirmed loaded, or with the
    // rider: their units go to return-pending through the same settlement as a
    // failed delivery (one return, Admin check, never straight back to
    // available). Decided from the order as read in THIS transaction, so a
    // concurrent Finalize Dispatch, completion or failure report (each its own
    // transaction on the same order) cannot make the units settle twice.
    let dispatchedSettlement = null;
    if (
      !legacy &&
      !alreadyReturned &&
      cancellationReturnsForInspection(order) &&
      reservation?.status === "reserved"
    ) {
      dispatchedSettlement = await settleFailureReturn(tx, {
        db,
        FieldValue,
        orderId,
        order,
        reservationRef,
        reservation,
        reason: cancelReason,
        reportedByUid: uid,
        sourceOperation: "cancelOrderWithInventoryRelease",
        kind: RETURN_SOURCES.CANCELLED_AFTER_DISPATCH,
      });
      alreadyReturned = dispatchedSettlement.settled;
    }

    if (!legacy && !alreadyReturned) {
      if (!reservation) {
        throw new PolicyError(
          "reservation-not-found",
          "This order's stock reservation is missing and needs admin review."
        );
      }
      if (reservation.status !== "reserved") {
        throw new PolicyError(
          "reservation-already-settled",
          reservation.status === "consumed"
            ? "This order's stock was already consumed by a delivery."
            : "This order's stock was already released."
        );
      }
      // One counter update per batch, however many slices it holds.
      const perBatch = [...unitsByBatch(reservation.items)];
      const refs = perBatch.map(([inventoryId]) => db.collection(INVENTORY).doc(inventoryId));
      const snaps = [];
      for (const ref of refs) snaps.push(await tx.get(ref));
      perBatch.forEach(([inventoryId, quantity], index) => {
        const data = snaps[index].exists ? snaps[index].data() : null;
        if (data && typeof data.vaccineId === "string" && data.vaccineId) releasedProductKeys.add(data.vaccineId);
        settlements.push({
          ref: refs[index],
          update: settleBatch({ inventoryId, data, quantity, mode: "release" }),
        });
      });
    }
    // History, READ phase: the release (or withdrawn backorder), create-only.
    // A retried cancel replays above and never reaches this.
    const preparedHistory = !legacy && !alreadyReturned
      ? await prepareEvents(tx, { db, events: [cancellationEvent({ orderId, order, reservationItems: reservation.items, uid, actorRole })] })
      : [];

    // ---- writes ----
    for (const s of settlements) tx.update(s.ref, s.update);

    const orderUpdate = {
      status: "cancelled",
      cancelReason,
      cancelledAt: FieldValue.serverTimestamp(),
      cancelledByUid: uid,
      cancelledByRole: actorRole,
      cancelledByName: typeof userData.name === "string" && userData.name.trim()
        ? userData.name.trim()
        : (typeof userData.fullName === "string" && userData.fullName.trim()
          ? userData.fullName.trim()
          : (typeof userData.displayName === "string" && userData.displayName.trim() ? userData.displayName.trim() : null)),
      cancelledFromStatus: order.status,
      cancellationScope: actorRole === "dispatcher" ? "dispatcher" : "pre_departure",
      statusUpdatedAt: FieldValue.serverTimestamp(),
      statusUpdatedByUid: uid,
      statusUpdatedByRole: actorRole,
      // Written with the uid, so Activity never shows the previous writer
      // (see attribution.js).
      statusUpdatedByEmail: statusUpdatedByEmailValue(email, FieldValue),
      updatedAt: FieldValue.serverTimestamp(),
    };
    if (legacy) {
      // Explicit, non-fabricated: we are recording that this order's stock
      // effect is UNKNOWN, not asserting anything about which batch it used.
      orderUpdate.inventoryReconciliation = "legacy-unallocated";
    } else if (alreadyReturned) {
      orderUpdate.allocationOpen = false;
      orderUpdate.backorderedProductKeys = [];
      if (failureSettlement?.settled) {
        orderUpdate.failureCount = failureSettlement.orderFields.failureCount;
        orderUpdate.allocationStatus = "returned";
        orderUpdate.pendingReturnId = failureSettlement.returnId;
      }
      if (dispatchedSettlement?.settled) {
        // Nothing reserved and nothing awaited any more (items, queue fields),
        // and the return that now holds the units. Who and when are on the
        // reservation (settledAt/settledByUid) and the return (reportedAt/By).
        Object.assign(orderUpdate, dispatchedSettlement.orderFields);
      }
    } else {
      orderUpdate.allocationStatus = "released";
      orderUpdate.releasedAt = FieldValue.serverTimestamp();
      orderUpdate.releasedByUid = uid;
      if (order.allocationVersion === ALLOCATION_VERSION_BACKORDER) {
        // Out of the queue for good; nothing reserved any more.
        orderUpdate.allocationOpen = false;
        orderUpdate.backorderedProductKeys = [];
        orderUpdate.items = (Array.isArray(order.items) ? order.items : []).map((l) => ({
          ...l,
          reservedQuantity: 0,
          backorderedQuantity: 0,
        }));
      }
      tx.update(reservationRef, {
        status: "released",
        settledAt: FieldValue.serverTimestamp(),
        settledByUid: uid,
        settlementType: "cancelled",
      });
      // Released units (and any backorder no longer awaited), recorded once.
      createPreparedEvents(tx, { FieldValue, prepared: preparedHistory });
    }
    tx.update(orderRef, orderUpdate);

    return {
      orderId,
      status: "cancelled",
      released: !legacy && !alreadyReturned,
      // Vials held by the rider now wait in this return for an Admin check.
      returnedForCheck: dispatchedSettlement?.settled === true,
      returnId: dispatchedSettlement?.settled ? dispatchedSettlement.returnId : null,
      replayed: false,
      legacy,
      releasedProductKeys: [...releasedProductKeys],
      actorRole,
    };
  });
}

const NOT_COMPLETABLE_MESSAGE = "This delivery is no longer assigned to you or cannot be completed.";

/**
 * Preflight for "Submit Proof & Complete Delivery": is the authenticated,
 * assigned Rider inside this order's delivery geofence right now? Called
 * before any evidence upload, so a Rider outside the area uploads nothing.
 *
 * Early feedback only — markOrderDeliveredWithInventoryConsumption repeats
 * the same decision inside its own transaction. Reads only; writes nothing.
 * Returns { eligible, distanceM, radiusM, locationAgeSeconds, accuracyM } or
 * throws a stable domain error (deliveryGeofence.GEOFENCE_CODES, or
 * not-assigned-rider / invalid-status-transition / order-not-found).
 */
async function validateDeliveryCompletionGeofence({ db, uid, orderId, payload = null, now = new Date() }) {
  const userData = await loadUser(db, uid);
  requireRole(userData, "rider");
  assertOnlyOrderIdPayload(payload);
  if (typeof orderId !== "string" || orderId.trim() === "" || orderId.includes("/")) {
    throw new PolicyError("invalid-payload", "That delivery could not be identified.");
  }
  const [orderSnap, locationSnap] = await Promise.all([
    db.collection(ORDERS).doc(orderId).get(),
    db.collection(RIDER_LOCATIONS).doc(uid).get(),
  ]);
  if (!orderSnap.exists) throw new PolicyError("order-not-found", "That delivery no longer exists.");
  const order = orderSnap.data();
  if (order.assignedRiderId !== uid) throw new PolicyError("not-assigned-rider", NOT_COMPLETABLE_MESSAGE);
  if (order.status === "delayed") throw new PolicyError("delivery-delayed", DELAYED_NOT_COMPLETABLE_MESSAGE);
  if (!DELIVERABLE_FROM.includes(order.status)) throw new PolicyError("invalid-status-transition", NOT_COMPLETABLE_MESSAGE);
  return evaluateDeliveryGeofence({
    order,
    location: locationSnap.exists ? locationSnap.data() : null,
    uid,
    nowMs: now.getTime(),
  });
}

/**
 * Complete a delivery and consume its reservation exactly once.
 *
 * Requires, in this transaction: the caller is the order's current assigned
 * Rider; the order is IN TRANSIT (a Delayed order must be resumed first); both
 * evidence photos are recorded by that Rider; and the Rider's latest trusted
 * location is inside the order's delivery geofence (deliveryGeofence.js).
 * Status, assignment and location are all re-read here, so a change made while
 * the photos were uploading is still refused. Any refusal writes nothing — no
 * status, no inventory, no reservation, no history. Only the order id is
 * accepted from the caller.
 */
async function markOrderDeliveredWithInventoryConsumption({ db, FieldValue, uid, email = null, orderId, payload = null, now = new Date() }) {
  const userData = await loadUser(db, uid);
  requireRole(userData, "rider");
  assertOnlyOrderIdPayload(payload);
  if (typeof orderId !== "string" || orderId.trim() === "" || orderId.includes("/")) {
    throw new PolicyError("invalid-payload", "That delivery could not be identified.");
  }

  return completeDelivery({
    db,
    FieldValue,
    orderId,
    riderUid: uid,
    actorUid: uid,
    actorEmail: email,
    now,
    // Clinic delivery geofence — the authoritative check (the app's preflight
    // is only early feedback). The Rider's location is read IN this
    // transaction: moving out, going stale, stopping tracking or being
    // reassigned after the preflight still refuses here, before any write.
    // An already-delivered replay returned before this, so retries stay idempotent.
    verifyLocation: async (tx, order) => {
      const locationSnap = await tx.get(db.collection(RIDER_LOCATIONS).doc(uid));
      evaluateDeliveryGeofence({
        order,
        location: locationSnap.exists ? locationSnap.data() : null,
        uid,
        nowMs: now.getTime(),
      });
      return { orderFields: {} };
    },
  });
}

/**
 * The completion transaction shared by every path that may close a delivery:
 * the live one above, and the offline record (offlineCompletionOps.js — the
 * Rider's own record, or a Dispatcher's approval of one).
 *
 * [riderUid] is the Rider who carried it: the order must be assigned to them
 * and both photos recorded by them. [actorUid]/[actorEmail] is who closes it
 * (the Rider, or the approving Dispatcher) — the status attribution.
 *
 * [verifyLocation](tx, order) runs after the status and evidence checks and
 * before any other read. It either throws (nothing is written), returns
 * { orderFields } to complete (extra fields stamped on the order — it must not
 * write), or returns { stop: result } after writing its own outcome instead
 * (an offline record sent for review) — then nothing else is read or written.
 */
async function completeDelivery({ db, FieldValue, orderId, riderUid, actorUid, actorEmail = null, now, verifyLocation }) {
  const uid = riderUid;
  const orderRef = db.collection(ORDERS).doc(orderId);
  const reservationRef = db.collection(RESERVATIONS).doc(orderId);

  return db.runTransaction(async (tx) => {
    const orderSnap = await tx.get(orderRef);
    if (!orderSnap.exists) {
      throw new PolicyError("order-not-found", "That delivery no longer exists.");
    }
    const order = orderSnap.data();
    // Identity is the Auth uid compared in full against the order's CURRENT
    // assigned rider. No employee id, name or fragment is accepted anywhere.
    if (order.assignedRiderId !== uid) {
      throw new PolicyError("not-assigned-rider", "This delivery is not assigned to you.");
    }

    const reservationSnap = await tx.get(reservationRef);
    const reservation = reservationSnap.exists ? reservationSnap.data() : null;

    if (order.status === "delivered") {
      if (!reservation || reservation.status === "consumed") {
        return { orderId, status: "delivered", consumed: false, replayed: true };
      }
      throw new PolicyError(
        "reservation-already-settled",
        "This delivery is complete but its stock was already settled differently."
      );
    }

    if (order.status === "delayed") {
      throw new PolicyError("delivery-delayed", DELAYED_NOT_COMPLETABLE_MESSAGE);
    }
    if (!DELIVERABLE_FROM.includes(order.status)) {
      throw new PolicyError(
        "invalid-status-transition",
        "This delivery cannot be completed from its current status."
      );
    }

    // Both evidence photos must be RECORDED on the order (not merely present in
    // Storage) by this rider before the delivery closes. Checked after the
    // already-delivered replay above, so a repeated call stays idempotent.
    const evidence = deliveryEvidenceProblem(order, orderId, uid);
    if (evidence) throw new PolicyError(evidence.code, evidence.message);

    const verified = await verifyLocation(tx, order);
    if (verified?.stop) return verified.stop;

    const legacy = isLegacyOrder(order);
    const settlements = [];

    if (!legacy) {
      if (!reservation) {
        throw new PolicyError(
          "reservation-not-found",
          "This delivery's stock reservation is missing and needs admin review."
        );
      }
      if (reservation.status !== "reserved") {
        throw new PolicyError(
          "reservation-already-settled",
          reservation.status === "released"
            ? "This order's stock was already released by a cancellation."
            : "This order's stock was already consumed."
        );
      }
      if (order.allocationVersion === ALLOCATION_VERSION_BACKORDER) {
        // Never deliver what was never fully reserved, and consume exactly the
        // reserved slices — their total must equal what was ordered.
        const requested = (Array.isArray(order.items) ? order.items : []).reduce((s, l) => s + (l.quantity || 0), 0);
        const reservedTotal = [...unitsByBatch(reservation.items).values()].reduce((s, q) => s + q, 0);
        if (order.allocationState !== "fully_reserved" || reservedTotal !== requested) {
          throw new PolicyError(
            "order-not-fully-reserved",
            "This delivery's stock is not fully reserved and needs dispatcher review."
          );
        }
      }
      // One counter update per batch, however many slices it holds.
      const perBatch = [...unitsByBatch(reservation.items)];
      const refs = perBatch.map(([inventoryId]) => db.collection(INVENTORY).doc(inventoryId));
      const snaps = [];
      for (const ref of refs) snaps.push(await tx.get(ref));
      // A batch can expire while the order is out (a delivery that ran past
      // midnight, a corrected expiry): an expired vial is never recorded as
      // delivered.
      assertBatchesCover(
        perBatch.map(([inventoryId], index) => ({ id: inventoryId, data: snaps[index].exists ? snaps[index].data() : null })),
        usableThrough(null, now),
        { action: "Do not hand it over — report a delivery failure so the stock comes back for checking." }
      );
      perBatch.forEach(([inventoryId, quantity], index) => {
        settlements.push({
          ref: refs[index],
          update: settleBatch({
            inventoryId,
            data: snaps[index].exists ? snaps[index].data() : null,
            quantity,
            mode: "consume",
          }),
        });
      });
    }
    // History, READ phase: the consumption, create-only. A retried completion
    // replays above and never reaches this.
    const preparedHistory = !legacy
      ? await prepareEvents(tx, { db, events: [consumptionEvent({ orderId, order, reservationItems: reservation.items, uid: actorUid })] })
      : [];

    // ---- writes ----
    for (const s of settlements) tx.update(s.ref, s.update);

    const orderUpdate = {
      status: "delivered",
      deliveredAt: FieldValue.serverTimestamp(),
      statusUpdatedAt: FieldValue.serverTimestamp(),
      statusUpdatedByUid: actorUid,
      // The status-attribution trio is written TOGETHER. Writing only the uid
      // left the previous writer's email (the dispatcher who dispatched it) on
      // the order, so Admin's Activity panel showed "Updated by <dispatcher>"
      // for a delivery the rider completed. With no email on the rider's
      // token, the stale one is removed rather than left to mislead.
      statusUpdatedByEmail: statusUpdatedByEmailValue(actorEmail, FieldValue),
      updatedAt: FieldValue.serverTimestamp(),
      ...(verified?.orderFields ?? {}),
    };
    if (legacy) {
      orderUpdate.inventoryReconciliation = "legacy-unallocated";
    } else {
      orderUpdate.allocationStatus = "consumed";
      orderUpdate.consumedAt = FieldValue.serverTimestamp();
      orderUpdate.consumedByUid = actorUid;
      if (order.allocationVersion === ALLOCATION_VERSION_BACKORDER) {
        // Delivered: out of the allocation queue for good.
        orderUpdate.allocationOpen = false;
        orderUpdate.backorderedProductKeys = [];
      }
      tx.update(reservationRef, {
        status: "consumed",
        settledAt: FieldValue.serverTimestamp(),
        settledByUid: actorUid,
        settlementType: "delivered",
      });
      // Consumption recorded once: a retried completion replays above.
      createPreparedEvents(tx, { FieldValue, prepared: preparedHistory });
    }
    tx.update(orderRef, orderUpdate);

    return { orderId, status: "delivered", consumed: !legacy, replayed: false, legacy };
  });
}

module.exports = {
  createOrderWithReservation,
  cancelOrderWithInventoryRelease,
  markOrderDeliveredWithInventoryConsumption,
  completeDelivery,
  validateDeliveryCompletionGeofence,
  requireRole,
  loadUser,
  // The creation transaction alone — exactly what is committed if the callable
  // stops right after it. Exported for the failure-injection tests.
  createOrderTransaction,
  COLLECTIONS: { ORDERS, INVENTORY, RESERVATIONS, REQUEST_KEYS, USERS },
};
