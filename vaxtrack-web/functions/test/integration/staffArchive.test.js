"use strict";

/**
 * Staff archive (soft delete) and the one last-Admin rule shared by
 * deactivation, demotion and archiving, against a REAL Firestore (emulator)
 * with a fake Firebase Auth. Run: npm run test:emulator.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const admin = require("firebase-admin");

process.env.FIRESTORE_EMULATOR_HOST = process.env.FIRESTORE_EMULATOR_HOST || "127.0.0.1:8181";

const app = admin.initializeApp({ projectId: "demo-vaxtrack-staff-archive" }, "staff-archive-tests");
const db = app.firestore();
const { FieldValue } = admin.firestore;
const S = require("../../src/staffAccounts");
const { isTransientTransactionError } = require("../../src/riderDispatchOps");

const NOW = new Date("2026-12-06T02:00:00.000Z");
const ADMIN = "arcAdmin";
const REASON = "Resigned at the end of November";

function fakeAuth({ failUpdate = false } = {}) {
  const calls = [];
  return {
    calls,
    async getUser(uid) {
      return { uid, emailVerified: true };
    },
    async updateUser(uid, props) {
      if (failUpdate) throw new Error("auth unavailable");
      calls.push(["updateUser", uid, props]);
    },
    async revokeRefreshTokens(uid) {
      calls.push(["revoke", uid]);
    },
  };
}

const user = async (id) => {
  const s = await db.collection("users").doc(id).get();
  return s.exists ? s.data() : null;
};
const events = async () => (await db.collection(S.EVENTS_COLLECTION).get()).docs.map((d) => d.data());

async function wipe() {
  for (const c of ["users", S.EVENTS_COLLECTION, "orders"]) {
    const snap = await db.collection(c).get();
    await Promise.all(snap.docs.map((d) => d.ref.delete()));
  }
}

async function world(extra = {}) {
  await wipe();
  await db.collection("users").doc(ADMIN).set({ role: "admin", status: "approved", name: "Maria", email: "maria@x.ph" });
  for (const [id, data] of Object.entries(extra)) await db.collection("users").doc(id).set(data);
}

const archive = (targetUid, { uid = ADMIN, reason = REASON, authAdmin = fakeAuth(), correlationId = null } = {}) =>
  S.archiveStaffAccount({ db, FieldValue, authAdmin, uid, email: "maria@x.ph", payload: { targetUid, reason }, now: NOW, correlationId });
const setStatus = (targetUid, status, uid = ADMIN) =>
  S.setStaffStatus({ db, FieldValue, authAdmin: fakeAuth(), uid, payload: { targetUid, status }, now: NOW });
const setRole = (targetUid, role, uid = ADMIN) =>
  S.setStaffRole({ db, FieldValue, uid, payload: { targetUid, role }, now: NOW });
const code = async (p) => {
  try {
    await p;
    return null;
  } catch (e) {
    return e.code;
  }
};
const approvedAdmins = async () =>
  (await db.collection("users").where("role", "==", "admin").get()).docs.filter((d) => d.get("status") === "approved").map((d) => d.id);

test("archiving keeps the record, removes access, disables sign-in and is logged with actor and reason", async () => {
  await world({ rep: { role: "salesrep", status: "approved", name: "Rep One", email: "rep@x.ph" } });
  const auth = fakeAuth();
  const result = await archive("rep", { authAdmin: auth, correlationId: "corr-archive-01" });
  assert.deepEqual(result, { uid: "rep", archived: true, alreadyArchived: false, signInDisabled: true });

  const rep = await user("rep");
  assert.ok(rep, "the profile still exists, so history that names it still resolves");
  assert.equal(rep.name, "Rep One");
  assert.equal(rep.status, "disabled", "every guard and rule already refuses a disabled account");
  assert.equal(rep.statusBeforeArchive, "approved");
  assert.equal(rep.archivedByUid, ADMIN);
  assert.equal(rep.archiveReason, REASON);
  assert.equal(rep.archivedAtMs, NOW.getTime());
  assert.ok(rep.archivedAt, "server timestamp");
  assert.equal(S.isArchived(rep), true);
  assert.deepEqual(auth.calls, [["updateUser", "rep", { disabled: true }], ["revoke", "rep"]]);

  const [event] = await events();
  assert.equal(event.action, "archived");
  assert.equal(event.actorUid, ADMIN);
  assert.equal(event.targetUid, "rep");
  assert.equal(event.reason, REASON);
  assert.deepEqual(event.audit, {
    v: 1, actorUid: ADMIN, action: "staff.archived", targetType: "user", targetId: "rep",
    outcome: "succeeded", errorCode: null, correlationId: "corr-archive-01",
  });
});

test("an archived account cannot be reactivated, re-roled or archived twice (a repeat only retries sign-in)", async () => {
  await world({ rep: { role: "salesrep", status: "approved" } });
  await archive("rep");
  assert.equal(await code(setStatus("rep", "approved")), "account-archived");
  assert.equal(await code(setRole("rep", "dispatcher")), "account-archived");
  const auth = fakeAuth();
  const again = await archive("rep", { authAdmin: auth });
  assert.equal(again.alreadyArchived, true);
  assert.equal(again.signInDisabled, true);
  assert.equal((await events()).length, 1, "no second archive event");
  assert.equal((await user("rep")).archiveReason, REASON, "the first archive record is kept");
});

test("archive refusals: own account, last Admin, unexplained reason, missing account, non-Admin caller", async () => {
  await world({ rep: { role: "salesrep", status: "approved" } });
  assert.equal(await code(archive(ADMIN)), "self-change");
  assert.equal(await code(archive("rep", { reason: "x" })), "reason-too-short");
  assert.equal(await code(archive("rep", { reason: "12345 !!!" })), "reason-not-descriptive");
  assert.equal(await code(archive("rep", { reason: "" })), "reason-required");
  assert.equal(await code(archive("ghost")), "staff-not-found");
  assert.equal(await code(archive(ADMIN, { uid: "rep" })), "wrong-role");
  // A second Admin who is the only OTHER approved one: archiving them is fine,
  // but then the remaining Admin can't be archived by anyone.
  await db.collection("users").doc("boss").set({ role: "admin", status: "approved" });
  await archive("boss");
  assert.deepEqual(await approvedAdmins(), [ADMIN]);
  // A disabled Admin left behind can never act again, so cannot archive Maria.
  assert.equal(await code(archive(ADMIN, { uid: "boss" })), "not-approved");
  assert.equal((await user(ADMIN)).status, "approved");
});

test("self-deactivation, self-demotion and self-archive are refused on every path", async () => {
  // Sequentially, the acting Admin is always a second approved Admin, so the
  // last-Admin rule can only fire in a race (next test). What stops the last
  // Admin removing themselves is the self-change rule, on all three paths.
  await world({ boss: { role: "admin", status: "approved" } });
  await archive(ADMIN, { uid: "boss" });
  assert.deepEqual(await approvedAdmins(), ["boss"]);
  for (const attempt of [
    () => setStatus("boss", "disabled", "boss"),
    () => setRole("boss", "salesrep", "boss"),
    () => archive("boss", { uid: "boss" }),
  ]) {
    assert.equal(await code(attempt()), "self-change");
  }
  // Maria (archived) can no longer act on Boss either.
  assert.equal(await code(archive("boss", { uid: ADMIN })), "not-approved");
  assert.deepEqual(await approvedAdmins(), ["boss"]);
});

test("two Admins racing with different removal paths: exactly one wins, one approved Admin remains", async () => {
  const pairs = [
    ["archive vs archive", () => archive("boss"), () => archive(ADMIN, { uid: "boss" })],
    ["archive vs deactivate", () => archive("boss"), () => setStatus(ADMIN, "disabled", "boss")],
    ["demote vs archive", () => setRole("boss", "dispatcher"), () => archive(ADMIN, { uid: "boss" })],
    ["demote vs deactivate", () => setRole("boss", "salesrep"), () => setStatus(ADMIN, "disabled", "boss")],
  ];
  for (const [label, a, b] of pairs) {
    // The emulator sometimes aborts BOTH contended transactions ("Transaction
    // is invalid or closed"); production retries them. Safety is checked on
    // every attempt; the race is re-run only for that transient abort.
    let results;
    for (let attempt = 1; ; attempt += 1) {
      await world({ boss: { role: "admin", status: "approved" } });
      results = await Promise.allSettled([a(), b()]);
      assert.ok(results.filter((r) => r.status === "fulfilled").length <= 1, `${label}: never both`);
      assert.equal((await approvedAdmins()).length, 1, `${label}: one approved Admin remains`);
      const transient = results.some((r) => r.status === "rejected" && isTransientTransactionError(r.reason));
      if (!transient || attempt === 5) break;
    }
    const won = results.filter((r) => r.status === "fulfilled").length;
    assert.equal(won, 1, `${label}: exactly one wins (${results.map((r) => r.reason?.code ?? "ok").join(", ")})`);
    const loser = results.find((r) => r.status === "rejected").reason.code;
    assert.ok(["last-admin", "not-approved", "wrong-role"].includes(loser), `${label}: loser refused by the rule (${loser})`);
    assert.equal((await approvedAdmins()).length, 1, `${label}: one approved Admin remains`);
  }
});

test("a Rider with a delivery assigned or on the road cannot be archived; a finished one can", async () => {
  await world({ rid: { role: "rider", status: "approved", name: "Rider R" } });
  for (const status of S.OPEN_RIDER_STATUSES) {
    await db.collection("orders").doc("o1").set({ assignedRiderId: "rid", status });
    assert.equal(await code(archive("rid")), "archive-blocked-open-deliveries", status);
  }
  await db.collection("orders").doc("o1").set({ assignedRiderId: "rid", status: "delivered", assignedRiderName: "Rider R" });
  await archive("rid");
  // The delivered order still names the rider, and the rider's record still resolves.
  const order = (await db.collection("orders").doc("o1").get()).data();
  assert.equal((await user(order.assignedRiderId)).name, "Rider R");
});

test("Auth unavailable: the archive still commits and blocks access; signInDisabled says to retry", async () => {
  await world({ rep: { role: "salesrep", status: "approved" } });
  const result = await archive("rep", { authAdmin: fakeAuth({ failUpdate: true }) });
  assert.equal(result.signInDisabled, false);
  assert.equal((await user("rep")).status, "disabled");
  const retry = await archive("rep");
  assert.deepEqual([retry.alreadyArchived, retry.signInDisabled], [true, true]);
});

test("accounts stored before archiving existed (no archive fields) behave exactly as before", async () => {
  await world({ legacy: { role: "dispatcher", status: "approved" }, legacyRider: { role: "rider", status: "pending" } });
  assert.equal(S.isArchived(await user("legacy")), false);
  await setStatus("legacy", "disabled");
  await setStatus("legacy", "approved");
  await setRole("legacy", "salesrep");
  await setStatus("legacyRider", "approved");
  assert.equal((await user("legacy")).role, "salesrep");
  assert.equal(S.isArchived({ archivedAt: null }), false, "an explicit null is not archived");
  assert.equal(S.isArchived({ archivedAtMs: 0 }), true);
});

test("a pending or rejected applicant can be archived (directory clean-up) and keeps the trail", async () => {
  await world({ app1: { role: "salesrep", status: "pending" }, app2: { role: "rider", status: "rejected" } });
  await archive("app1");
  await archive("app2");
  assert.equal((await user("app1")).statusBeforeArchive, "pending");
  assert.equal((await user("app2")).statusBeforeArchive, "rejected");
  assert.equal((await user("app2")).status, "disabled");
});
