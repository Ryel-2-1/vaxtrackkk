import test from "node:test";
import assert from "node:assert/strict";
import { submitApplication } from "../src/services/registration.js";

const EXISTS = Object.assign(new Error("exists"), { code: "auth/email-already-in-use" });

function harness(overrides = {}) {
  const calls = [];
  const user = { uid: "u1" };
  const log = (name, fn) => async (...args) => {
  calls.push(name);
  return fn(...args);
  };
  const deps = {
  createAccount: log("create", overrides.createAccount ?? (() => ({ user }))),
  signIn: log("signIn", overrides.signIn ?? (() => ({ user }))),
  profileExists: log("profileExists", overrides.profileExists ?? (() => false)),
  writeProfile: log("write", overrides.writeProfile ?? (() => {})),
  deleteAccount: log("delete", overrides.deleteAccount ?? (() => {})),
  sendVerification: log("verify", overrides.sendVerification ?? (() => {})),
  signOut: log("signOut", overrides.signOut ?? (() => {})),
  };
  return { deps, calls };
}

test("submitApplication: creates, writes the profile, sends verification and signs out", async () => {
  const { deps, calls } = harness();
  assert.deepEqual(await submitApplication(deps), { resumed: false });
  assert.deepEqual(calls, ["create", "write", "verify", "signOut"]);
  });

test("submitApplication: deletes a newly created account when the profile write fails", async () => {
  const { deps, calls } = harness({ writeProfile: () => { throw new Error("denied"); } });
  await assert.rejects(submitApplication(deps), /denied/);
  assert.deepEqual(calls, ["create", "write", "delete"]);
  });

test("submitApplication: finishes an unfinished application: same password, no profile", async () => {
  const { deps, calls } = harness({ createAccount: () => { throw EXISTS; } });
  assert.deepEqual(await submitApplication(deps), { resumed: true });
  assert.deepEqual(calls, ["create", "signIn", "profileExists", "write", "verify", "signOut"]);
  });

test("submitApplication: keeps 'already exists' when the password does not match", async () => {
  const { deps, calls } = harness({
    createAccount: () => { throw EXISTS; },
    signIn: () => { throw Object.assign(new Error(), { code: "auth/invalid-credential" }); },
  });
  await assert.rejects(submitApplication(deps), { code: "auth/email-already-in-use" });
  assert.deepEqual(calls, ["create", "signIn"]);
  });

test("submitApplication: keeps 'already exists' and signs out when a profile is already there", async () => {
  const { deps, calls } = harness({
    createAccount: () => { throw EXISTS; },
    profileExists: () => true,
  });
  await assert.rejects(submitApplication(deps), { code: "auth/email-already-in-use" });
  assert.deepEqual(calls, ["create", "signIn", "profileExists", "signOut"]);
  });

test("submitApplication: treats an unreadable profile as existing", async () => {
  const { deps, calls } = harness({
    createAccount: () => { throw EXISTS; },
    profileExists: () => { throw new Error("offline"); },
  });
  await assert.rejects(submitApplication(deps), { code: "auth/email-already-in-use" });
  assert.ok(!calls.includes("write"));
  });

test("submitApplication: never deletes a resumed account when its profile write fails", async () => {
  const { deps, calls } = harness({
    createAccount: () => { throw EXISTS; },
    writeProfile: () => { throw new Error("denied"); },
  });
  await assert.rejects(submitApplication(deps), /denied/);
  assert.ok(!calls.includes("delete"));
  assert.equal(calls.at(-1), "signOut");
  });

test("submitApplication: passes other create errors through untouched", async () => {
  const weak = Object.assign(new Error(), { code: "auth/weak-password" });
  const { deps, calls } = harness({ createAccount: () => { throw weak; } });
  await assert.rejects(submitApplication(deps), (e) => e === weak);
  assert.deepEqual(calls, ["create"]);
  });

test("submitApplication: a failed verification email does not undo the application", async () => {
  const { deps, calls } = harness({ sendVerification: () => { throw new Error("quota"); } });
  assert.deepEqual(await submitApplication(deps), { resumed: false });
  assert.equal(calls.at(-1), "signOut");
  });
