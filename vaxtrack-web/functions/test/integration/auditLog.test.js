"use strict";

/**
 * The common audit log against a REAL Firestore (emulator): outcomes,
 * correlation ids, retries, and that the audit write never changes the
 * operation's result. Run: npm run test:emulator.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const admin = require("firebase-admin");

process.env.FIRESTORE_EMULATOR_HOST = process.env.FIRESTORE_EMULATOR_HOST || "127.0.0.1:8181";

const app = admin.initializeApp({ projectId: "demo-vaxtrack-audit-log" }, "audit-log-tests");
const db = app.firestore();
const { FieldValue } = admin.firestore;
const A = require("../../src/auditLog");
const S = require("../../src/staffAccounts");
const { PolicyError } = require("../../src/policy");

const NOW = new Date("2026-12-06T03:00:00.000Z");

async function wipe() {
  for (const c of [A.AUDIT_LOG, "users", S.EVENTS_COLLECTION]) {
    const snap = await db.collection(c).get();
    await Promise.all(snap.docs.map((d) => d.ref.delete()));
  }
}
const entries = async () => (await db.collection(A.AUDIT_LOG).get()).docs.map((d) => ({ id: d.id, ...d.data() }));
const audited = (name, data, run, uid = "u1") => A.runAudited({ db, FieldValue, name, uid, data, now: NOW, run });

test("success, refusal and failure each record one entry with actor, action, target, outcome, time and correlation id", async () => {
  await wipe();
  const seen = [];
  await audited("assignRiderToOrder", { orderId: "o1", riderUid: "r1", _correlationId: "corr-ok-0001" }, ({ data, correlationId }) => {
    seen.push({ data, correlationId });
    return { ok: true };
  });
  assert.deepEqual(seen, [{ data: { orderId: "o1", riderUid: "r1" }, correlationId: "corr-ok-0001" }], "the operation never sees the reserved key");

  await assert.rejects(
    audited("cancelOrderWithInventoryRelease", { orderId: "o2", reason: "Clinic closed today", _correlationId: "corr-no-0001" }, () => {
      throw new PolicyError("cancellation-not-eligible", "Too late to cancel.");
    }),
    (e) => e.code === "cancellation-not-eligible" && e.correlationId === "corr-no-0001",
  );
  await assert.rejects(audited("updateBatchMetadata", { batchId: "B1" }, () => {
    throw new Error("database unavailable for maria@x.ph");
  }));

  const all = await entries();
  assert.equal(all.length, 3);
  const ok = all.find((e) => e.correlationId === "corr-ok-0001");
  assert.equal(ok.id, "corr-ok-0001__callable.assignRiderToOrder__succeeded");
  assert.deepEqual(
    [ok.actorUid, ok.action, ok.targetType, ok.targetId, ok.outcome, ok.errorCode, ok.source, ok.atMs],
    ["u1", "callable.assignRiderToOrder", "order", "o1", "succeeded", null, "callable", NOW.getTime()],
  );
  assert.ok(ok.at, "server timestamp too");
  const refused = all.find((e) => e.correlationId === "corr-no-0001");
  assert.deepEqual([refused.outcome, refused.errorCode, refused.targetId], ["refused", "cancellation-not-eligible", "o2"]);
  const failed = all.find((e) => e.action === "callable.updateBatchMetadata");
  assert.deepEqual([failed.outcome, failed.errorCode, failed.targetType], ["failed", "internal", "inventory"]);
  assert.equal(JSON.stringify(all).includes("maria@x.ph"), false, "no payload or error text is stored");
  assert.equal(JSON.stringify(all).includes("Clinic closed"), false, "no free-text reason is stored");
});

test("a retried call with the same correlation id and outcome is recorded once; a different outcome is its own entry", async () => {
  await wipe();
  const call = () => audited("setStaffStatus", { targetUid: "t1", status: "disabled", _correlationId: "corr-retry-01" }, () => ({ ok: true }));
  await Promise.all([call(), call(), call()]);
  await call();
  assert.equal((await entries()).length, 1);
  await assert.rejects(audited("setStaffStatus", { targetUid: "t1", status: "disabled", _correlationId: "corr-retry-01" }, () => {
    throw new PolicyError("status-change-not-allowed", "Already inactive.");
  }));
  const all = await entries();
  assert.deepEqual(all.map((e) => e.outcome).sort(), ["refused", "succeeded"]);
});

test("without a client correlation id every call gets its own fresh one", async () => {
  await wipe();
  await audited("recheckStockAlerts", {}, () => ({}));
  await audited("recheckStockAlerts", {}, () => ({}));
  const all = await entries();
  assert.equal(all.length, 2);
  assert.notEqual(all[0].correlationId, all[1].correlationId);
  assert.ok(all.every((e) => A.validCorrelationId(e.correlationId)));
});

test("read-only callables are not audited", async () => {
  await wipe();
  for (const name of A.READ_ONLY_CALLABLES) await audited(name, { orderId: "o1" }, () => ({}));
  assert.equal((await entries()).length, 0);
});

test("an audit write that fails never changes the operation's result", async () => {
  await wipe();
  const brokenDb = { collection: () => ({ doc: () => ({ id: "x", create: async () => { throw new Error("quota"); } }) }) };
  const logged = [];
  const logger = { error: (msg, report) => logged.push({ msg, report }) };
  const result = await A.runAudited({ db: brokenDb, FieldValue, name: "assignRiderToOrder", uid: "u1", data: { orderId: "o1" }, now: NOW, logger, run: () => ({ ok: 1 }) });
  assert.deepEqual(result, { ok: 1 });
  assert.equal(logged.length, 1);
  assert.equal(logged[0].report.context, "audit:assignRiderToOrder");
  await assert.rejects(
    A.runAudited({ db: brokenDb, FieldValue, name: "x", uid: "u1", data: {}, now: NOW, logger, run: () => { throw new PolicyError("last-admin", "no"); } }),
    (e) => e.code === "last-admin",
  );
});

test("a trigger redelivery (same CloudEvent id) records a status change once", async () => {
  await wipe();
  const entry = A.orderStatusEntry({ orderId: "o9", statusEvent: { from: "in_transit", to: "delivered", actorUid: "r1", riderId: "r1" }, eventId: "cloud-event-77", atMs: 1 });
  const first = await A.recordAudit({ db, FieldValue, entry });
  const second = await A.recordAudit({ db, FieldValue, entry });
  assert.deepEqual([first.recorded, second.recorded, second.reason], [true, false, "duplicate"]);
  const [only] = await entries();
  assert.deepEqual([only.action, only.targetId, only.actorUid], ["pod.delivered", "o9", "r1"]);
});

test("staff changes carry the same envelope in staffAccountEvents, under the callable's correlation id", async () => {
  await wipe();
  await db.collection("users").doc("adm").set({ role: "admin", status: "approved" });
  await db.collection("users").doc("rep").set({ role: "salesrep", status: "approved" });
  await A.runAudited({
    db, FieldValue, name: "setStaffStatus", uid: "adm", now: NOW,
    data: { targetUid: "rep", status: "disabled", _correlationId: "corr-staff-01" },
    run: ({ data, correlationId }) => S.setStaffStatus({ db, FieldValue, uid: "adm", payload: data, now: NOW, correlationId }),
  });
  const [event] = (await db.collection(S.EVENTS_COLLECTION).get()).docs.map((d) => d.data());
  assert.equal(event.audit.correlationId, "corr-staff-01");
  assert.equal(event.audit.action, "staff.status_changed");
  const [log] = await entries();
  assert.equal(log.correlationId, "corr-staff-01", "the ledger entry and the log entry tie together");
});
