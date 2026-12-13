import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { authActionErrorMessage, parseAuthAction, validateNewPassword } from "../src/services/authAction.js";

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8").replace(/\r\n/g, "\n");

// A link exactly as Firebase sends it from the production rider app (key redacted).
const RIDER_LINK = "?mode=verifyEmail&oobCode=fwsCptF9jFMc2LulkRlXCUHhmiUjA_IYSHyB4oeeF38AAAGiUA7YuQ&apiKey=AIzaANDROIDONLY&lang=en";

test("reads mode and code from a real link; the link's apiKey and continueUrl are ignored", () => {
  assert.deepEqual(parseAuthAction(RIDER_LINK), {
    kind: "action", mode: "verifyEmail", oobCode: "fwsCptF9jFMc2LulkRlXCUHhmiUjA_IYSHyB4oeeF38AAAGiUA7YuQ",
  });
  const reset = parseAuthAction("?mode=resetPassword&oobCode=abc123&continueUrl=https%3A%2F%2Fevil.example&apiKey=x");
  assert.deepEqual(reset, { kind: "action", mode: "resetPassword", oobCode: "abc123" }, "no continueUrl is carried");
  assert.equal(parseAuthAction("?mode=recoverEmail&oobCode=z").mode, "recoverEmail");
});

test("incomplete or unknown links are refused before anything is sent to Firebase", () => {
  for (const search of ["", "?mode=verifyEmail", "?oobCode=abc", "?mode=signIn&oobCode=abc", "?mode=verifyEmail&oobCode=%20%20", "?mode=verifyEmail&oobCode=a%20b", `?mode=verifyEmail&oobCode=${"x".repeat(513)}`, null]) {
    assert.deepEqual(parseAuthAction(search), { kind: "invalid" }, String(search));
  }
});

test("errors are our own sentences and say what to do next, per action", () => {
  const expiredVerify = authActionErrorMessage("auth/expired-action-code", "verifyEmail");
  assert.match(expiredVerify, /expired/);
  assert.match(expiredVerify, /Rider app sends one when you sign in/);
  const usedVerify = authActionErrorMessage("auth/invalid-action-code", "verifyEmail");
  assert.match(usedVerify, /already used/);
  assert.match(usedVerify, /may already be verified/, "a scanner or a second click may have used it");
  assert.match(authActionErrorMessage("auth/invalid-action-code", "resetPassword"), /Forgot Password/);
  assert.doesNotMatch(authActionErrorMessage("auth/invalid-action-code", "resetPassword"), /verified/);
  assert.match(authActionErrorMessage("auth/user-disabled"), /not active/);
  assert.match(authActionErrorMessage("auth/network-request-failed"), /internet connection/);
  assert.match(authActionErrorMessage("auth/internal-error", "resetPassword"), /nothing was changed/);
  for (const code of ["auth/internal-error", undefined, "Firebase: Error (auth/x)."]) {
    assert.doesNotMatch(authActionErrorMessage(code), /Firebase|auth\//, "never Firebase's text or codes");
  }
});

test("a new password follows the registration rules and must be typed twice", () => {
  assert.deepEqual(validateNewPassword("Str0ng!pass", "Str0ng!pass"), { ok: true, value: "Str0ng!pass" });
  const weak = validateNewPassword("short", "short");
  assert.equal(weak.ok, false);
  assert.equal(weak.field, "password");
  assert.match(weak.message, /at least 8 characters/);
  assert.match(weak.message, /a symbol/);
  const mismatch = validateNewPassword("Str0ng!pass", "Str0ng!pasz");
  assert.deepEqual([mismatch.ok, mismatch.field], [false, "confirmPassword"]);
  assert.equal(validateNewPassword(undefined, undefined).ok, false);
});

test("the page is public, completes actions with the site's own auth and never follows a link's redirect", () => {
  const app = read("src/App.jsx");
  assert.match(app, /<Route path="\/auth\/action" element=\{<AuthAction \/>\} \/>/);
  const routes = app.indexOf('path="/auth/action"');
  const firstGuard = Math.min(...["<AdminRoute", "<SalesRepRoute", "<DispatcherRoute"].map((g) => app.indexOf(g)).filter((i) => i >= 0));
  assert.ok(routes > 0 && routes < firstGuard, "outside every role guard");
  const page = read("src/pages/AuthAction.jsx");
  assert.match(page, /applyActionCode\(auth, action\.oobCode\)/);
  assert.match(page, /verifyPasswordResetCode\(auth, action\.oobCode\)/);
  assert.match(page, /confirmPasswordReset\(auth, action\.oobCode, check\.value\)/);
  assert.match(page, /startedRef\.current/, "a one-time code is spent at most once per page load");
  assert.doesNotMatch(page, /apiKey|continueUrl|window\.location\s*=|location\.assign|location\.replace/);
  assert.doesNotMatch(page, /err(or)?\.message/, "only our own sentences are shown");
});
