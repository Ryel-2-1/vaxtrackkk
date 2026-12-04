"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const P = require("../src/policy");

const NOW = new Date("2026-09-06T02:00:00.000Z"); // 10:00 in Manila

/** ₱1,250.00 per vial, VAT-exclusive — the price every fixture agrees on. */
const PRICE = 125000;
const DESTINATION_IDS = {
  doctorId: "doctor-1",
  doctorAddressId: "home",
};

const batch = (over = {}) => ({
  quantity: 100,
  reservedQuantity: 10,
  sellingPriceCentavos: PRICE,
  // Priced under the current rule (the convention every new price is stamped with).
  priceIsVatInclusive: true,
  status: "OK",
  expiryDate: "2027-12-31",
  batchId: "MOD-STG-001",
  vaccineName: "Moderna COVID-19 Vaccine",
  vaccineType: "COVID-19",
  manufacturer: "Moderna",
  ...over,
});

const evaluate = (over = {}, requested = 5, expected = PRICE) =>
  P.evaluateBatch({
    inventoryId: "inv1",
    data: batch(over),
    requested,
    expectedUnitPriceCentavos: expected,
    now: NOW,
  });

const codeOf = (fn) => {
  try {
    fn();
    return null;
  } catch (e) {
    return e.code;
  }
};

test("expiry uses a date-only Manila cutoff", async (t) => {
  await t.test("a batch is usable through the whole of its expiry date", () => {
    // 2026-09-06T02:00Z is already 2026-09-06 in Manila (UTC+8).
    assert.equal(P.manilaDateString(NOW), "2026-09-06");
    assert.equal(P.isExpired("2026-09-06", NOW), false);
    assert.equal(P.isExpired("2026-09-05", NOW), true);
    assert.equal(P.isExpired("2026-09-07", NOW), false);
  });

  await t.test("late-evening UTC is already tomorrow in Manila", () => {
    // 2026-09-05T17:00Z == 2026-09-06 01:00 in Manila. A UTC-based cutoff
    // would still call it the 5th and keep an expired batch orderable.
    const evening = new Date("2026-09-05T17:00:00.000Z");
    assert.equal(P.manilaDateString(evening), "2026-09-06");
    assert.equal(P.isExpired("2026-09-05", evening), true);
  });

  await t.test("only a real ISO calendar date is accepted", () => {
    for (const bad of ["", "2026-13-01", "2026-02-31", "06/09/2026", "2026-9-6", null, 20260906]) {
      assert.equal(P.isoDateOnly(bad), null, String(bad));
    }
    assert.equal(P.isoDateOnly("2026-09-06"), "2026-09-06");
  });
});

test("stock figures must be Firestore integers", async (t) => {
  await t.test("a legacy STRING quantity is refused, never coerced", () => {
    // The three staging batches hold "120"/"35"/"80". Coercing them would make
    // the migration invisible and let the wrong stored type survive forever.
    assert.deepEqual(P.readStockInteger("120"), { ok: false, reason: "legacy-string" });
    assert.equal(codeOf(() => evaluate({ quantity: "120" })), "inventory-migration-required");
  });

  await t.test("non-integer and negative stock is refused", () => {
    for (const q of [1.5, -1, NaN, Infinity, null, undefined, {}, []]) {
      assert.equal(P.readStockInteger(q).ok, false, String(q));
    }
    assert.equal(P.readStockInteger(0).ok, true);
  });

  await t.test("absent reservedQuantity means zero; invalid does not", () => {
    assert.deepEqual(P.readReservedQuantity(undefined), { ok: true, value: 0 });
    assert.deepEqual(P.readReservedQuantity(null), { ok: true, value: 0 });
    assert.equal(P.readReservedQuantity("0").ok, false);
    assert.equal(P.readReservedQuantity(-1).ok, false);
    assert.equal(codeOf(() => evaluate({ reservedQuantity: "5" })), "inventory-invalid-reserved");
  });
});

test("requested quantities", async (t) => {
  await t.test("rejects zero, negative, decimal, string, NaN and undefined", () => {
    for (const q of [0, -1, -0.5, 2.5, "5", NaN, Infinity, undefined, null, true, {}]) {
      assert.equal(P.validateLineQuantity(q).ok, false, JSON.stringify(q));
    }
  });

  await t.test("rejects an oversized quantity distinctly", () => {
    assert.equal(P.validateLineQuantity(P.MAX_LINE_QUANTITY).ok, true);
    assert.equal(P.validateLineQuantity(P.MAX_LINE_QUANTITY + 1).code, "quantity-too-large");
  });
});

test("create payload shape", async (t) => {
  const ok = {
    ...DESTINATION_IDS,
    items: [{ inventoryId: "inv1", quantity: 2, expectedUnitPriceCentavos: PRICE }],
  };

  await t.test("accepts a well-formed payload", () => {
    // An absent agreed price is the reviewed standard, with no reason.
    assert.deepEqual(P.validateCreatePayload(ok), {
      ...DESTINATION_IDS,
      items: [{ inventoryId: "inv1", quantity: 2, expectedUnitPriceCentavos: PRICE, agreedUnitPriceCentavos: PRICE, negotiationReason: null, statutoryDiscountType: null, statutoryDiscountCentavos: 0, eligibilityConfirmed: false }],
    });
  });

  await t.test("lets requestedDeliveryDate through the shape allowlist", () => {
    // Regression: operations.js reads + re-validates this field, but the strict
    // allowlist used to reject the whole order for carrying it, so no order
    // could ever record a requested delivery date. The allowlist only governs
    // which KEYS may appear; whether the value is present and valid is
    // normalizeRequestedDeliveryDate's job (required since scheduled-dispatch
    // hardening).
    assert.doesNotThrow(() =>
      P.validateCreatePayload({ ...ok, requestedDeliveryDate: "2026-09-24" })
    );
    assert.doesNotThrow(() =>
      P.validateCreatePayload({ ...ok, requestedDeliveryDate: null })
    );
  });

  await t.test("rejects duplicate batches rather than combining them", () => {
    // Combining would silently change what the rep asked for; splitting across
    // batches is explicitly out of scope.
    const dup = { ...DESTINATION_IDS, items: [{ inventoryId: "inv1", quantity: 2, expectedUnitPriceCentavos: PRICE }, { inventoryId: "inv1", quantity: 3, expectedUnitPriceCentavos: PRICE }] };
    assert.equal(codeOf(() => P.validateCreatePayload(dup)), "duplicate-inventory-line");
  });

  await t.test("rejects unknown fields instead of ignoring them", () => {
    const sneaky = { ...DESTINATION_IDS, items: [{ inventoryId: "inv1", quantity: 2, expectedUnitPriceCentavos: PRICE, name: "Free Vaccine" }] };
    assert.equal(codeOf(() => P.validateCreatePayload(sneaky)), "unknown-field");
    assert.equal(
      codeOf(() => P.validateCreatePayload({ ...ok, clinicDocId: "caller-controlled" })),
      "unknown-field"
    );
  });

  await t.test("rejects empty, non-array and oversized item lists", () => {
    assert.equal(codeOf(() => P.validateCreatePayload({ ...DESTINATION_IDS, items: [] })), "invalid-payload");
    assert.equal(codeOf(() => P.validateCreatePayload({ ...DESTINATION_IDS, items: "x" })), "invalid-payload");
    assert.equal(codeOf(() => P.validateCreatePayload(null)), "invalid-payload");
    const many = { ...DESTINATION_IDS, items: Array.from({ length: P.MAX_ORDER_LINES + 1 }, (_, i) => ({ inventoryId: `i${i}`, quantity: 1, expectedUnitPriceCentavos: PRICE })) };
    assert.equal(codeOf(() => P.validateCreatePayload(many)), "too-many-lines");
  });

  await t.test("requires stable Doctor and nested destination document ids", () => {
    for (const doctorId of ["", "doctors/other", null]) {
      assert.equal(
        codeOf(() => P.validateCreatePayload({ ...ok, doctorId })),
        "invalid-destination"
      );
    }
    for (const doctorAddressId of ["", "deliveryAddresses/home", null]) {
      assert.equal(
        codeOf(() => P.validateCreatePayload({ ...ok, doctorAddressId })),
        "invalid-destination"
      );
    }
  });

  await t.test("rejects an inventoryId that is a path or blank", () => {
    for (const id of ["", "   ", "a/b", 5, null]) {
      assert.equal(codeOf(() => P.validateCreatePayload({ ...DESTINATION_IDS, items: [{ inventoryId: id, quantity: 1, expectedUnitPriceCentavos: PRICE }] })), "invalid-payload");
    }
  });
});

test("Doctor-first destination snapshot", async (t) => {
  const doctor = { active: true, name: "  Dr. Ana   Reyes  " };
  const area = { active: true, name: "Quezon City" };
  const home = {
    active: true,
    kind: "home",
    addressLine: "12 Rizal Street, Barangay Central",
    areaId: "area-qc",
    area: "Quezon City",
    latitude: 14.6507,
    longitude: 121.1029,
    geofenceRadiusM: 250,
  };

  await t.test("builds Home from authoritative records and compatibility aliases", () => {
    const result = P.buildOrderDestinationSnapshot({
      doctorId: "doctor-1",
      doctorAddressId: "home",
      doctor,
      relationship: home,
      clinic: null,
      area,
    });

    assert.deepEqual(result.response, {
      doctorId: "doctor-1",
      doctorName: "Dr. Ana Reyes",
      doctorAddressId: "home",
      type: "home",
      name: "Home / Doorstep",
      displayName: "Dr. Ana Reyes — Home / Doorstep",
      address: home.addressLine,
      areaId: "area-qc",
      area: "Quezon City",
      latitude: home.latitude,
      longitude: home.longitude,
      geofenceRadiusM: 250,
      clinicDocId: null,
    });
    assert.equal(result.orderFields.deliveryAddress, home.addressLine);
    assert.equal(result.orderFields.clinicAddress, home.addressLine);
    assert.equal(result.orderFields.clinicName, result.response.displayName);
    assert.equal(result.orderFields.destinationVersion, P.DESTINATION_VERSION);
  });

  await t.test("builds a linked Clinic from the clinic master record", () => {
    const clinic = {
      active: true,
      clinicId: "CL-014",
      name: "Northside Clinic",
      location: "45 Mabini Avenue, Quezon City",
      areaId: "area-qc",
      area: "Quezon City",
      locationVerified: true,
      latitude: 14.676,
      longitude: 121.0437,
    };
    const result = P.buildOrderDestinationSnapshot({
      doctorId: "doctor-1",
      doctorAddressId: "clinic-doc-14",
      doctor,
      relationship: { active: true },
      clinic,
      area,
    });

    assert.equal(result.orderFields.doctorAddressId, "clinic-doc-14");
    assert.equal(result.orderFields.clinicDocId, "clinic-doc-14");
    assert.equal(result.orderFields.clinicId, "CL-014");
    assert.equal(result.orderFields.deliveryAddress, clinic.location);
    assert.equal(result.response.type, "clinic");
    assert.equal(result.response.geofenceRadiusM, 300);
  });

  await t.test("fails closed when any live relationship is no longer usable", () => {
    const args = {
      doctorId: "doctor-1",
      doctorAddressId: "home",
      doctor,
      relationship: home,
      clinic: null,
      area,
    };
    assert.equal(
      codeOf(() => P.buildOrderDestinationSnapshot({ ...args, doctor: { ...doctor, active: false } })),
      "doctor-inactive"
    );
    assert.equal(
      codeOf(() => P.buildOrderDestinationSnapshot({ ...args, relationship: { ...home, active: false } })),
      "destination-inactive"
    );
    assert.equal(
      codeOf(() => P.buildOrderDestinationSnapshot({ ...args, area: { ...area, active: false } })),
      "destination-area-inactive"
    );
    assert.equal(
      codeOf(() => P.buildOrderDestinationSnapshot({ ...args, relationship: { ...home, latitude: "14.6" } })),
      "destination-location-invalid"
    );
  });
});

test("batch evaluation", async (t) => {
  await t.test("allows a request within available stock", () => {
    const r = evaluate({}, 90); // 100 on hand - 10 reserved = 90 available
    assert.equal(r.quantity, 90);
    assert.equal(r.nextReservedQuantity, 100);
    assert.equal(r.available, 90);
  });

  await t.test("refuses one unit beyond available and reports the real figure", () => {
    try {
      evaluate({}, 91);
      assert.fail("should refuse");
    } catch (e) {
      assert.equal(e.code, "insufficient-stock");
      assert.equal(e.details.available, 90);
      assert.equal(e.details.requested, 91);
      assert.equal(e.details.batchId, "MOD-STG-001");
    }
  });

  await t.test("refuses missing, expired and unavailable batches", () => {
    assert.equal(
      codeOf(() => P.evaluateBatch({ inventoryId: "x", data: null, requested: 1, now: NOW })),
      "inventory-not-found"
    );
    assert.equal(codeOf(() => evaluate({ expiryDate: "2020-01-01" })), "batch-expired");
    assert.equal(codeOf(() => evaluate({ expiryDate: "2026-09-06" })), "batch-expires-today");
    assert.equal(codeOf(() => evaluate({ expiryDate: "not-a-date" })), "batch-expired");
    for (const status of ["Expired", "Recalled", "quarantine", "", null, 5]) {
      assert.equal(codeOf(() => evaluate({ status })), "batch-unavailable", String(status));
    }
  });

  await t.test("refuses a batch whose reserved figure exceeds its stock", () => {
    assert.equal(
      codeOf(() => evaluate({ quantity: 5, reservedQuantity: 10 })),
      "inventory-invariant-broken"
    );
  });

  await t.test("snapshots identity from the document, not from caller text", () => {
    // A stored `id` field must never become the allocation identity: the
    // document id is passed separately and used verbatim.
    const r = P.evaluateBatch({
      inventoryId: "REAL_DOC_ID",
      data: batch({ id: "ATTACKER_ID", vaccineName: "Moderna COVID-19 Vaccine" }),
      requested: 1,
      expectedUnitPriceCentavos: PRICE,
      now: NOW,
    });
    assert.equal(r.inventoryId, "REAL_DOC_ID");
    assert.equal(r.name, "Moderna COVID-19 Vaccine");
    assert.equal(r.batchId, "MOD-STG-001");
  });
});

/**
 * PRICING NEGATIVE CONTROLS.
 *
 * Every one of these describes a way a caller could have set its own price
 * before this checkpoint, plus the ways a batch's own price can be unusable.
 * The suite exists to fail loudly if the price ever becomes caller-supplied
 * again — a passing "reduced price is refused" test is the only thing standing
 * between the catalog and someone ordering vaccines at ₱0.01.
 */
test("a caller cannot set its own price", async (t) => {
  await t.test("REDUCED — expecting less than the batch costs is refused", () => {
    try {
      evaluate({}, 5, 1); // ₱0.01 against a ₱1,250.00 batch
      assert.fail("should refuse");
    } catch (e) {
      assert.equal(e.code, "price-changed");
      assert.equal(e.details.expectedUnitPriceCentavos, 1);
      assert.equal(e.details.currentUnitPriceCentavos, PRICE);
      assert.equal(e.details.batchId, "MOD-STG-001");
    }
  });

  await t.test("INFLATED — expecting more is refused just as firmly", () => {
    // Not a "safe" direction to wave through. The rep would be buying at a
    // price they were never shown, and only a human can decide about that.
    assert.equal(codeOf(() => evaluate({}, 5, PRICE + 1)), "price-changed");
    assert.equal(codeOf(() => evaluate({}, 5, PRICE * 10)), "price-changed");
  });

  await t.test("NEGATIVE and ZERO expectations never reach a comparison", () => {
    for (const bad of [-1, -125000, 0]) {
      assert.equal(P.validateExpectedPriceCentavos(bad).code, "invalid-expected-price", String(bad));
    }
  });

  await t.test("MALFORMED expectations are refused, never coerced", () => {
    // "125000" must not become 125000: a client sending a string is a client
    // that has drifted, and silently parsing it hides that.
    for (const bad of ["125000", 1250.5, NaN, Infinity, true, {}, [], "₱1,250"]) {
      assert.equal(
        P.validateExpectedPriceCentavos(bad).code,
        "invalid-expected-price",
        JSON.stringify(bad)
      );
    }
    // There is NO business ceiling: a genuinely expensive product is accepted.
    assert.equal(P.validateExpectedPriceCentavos(100000000000).ok, true, "₱1bn is fine");
    assert.equal(
      P.validateExpectedPriceCentavos(Number.MAX_SAFE_INTEGER).ok,
      true,
      "the largest exactly-representable integer is accepted"
    );
    // Only exactness is enforced. 2^53 and 2^53+1 are the same JS value, so a
    // figure past that point is not the figure anyone meant.
    assert.equal(
      P.validateExpectedPriceCentavos(Number.MAX_SAFE_INTEGER + 1).code,
      "invalid-expected-price"
    );
  });

  await t.test("MISSING — an unconfirmed price is not a confirmed one", () => {
    for (const missing of [undefined, null]) {
      assert.equal(P.validateExpectedPriceCentavos(missing).code, "price-not-confirmed");
    }
    // And the payload validator refuses the whole order, so a cart built before
    // pricing cannot slip through by simply omitting the field.
    assert.equal(
      codeOf(() => P.validateCreatePayload({ ...DESTINATION_IDS, items: [{ inventoryId: "inv1", quantity: 1 }] })),
      "price-not-confirmed"
    );
  });

  await t.test("STALE — the price the cart was built at, after a re-price", () => {
    // The rep saw ₱1,250.00; an admin has since moved the batch to ₱1,400.00.
    const repriced = { sellingPriceCentavos: 140000 };
    assert.equal(codeOf(() => evaluate(repriced, 5, PRICE)), "price-changed");
    // ...and the same cart succeeds once it is rebuilt at the new price.
    assert.equal(evaluate(repriced, 5, 140000).unitPriceCentavos, 140000);
  });

  await t.test("`unitPrice` is now an UNKNOWN FIELD, not an ignored one", () => {
    // The old attack surface, closed loudly. A stale client that still believes
    // it sets prices must fail, not appear to succeed at a price it did choose.
    assert.equal(
      codeOf(() =>
        P.validateCreatePayload({
          ...DESTINATION_IDS,
          items: [
            { inventoryId: "inv1", quantity: 1, expectedUnitPriceCentavos: PRICE, unitPrice: 0.01 },
          ],
        })
      ),
      "unknown-field"
    );
  });
});

test("a batch's own price must be usable", async (t) => {
  await t.test("UNPRICED batches cannot be ordered at all", () => {
    for (const missing of [undefined, null]) {
      const e = (() => {
        try {
          evaluate({ sellingPriceCentavos: missing });
          return null;
        } catch (err) {
          return err;
        }
      })();
      assert.equal(e.code, "batch-unpriced");
      assert.equal(e.details.reason, "missing");
    }
  });

  await t.test("a ZERO or NEGATIVE stored price is refused, not treated as free", () => {
    assert.equal(codeOf(() => evaluate({ sellingPriceCentavos: 0 })), "batch-unpriced");
    assert.equal(codeOf(() => evaluate({ sellingPriceCentavos: -1 })), "batch-unpriced");
    assert.deepEqual(P.readSellingPriceCentavos(0), { ok: false, reason: "not-positive" });
  });

  await t.test("a legacy STRING price is refused, exactly like a string quantity", () => {
    assert.deepEqual(P.readSellingPriceCentavos("125000"), { ok: false, reason: "legacy-string" });
    assert.equal(codeOf(() => evaluate({ sellingPriceCentavos: "125000" })), "batch-unpriced");
  });

  await t.test("a non-integer stored price is refused", () => {
    for (const bad of [1250.5, NaN, Infinity, true, {}, []]) {
      assert.equal(P.readSellingPriceCentavos(bad).ok, false, JSON.stringify(bad));
    }
  });

  await t.test("there is NO business ceiling — only an exactness limit", () => {
    // A genuinely expensive product must be sellable. The removed ₱100,000 cap
    // was an invented business rule; nothing approved it.
    assert.deepEqual(P.readSellingPriceCentavos(100000000000), {
      ok: true,
      value: 100000000000,
    });
    assert.deepEqual(P.readSellingPriceCentavos(Number.MAX_SAFE_INTEGER), {
      ok: true,
      value: Number.MAX_SAFE_INTEGER,
    });
    // Past MAX_SAFE_INTEGER the value is no longer distinguishable from its
    // neighbour, so it cannot be recorded honestly.
    assert.deepEqual(P.readSellingPriceCentavos(Number.MAX_SAFE_INTEGER + 1), {
      ok: false,
      reason: "not-safe-integer",
    });
    assert.equal(
      Number.MAX_SAFE_INTEGER + 1,
      Number.MAX_SAFE_INTEGER + 2,
      "the collision this refuses to record"
    );
  });

  await t.test("a line total that leaves the exact range fails, never rounds", () => {
    // With no ceiling this multiplication is the first overflow point, so it
    // carries its own guard rather than relying on bounds that no longer exist.
    assert.equal(
      codeOf(() => evaluate({ sellingPriceCentavos: Number.MAX_SAFE_INTEGER }, 2, Number.MAX_SAFE_INTEGER)),
      "line-total-out-of-range"
    );
    // ...while a large but exact line total still goes through.
    const r = evaluate({ sellingPriceCentavos: 100000000000 }, 90, 100000000000);
    assert.equal(r.lineTotalCentavos, 9000000000000);
  });

  await t.test("price is checked BEFORE stock, so the reason is the real one", () => {
    // An unpriced batch that is also out of stock reports the unpriced problem:
    // it is the one an admin can act on, and "out of stock" would send the rep
    // to wait for a delivery that would not help.
    assert.equal(
      codeOf(() => evaluate({ sellingPriceCentavos: null, quantity: 10, reservedQuantity: 10 })),
      "batch-unpriced"
    );
  });
});

test("server-side money arithmetic", async (t) => {
  await t.test("the line total is computed, never accepted", () => {
    const r = evaluate({}, 7);
    assert.equal(r.unitPriceCentavos, PRICE);
    assert.equal(r.lineTotalCentavos, 7 * PRICE);
  });

  await t.test("subtotals stay exact where peso floats would drift", () => {
    // Three lines at ₱0.10. In peso floats 0.1*3 is 0.30000000000000004, which
    // is exactly the drift the 0.01 invoice tolerance was absorbing.
    const lines = [
      { lineTotalCentavos: 10 },
      { lineTotalCentavos: 10 },
      { lineTotalCentavos: 10 },
    ];
    assert.equal(P.sumLineTotalsCentavos(lines), 30);
    assert.equal(P.centavosToPesos(30), 0.3);
    assert.notEqual(0.1 + 0.1 + 0.1, 0.3); // the reason centavos exist
  });

  await t.test("a total beyond exact integer range fails rather than rounds", () => {
    assert.equal(
      codeOf(() => P.sumLineTotalsCentavos([{ lineTotalCentavos: Number.MAX_SAFE_INTEGER }, { lineTotalCentavos: 2 }])),
      "order-total-out-of-range"
    );
  });

  await t.test("no price ceiling is exported — that was an invented business rule", () => {
    assert.equal(
      P.MAX_UNIT_PRICE_CENTAVOS,
      undefined,
      "a maximum price nobody approved must not exist"
    );
  });

  await t.test("centavos convert to pesos without inventing a fraction", () => {
    assert.equal(P.centavosToPesos(125000), 1250);
    assert.equal(P.centavosToPesos(1999), 19.99);
    assert.equal(P.centavosToPesos(1), 0.01);
  });
});

test("pricing version marks a server-priced order", () => {
  // Same discipline as allocation: the STAMP decides, never the item shape.
  // A legacy order keeps manual invoice pricing and is never back-filled.
  assert.equal(P.hasServerPricing({ pricingVersion: 1 }), true);
  assert.equal(P.hasServerPricing({}), false);
  assert.equal(P.hasServerPricing({ pricingVersion: "1" }), false);
  assert.equal(P.hasServerPricing({ pricingVersion: 0 }), false);
  assert.equal(P.hasServerPricing({ items: [{ unitPriceCentavos: 125000 }] }), false);
});

test("the idempotency fingerprint covers the agreed price", () => {
  // Two submissions of the same batches at different prices are two different
  // orders, and must not be able to share one request id.
  const base = {
    uid: "sr1",
    doctorId: "doctor-1",
    doctorAddressId: "home",
    items: [{ inventoryId: "a", quantity: 1, expectedUnitPriceCentavos: 125000 }],
  };
  const repriced = {
    ...base,
    items: [{ inventoryId: "a", quantity: 1, expectedUnitPriceCentavos: 140000 }],
  };
  assert.notEqual(
    P.canonicalRequestFingerprint(base),
    P.canonicalRequestFingerprint(repriced)
  );
});

test("settlement arithmetic", async (t) => {
  await t.test("release lowers only reservedQuantity", () => {
    const u = P.settleBatch({ inventoryId: "i", data: batch({ reservedQuantity: 10 }), quantity: 4, mode: "release" });
    assert.deepEqual(u, { reservedQuantity: 6 });
  });

  await t.test("consume lowers both, by the same amount", () => {
    const u = P.settleBatch({ inventoryId: "i", data: batch({ quantity: 100, reservedQuantity: 10 }), quantity: 4, mode: "consume" });
    assert.deepEqual(u, { reservedQuantity: 6, quantity: 96 });
  });

  await t.test("never drives a counter negative — it fails instead", () => {
    assert.equal(
      codeOf(() => P.settleBatch({ inventoryId: "i", data: batch({ reservedQuantity: 2 }), quantity: 5, mode: "release" })),
      "inventory-invariant-broken"
    );
    assert.equal(
      codeOf(() => P.settleBatch({ inventoryId: "i", data: batch({ quantity: 3, reservedQuantity: 5 }), quantity: 5, mode: "consume" })),
      "inventory-invariant-broken"
    );
  });
});

test("idempotency fingerprint", async (t) => {
  const base = { uid: "sr1", doctorId: "doctor-1", doctorAddressId: "home", items: [{ inventoryId: "a", quantity: 1 }, { inventoryId: "b", quantity: 2 }] };

  await t.test("is stable regardless of line order", () => {
    const reordered = { ...base, items: [...base.items].reverse() };
    assert.equal(P.canonicalRequestFingerprint(base), P.canonicalRequestFingerprint(reordered));
  });

  await t.test("changes when the order genuinely changes", () => {
    const f = P.canonicalRequestFingerprint(base);
    assert.notEqual(f, P.canonicalRequestFingerprint({ ...base, uid: "sr2" }));
    assert.notEqual(f, P.canonicalRequestFingerprint({ ...base, doctorId: "doctor-2" }));
    assert.notEqual(f, P.canonicalRequestFingerprint({ ...base, doctorAddressId: "clinic-2" }));
    assert.notEqual(f, P.canonicalRequestFingerprint({ ...base, items: [{ inventoryId: "a", quantity: 9 }, { inventoryId: "b", quantity: 2 }] }));
    assert.notEqual(f, P.canonicalRequestFingerprint({ ...base, items: [{ inventoryId: "z", quantity: 1 }, { inventoryId: "b", quantity: 2 }] }));
  });

  await t.test("request ids must be long random tokens", () => {
    assert.equal(codeOf(() => P.validateRequestId("short")), "invalid-request-id");
    assert.equal(codeOf(() => P.validateRequestId("has spaces in it here")), "invalid-request-id");
    assert.equal(codeOf(() => P.validateRequestId(1234567890123456)), "invalid-request-id");
    assert.equal(codeOf(() => P.validateRequestId("a".repeat(65))), "invalid-request-id");
    assert.equal(codeOf(() => P.validateRequestId("has/slash/in/it/here!!")), "invalid-request-id");
    assert.equal(P.validateRequestId("a".repeat(32)), "a".repeat(32));
  });
});

test("legacy detection uses the version stamp only", () => {
  // Never name, SKU, batch text or item shape — those are the guesses this
  // policy exists to forbid.
  assert.equal(P.isLegacyOrder({}), true);
  assert.equal(P.isLegacyOrder({ items: [{ sku: "MOD-STG-001" }] }), true);
  assert.equal(P.isLegacyOrder({ allocationVersion: 0 }), true);
  assert.equal(P.isLegacyOrder({ allocationVersion: "1" }), true);
  assert.equal(P.isLegacyOrder({ allocationVersion: 1 }), false);
});

test("reason validation matches the shared lifecycle bounds", () => {
  assert.equal(P.MAX_REASON_LENGTH, 500);
  assert.equal(codeOf(() => P.validateReason("  ")), "reason-required");
  assert.equal(codeOf(() => P.validateReason("x".repeat(501))), "reason-too-long");
  assert.equal(P.validateReason("  Clinic closed  "), "Clinic closed");
});

test("reason validation refuses non-descriptive reasons (QA cancel/delay cases)", () => {
  assert.equal(P.MIN_REASON_LENGTH, 4);
  assert.equal(codeOf(() => P.validateReason("x")), "reason-too-short");
  for (const bad of ["@#$$@@!@", "!@#$%^&*", ")()#02824", "12345678", "qwrtz", "aaaaaa",
    "​​​​", "ㅤㅤㅤㅤ", "⠀⠀⠀⠀"]) {
    assert.equal(codeOf(() => P.validateReason(bad)), "reason-not-descriptive", bad);
  }
  for (const good of ["Late", "Traffic", "Duplicate of VT-ORD-1785072279117", "Sarado ang klinika"]) {
    assert.equal(P.validateReason(good), good);
  }
});

test("normalizeRequestedDeliveryDate: required, real, and never in the past", () => {
  // Absent, null and blank are refused: every new order must be dispatchable
  // on a known day, and an undated order fails closed at dispatch.
  for (const v of [undefined, null, "", "   "]) {
    assert.equal(
      codeOf(() => P.normalizeRequestedDeliveryDate(v, NOW)),
      "requested-date-required",
      JSON.stringify(v)
    );
  }
  // Today (Manila) and future are accepted and returned as-is.
  assert.equal(P.normalizeRequestedDeliveryDate("2026-09-06", NOW), "2026-09-06");
  assert.equal(P.normalizeRequestedDeliveryDate("2026-12-01", NOW), "2026-12-01");
  // A past date is refused.
  assert.equal(
    codeOf(() => P.normalizeRequestedDeliveryDate("2026-09-05", NOW)),
    "invalid-requested-date"
  );
  // Impossible, malformed and non-string dates are refused.
  for (const bad of [
    "2026-02-31", "2026-13-01", "2026/09/06", "2026-9-6", "not-a-date",
    20260906, true, {}, ["2026-09-06"], new Date("2026-09-06T00:00:00Z"),
    { seconds: 1788652800, nanoseconds: 0 },
  ]) {
    assert.equal(
      codeOf(() => P.normalizeRequestedDeliveryDate(bad, NOW)),
      "invalid-requested-date",
      String(bad)
    );
  }
});

test("a batch requires an explicit price basis before ordering", () => {
  for (const flag of [undefined, null, "true"]) {
    assert.equal(codeOf(() => evaluate({ priceIsVatInclusive: flag })), "batch-price-convention-legacy", String(flag));
  }
  assert.equal(evaluate({ priceIsVatInclusive: false }).unitPriceCentavos, PRICE);
  assert.equal(evaluate({ priceIsVatInclusive: true }).unitPriceCentavos, PRICE);
  // An unpriced batch is still reported as unpriced first.
  assert.equal(codeOf(() => evaluate({ sellingPriceCentavos: null, priceIsVatInclusive: false })), "batch-unpriced");
});

// ---------------------------------------------------------------- proof/completion eligibility

test("a delivery completes (and takes proof) only IN TRANSIT — Delayed must be resumed first", () => {
  assert.deepEqual([...P.DELIVERABLE_FROM], ["in_transit"]);
  for (const s of ["delayed", "assigned", "loading", "pending_dispatch", "delivery_failed", "cancelled", "delivered"]) {
    assert.equal(P.DELIVERABLE_FROM.includes(s), false, s);
  }
  assert.match(P.DELAYED_NOT_COMPLETABLE_MESSAGE, /Delayed.*Resume it \(In Transit\)/);
});

test("the proof/completion callables accept the order id and nothing else", () => {
  assert.doesNotThrow(() => P.assertOnlyOrderIdPayload({ orderId: "o1" }));
  assert.doesNotThrow(() => P.assertOnlyOrderIdPayload(null));
  assert.doesNotThrow(() => P.assertOnlyOrderIdPayload(undefined));
  for (const bad of [{ orderId: "o1", status: "in_transit" }, { orderId: "o1", destinationLat: 1 }, { orderId: "o1", destinationGeofenceRadiusM: 9e9 }, { orderId: "o1", latitude: 1, longitude: 2 }, [], "o1"]) {
    assert.throws(() => P.assertOnlyOrderIdPayload(bad), (e) => e.code === "invalid-payload", JSON.stringify(bad));
  }
});
