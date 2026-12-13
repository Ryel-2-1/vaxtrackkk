"use strict";

/**
 * Web correlation ids end to end against a REAL Firestore (emulator).
 *
 * The payloads come from the web's own helper (src/services/auditCorrelation.js),
 * and the server side is the real chain: runAudited (as in callable()) → the
 * real staff / Correct Stock operations. Checks: the id reaches the audit entry
 * and the staff event; a retry is stored once; separate actions stay apart;
 * older clients without the field still get one; authorization and business
 * replay do not depend on it. Run: npm run test:emulator.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const admin = require("firebase-admin");

process.env.FIRESTORE_EMULATOR_HOST = process.env.FIRESTORE_EMULATOR_HOST || "127.0.0.1:8181";

const PROJECT = "demo-vaxtrack-audit-correlation";
const app = admin.initializeApp({ projectId: PROJECT }, "audit-correlation-tests");
const db = app.firestore();
const { FieldValue } = admin.firestore;
const A = require("../../src/auditLog");
const S = require("../../src/staffAccounts");
const flow = require("../../src/inventoryWorkflow");
const removal = require("../../src/inventoryRemoval");

const NOW = new Date("2026-12-07T03:00:00.000Z");
const ADMIN = "adm";
const REP = "rep";
const P = "vacP";

let web; // the web helper module (ESM)
test.before(async () => {
  web = await import(pathToFileURL(path.resolve(__dirname, "../../../src/services/auditCorrelation.js")).href);
});

async function wipe() {
  const res = await fetch(`http://${process.env.FIRESTORE_EMULATOR_HOST}/emulator/v1/projects/${PROJECT}/databases/(default)/documents`, { method: "DELETE" });
  assert.equal(res.ok, true, "emulator reset");
}
const docs = async (c) => (await db.collection(c).get()).docs.map((d) => ({ id: d.id, ...d.data() }));
const audits = () => docs(A.AUDIT_LOG);
const staffEvents = () => docs(S.EVENTS_COLLECTION);

async function world() {
  await wipe();
  await db.collection("users").doc(ADMIN).set({ role: "admin", status: "approved", email: "admin@vaxtrack.test" });
  await db.collection("users").doc(REP).set({ role: "salesrep", status: "approved", email: "rep@vaxtrack.test" });
}

/** What callable() does on the server for these three callables. */
const OPS = {
  setStaffStatus: ({ uid, data, correlationId }) =>
    S.setStaffStatus({ db, FieldValue, uid, payload: data, now: NOW, correlationId }),
  setStaffRole: ({ uid, data, correlationId }) =>
    S.setStaffRole({ db, FieldValue, uid, payload: data, now: NOW, correlationId }),
  correctStockQuantity: ({ uid, data }) =>
    removal.correctStockQuantity({ db, FieldValue, uid, email: "admin@vaxtrack.test", payload: data, now: NOW }),
};
const server = (name, uid = ADMIN) => (payload) =>
  A.runAudited({ db, FieldValue, name, uid, data: payload, now: NOW, run: ({ data, correlationId }) => OPS[name]({ uid, data, correlationId }) });

/** A transport whose first response is lost after the server has acted. */
function lossyOnce(name, uid = ADMIN) {
  let lost = false;
  return async (payload) => {
    const result = await server(name, uid)(payload);
    if (!lost) {
      lost = true;
      throw new Error("network: response lost");
    }
    return result;
  };
}

const staffFailure = (e) => typeof e?.code === "string";

test("C1. a staff status change: the web id is on the audit entry and the staff event", async () => {
  await world();
  const tracker = web.createCorrelationTracker();
  await web.sendCorrelated("setStaffStatus", { targetUid: REP, status: "disabled" }, server("setStaffStatus"), tracker);
  const [entry] = await audits();
  const [event] = await staffEvents();
  assert.ok(web.isCorrelationId(entry.correlationId));
  assert.deepEqual([entry.action, entry.outcome, entry.targetId], ["callable.setStaffStatus", "succeeded", REP]);
  assert.equal(entry.id, `${entry.correlationId}__callable.setStaffStatus__succeeded`);
  assert.equal(event.audit.correlationId, entry.correlationId, "the ledger and the log tie together");
  assert.equal(event.toStatus, "disabled");
});

test("C2. a retry after a lost response reuses the id: one success entry, one staff event", async () => {
  await world();
  const tracker = web.createCorrelationTracker();
  const send = lossyOnce("setStaffStatus");
  await assert.rejects(web.sendCorrelated("setStaffStatus", { targetUid: REP, status: "disabled" }, send, tracker), /response lost/);
  // The Admin presses the button again: the server's own rules decide the repeat.
  await assert.rejects(web.sendCorrelated("setStaffStatus", { targetUid: REP, status: "disabled" }, send, tracker), staffFailure);
  const all = await audits();
  const ids = new Set(all.map((e) => e.correlationId));
  assert.equal(ids.size, 1, "both attempts carry the same id");
  assert.deepEqual(all.map((e) => e.outcome).sort(), ["refused", "succeeded"], "one entry per outcome, no duplicate success");
  assert.equal((await staffEvents()).length, 1, "the status changed once");
});

test("C3. identical concurrent retries of one submission are stored once", async () => {
  await world();
  const tracker = web.createCorrelationTracker();
  const id = tracker.idFor("setStaffRole", { targetUid: REP, role: "dispatcher" });
  const payload = { targetUid: REP, role: "dispatcher", [web.CORRELATION_KEY]: id };
  const results = await Promise.allSettled([1, 2, 3].map(() => server("setStaffRole")(payload)));
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1, "the role changes exactly once");
  const all = await audits();
  assert.ok(all.every((e) => e.correlationId === id));
  assert.equal(all.filter((e) => e.outcome === "succeeded").length, 1);
  assert.equal(new Set(all.map((e) => e.id)).size, all.length, "no two entries share an id");
  const events = await staffEvents();
  assert.equal(events.length, 1);
  assert.equal(events[0].audit.correlationId, id);
});

test("C4. separate actions stay distinguishable, even when one repeats an earlier change", async () => {
  await world();
  const tracker = web.createCorrelationTracker();
  const send = (status) => web.sendCorrelated("setStaffStatus", { targetUid: REP, status }, server("setStaffStatus"), tracker);
  await send("disabled");
  await send("approved");
  await send("disabled");
  await web.sendCorrelated("setStaffRole", { targetUid: REP, role: "dispatcher" }, server("setStaffRole"), tracker);
  const all = await audits();
  assert.equal(all.length, 4);
  assert.equal(new Set(all.map((e) => e.correlationId)).size, 4, "four actions, four ids");
  const events = await staffEvents();
  assert.equal(events.length, 4);
  assert.deepEqual(
    new Set(events.map((e) => e.audit.correlationId)),
    new Set(all.map((e) => e.correlationId)),
    "each staff event matches its own audit entry",
  );
  const role = events.find((e) => e.action === "role_changed");
  assert.equal(all.find((e) => e.correlationId === role.audit.correlationId).action, "callable.setStaffRole");
});

test("C5. an older client without the field still gets one server-made id, shared by entry and event", async () => {
  await world();
  await server("setStaffStatus")({ targetUid: REP, status: "disabled" });
  await server("setStaffStatus")({ targetUid: REP, status: "approved" });
  const all = await audits();
  assert.equal(all.length, 2);
  assert.ok(all.every((e) => web.isCorrelationId(e.correlationId)));
  assert.notEqual(all[0].correlationId, all[1].correlationId, "each call gets its own");
  const events = await staffEvents();
  assert.deepEqual(new Set(events.map((e) => e.audit.correlationId)), new Set(all.map((e) => e.correlationId)));
});

test("C6. authorization ignores the id: a non-Admin is refused with or without one, a bad id is replaced", async () => {
  await world();
  await db.collection("users").doc("disp").set({ role: "dispatcher", status: "approved" });
  const tracker = web.createCorrelationTracker();
  const asDispatcher = server("setStaffStatus", "disp");
  const withId = await web.sendCorrelated("setStaffStatus", { targetUid: REP, status: "disabled" }, asDispatcher, tracker).catch((e) => e.code);
  const withoutId = await asDispatcher({ targetUid: REP, status: "disabled" }).catch((e) => e.code);
  assert.equal(withId, withoutId, "same refusal either way");
  assert.ok(withId);
  assert.equal((await db.collection("users").doc(REP).get()).data().status, "approved", "nothing changed");
  assert.ok((await audits()).every((e) => e.outcome === "refused"));

  await server("setStaffStatus")({ targetUid: REP, status: "disabled", [web.CORRELATION_KEY]: "bad id!" });
  const ok = (await audits()).find((e) => e.outcome === "succeeded");
  assert.ok(web.isCorrelationId(ok.correlationId) && ok.correlationId !== "bad id!", "a malformed id is replaced; the action still runs");
});

// --------------------------------------------------------------- CORRECT STOCK

async function stockWorld() {
  await world();
  await db.collection("vaccines").doc(P).set({ vaccineName: "Vaccine P", vaccineType: "T", internalSku: "VXT-P", vatClassification: "vatable" });
  const r = await flow.addStockBatchWithAllocation({
    db, FieldValue, uid: ADMIN, now: NOW,
    payload: {
      vaccineId: P, batchId: "LOT-C7", manufacturingDate: "2026-11-01", arrivalDate: "2026-12-01",
      expiryDate: "2027-12-31", quantity: 10, sellingPriceCentavos: 125000,
    },
  });
  return r.inventoryId;
}
const inventoryAudit = async (inventoryId) => (await docs("inventoryAuditEvents")).filter((e) => e.inventoryId === inventoryId && e.action === "stock_corrected");
const correction = (inventoryId, requestId, expectedQuantity, newQuantity) => ({
  requestId, inventoryId, expectedQuantity, newQuantity,
  reasonCode: "count_discrepancy", reason: "Physical recount on 7 Dec confirms the figure",
});

test("C7. Correct Stock: the id reaches the audit entry; a lost-response retry replays once and logs once", async () => {
  const inv = await stockWorld();
  const tracker = web.createCorrelationTracker();
  const requestId = web.newCorrelationId(); // stands in for the page's requestId
  const send = lossyOnce("correctStockQuantity");
  const payload = correction(inv, requestId, 10, 7);
  await assert.rejects(web.sendCorrelated("correctStockQuantity", payload, send, tracker), /response lost/);
  const replay = await web.sendCorrelated("correctStockQuantity", payload, send, tracker);
  assert.equal(replay.replayed, true, "the business retry (requestId) replays, as before");
  assert.equal((await db.collection("inventory").doc(inv).get()).data().quantity, 7);
  assert.equal((await inventoryAudit(inv)).length, 1, "the stock ledger has one correction");
  const all = (await audits()).filter((e) => e.action === "callable.correctStockQuantity");
  assert.equal(all.length, 1, "the replayed success is the same audit entry");
  assert.deepEqual([all[0].outcome, all[0].targetType, all[0].targetId], ["succeeded", "inventory", inv]);

  // The next correction is a new action with a new id.
  await web.sendCorrelated("correctStockQuantity", correction(inv, web.newCorrelationId(), 7, 8), server("correctStockQuantity"), tracker);
  const after = (await audits()).filter((e) => e.action === "callable.correctStockQuantity");
  assert.equal(after.length, 2);
  assert.equal(new Set(after.map((e) => e.correlationId)).size, 2);
});

test("C8. Correct Stock replay depends on requestId only, never on the correlation id", async () => {
  const inv = await stockWorld();
  const requestId = web.newCorrelationId();
  const payload = correction(inv, requestId, 10, 7);
  const first = await server("correctStockQuantity")({ ...payload, [web.CORRELATION_KEY]: "corr-first-0001" });
  const again = await server("correctStockQuantity")({ ...payload, [web.CORRELATION_KEY]: "corr-other-0002" });
  const legacy = await server("correctStockQuantity")(payload); // an older client, no id
  assert.deepEqual([first.replayed, again.replayed, legacy.replayed], [false, true, true]);
  assert.equal((await db.collection("inventory").doc(inv).get()).data().quantity, 7, "applied once");
  assert.equal((await inventoryAudit(inv)).length, 1);
  const ids = (await audits()).filter((e) => e.action === "callable.correctStockQuantity").map((e) => e.correlationId);
  assert.equal(ids.length, 3, "three separate submissions, three log entries");
  assert.ok(ids.includes("corr-first-0001") && ids.includes("corr-other-0002"));
});

test("C9. any wired callable (correlated()): archive a vaccine, retry after a lost response, one success entry", async () => {
  await stockWorld();
  const tracker = web.createCorrelationTracker();
  const archiveOp = ({ uid, data }) => removal.setVaccineArchived({ db, FieldValue, uid, email: "admin@vaxtrack.test", payload: data });
  let lost = false;
  const transport = async (payload) => {
    const result = await A.runAudited({ db, FieldValue, name: "setVaccineArchived", uid: ADMIN, data: payload, now: NOW, run: ({ data }) => archiveOp({ uid: ADMIN, data }) });
    if (!lost) { lost = true; throw new Error("network: response lost"); }
    return result;
  };
  const archive = web.correlated("setVaccineArchived", transport, tracker);
  const payload = { vaccineId: P, archived: true, reason: "Discontinued by the manufacturer" };
  await assert.rejects(archive(payload), /response lost/);
  const replay = await archive(payload);
  assert.equal(replay.replayed, true, "the server's own idempotency, unchanged");
  const all = (await audits()).filter((e) => e.action === "callable.setVaccineArchived");
  assert.equal(all.length, 1, "one entry for one submission");
  assert.deepEqual([all[0].outcome, all[0].targetType, all[0].targetId], ["succeeded", "vaccine", P]);
  await archive({ vaccineId: P, archived: false });
  const after = (await audits()).filter((e) => e.action === "callable.setVaccineArchived");
  assert.equal(new Set(after.map((e) => e.correlationId)).size, 2, "the restore is a separate action");
});
