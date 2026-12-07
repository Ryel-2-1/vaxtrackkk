"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const A = require("../src/auditLog");
const { PolicyError } = require("../src/policy");

test("correlation id: taken from the reserved key, stripped from the payload, replaced when malformed", () => {
  const ok = A.takeCorrelationId({ orderId: "o1", _correlationId: "web-1a2b3c4d" });
  assert.deepEqual(ok, { correlationId: "web-1a2b3c4d", data: { orderId: "o1" }, clientSupplied: true });

  for (const bad of ["short", "has space here", "a/b/c/d/e/f", 12345678, null, "x".repeat(81)]) {
    const r = A.takeCorrelationId({ orderId: "o1", _correlationId: bad });
    assert.equal(r.clientSupplied, false);
    assert.deepEqual(r.data, { orderId: "o1" }, "the key never reaches the operation");
    assert.equal(A.validCorrelationId(r.correlationId), true);
  }
  const none = A.takeCorrelationId({ orderId: "o1" });
  assert.equal(none.clientSupplied, false);
  assert.deepEqual(none.data, { orderId: "o1" });
  assert.equal(A.takeCorrelationId(undefined).data, undefined);
});

test("target comes from known id keys only, never from free text", () => {
  assert.deepEqual(A.targetFromPayload({ orderId: "ord1", reason: "x" }), { type: "order", id: "ord1" });
  assert.deepEqual(A.targetFromPayload({ targetUid: "u1", status: "disabled" }), { type: "user", id: "u1" });
  assert.deepEqual(A.targetFromPayload({ batchId: "B-01" }), { type: "inventory", id: "B-01" });
  assert.deepEqual(A.targetFromPayload({ orderIds: ["a", "b", "c"] }), { type: "order", id: "a+2" });
  assert.deepEqual(A.targetFromPayload({ orderId: "bad/id" }), { type: null, id: null });
  assert.deepEqual(A.targetFromPayload({ notes: "call 09171234567" }), { type: null, id: null });
});

test("outcome: PolicyError = refused with its code; anything else = failed (internal)", () => {
  assert.deepEqual(A.classifyOutcome(null), { outcome: "succeeded", errorCode: null });
  assert.deepEqual(A.classifyOutcome(new PolicyError("last-admin", "x")), { outcome: "refused", errorCode: "last-admin" });
  assert.deepEqual(A.classifyOutcome(new Error("db down")), { outcome: "failed", errorCode: "internal" });
});

test("doc id is deterministic per (correlation, action, outcome): a retry lands on the same document", () => {
  const a = A.auditDocId({ correlationId: "corr-0001", action: "callable.setStaffStatus", outcome: "refused" });
  assert.equal(a, A.auditDocId({ correlationId: "corr-0001", action: "callable.setStaffStatus", outcome: "refused" }));
  assert.notEqual(a, A.auditDocId({ correlationId: "corr-0001", action: "callable.setStaffStatus", outcome: "succeeded" }));
  assert.equal(a.includes("/"), false);
  assert.equal(A.triggerCorrelationId("abc.def/ghi"), "abc_def_ghi");
  assert.equal(A.triggerCorrelationId("x").length, 8);
});

test("redaction: secrets, contact details, coordinates and free text never pass through", () => {
  const out = A.redact({
    email: "maria@x.ph",
    password: "hunter2",
    setupLink: "https://x/reset?oobCode=abc",
    phone: "0917 123 4567",
    lat: 14.5, lng: 121.0,
    reason: "patient Juan dela Cruz",
    orderId: "ord1",
    quantity: 5,
    nested: { token: "t", note: "see maria@x.ph or 09171234567", ok: true },
    message: "token=abcdefghijklmnopqrst and maria@x.ph",
  });
  assert.equal(out.email, "[redacted]");
  assert.equal(out.password, "[redacted]");
  assert.equal(out.setupLink, "[redacted]");
  assert.equal(out.phone, "[redacted]");
  assert.equal(out.lat, "[redacted]");
  assert.equal(out.lng, "[redacted]");
  assert.equal(out.reason, "[redacted]");
  assert.equal(out.orderId, "ord1");
  assert.equal(out.quantity, 5);
  assert.equal(out.nested.token, "[redacted]");
  assert.equal(out.nested.note, "[redacted]");
  assert.equal(out.nested.ok, true);
  assert.equal(out.message.includes("maria@x.ph"), false);
  assert.equal(out.message.includes("abcdefghijklmnopqrst"), false);
  assert.equal(A.redactText("call 09171234567 or +639171234567"), "call [phone] or [phone]");
  assert.equal(A.redactText("https://h/x?apiKey=SECRET&b=1"), "https://h/x?apiKey=[redacted]&b=1");
});

test("error report: a refusal keeps its own sentence; an unknown error's message is masked", () => {
  const refusal = A.errorReport({ error: new PolicyError("last-admin", "This is the only active Admin."), context: "setStaffStatus", correlationId: "corr-0001", uid: "u1" });
  assert.equal(refusal.errorCode, "last-admin");
  assert.equal(refusal.message, "This is the only active Admin.");
  assert.equal(refusal.correlationId, "corr-0001");

  const crash = A.errorReport({ error: new Error("bad value maria@x.ph token=abcdefghijklmnopqrstu"), context: "x", details: { email: "a@b.co", orderId: "o1" } });
  assert.equal(crash.errorType, "Error");
  assert.equal(crash.message.includes("maria@x.ph"), false);
  assert.equal(crash.message.includes("abcdefghijklmnopqrstu"), false);
  assert.deepEqual(crash.details, { email: "[redacted]", orderId: "o1" });
  assert.equal(JSON.stringify(crash).includes("maria@x.ph"), false, "not in the stack either");
});

test("config change entries: only real changes, actor from the attested updatedByUid", () => {
  const before = { minLeadMinutes: 120, updatedAt: { toMillis: () => 1 }, updatedByUid: "a1" };
  const after = { minLeadMinutes: 180, updatedAt: { toMillis: () => 2 }, updatedByUid: "a2" };
  const e = A.configChangeEntry({ collection: "operationsSettings", docId: "ordering", before, after, eventId: "evt-123456", atMs: 5 });
  assert.equal(e.action, "config.updated.operationsSettings");
  assert.equal(e.actorUid, "a2");
  assert.deepEqual(e.details, { changedFields: ["minLeadMinutes"], before: { minLeadMinutes: 120 }, after: { minLeadMinutes: 180 } });
  assert.equal(e.correlationId, "evt-123456");
  // Bookkeeping-only rewrite: nothing to record.
  assert.equal(A.configChangeEntry({ collection: "operationsSettings", docId: "ordering", before, after: { ...before, updatedAt: { toMillis: () => 9 } }, eventId: "e2e2e2e2", atMs: 5 }), null);
  const created = A.configChangeEntry({ collection: "inventoryAnalyticsConfig", docId: "v1", before: null, after: { busyMonths: [6, 7], updatedByUid: "a1" }, eventId: "e3e3e3e3", atMs: 5 });
  assert.equal(created.action, "config.created.inventoryAnalyticsConfig");
  // Hub coordinates are named as changed, but their values are redacted.
  const hub = A.configChangeEntry({ collection: "operationsSettings", docId: "routing", before: { hubLat: 14.1 }, after: { hubLat: 14.2, updatedByUid: "a1" }, eventId: "e4e4e4e4", atMs: 5 });
  assert.deepEqual(hub.details.changedFields, ["hubLat"]);
  assert.equal(hub.details.after.hubLat, "[redacted]");
});

test("order status entries name dispatch and proof-of-delivery outcomes", () => {
  const at = (from, to) => A.orderStatusEntry({ orderId: "o1", statusEvent: { from, to, actorUid: "r1", riderId: "r1" }, eventId: "evt-0001", atMs: 1 }).action;
  assert.equal(at("loading", "in_transit"), "dispatch.departed");
  assert.equal(at("delayed", "in_transit"), "order.status.in_transit", "a resumed leg is not a new departure");
  assert.equal(at("in_transit", "delivered"), "pod.delivered");
  assert.equal(at("in_transit", "delivery_failed"), "pod.failed");
  assert.equal(at("pending_dispatch", "cancelled"), "order.status.cancelled");
  assert.equal(A.orderStatusEntry({ orderId: "o1", statusEvent: null, eventId: "e", atMs: 1 }), null);
});

test("buildAuditEntry refuses incomplete entries", () => {
  assert.throws(() => A.buildAuditEntry({ action: "", outcome: "succeeded", correlationId: "corr-0001" }));
  assert.throws(() => A.buildAuditEntry({ action: "x", outcome: "maybe", correlationId: "corr-0001" }));
  assert.throws(() => A.buildAuditEntry({ action: "x", outcome: "succeeded", correlationId: "bad" }));
});
