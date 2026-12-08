import { MIN_PASSWORD_LENGTH, passwordRequirements } from "./registration.js";

/**
 * VaxTrack's own handler for Firebase Auth email links (verify email, reset or
 * set a password, undo an email change) at /auth/action.
 *
 * Why (2026-12-07): a link carries the API key of the app that SENT it.
 * Firebase's hosted page (<project>.firebaseapp.com/__/auth/action) completes
 * the action with that key, and the production rider app's key only works from
 * the Android app, so every rider verification/reset link failed there. This
 * page uses the website's own Firebase setup instead and ignores the link's
 * `apiKey`; the one-time code works with any key of the same project.
 *
 * Rollout: deploy the page, then point the project's email templates here
 * (Identity Toolkit config notification.sendEmail.callbackUri, or Console →
 * Authentication → Templates → Customize action URL). Links sent before that
 * still open the hosted page.
 *
 * Pure: no Firebase imports, so every decision is unit-tested.
 */

export const AUTH_ACTION_MODES = Object.freeze(["verifyEmail", "resetPassword", "recoverEmail"]);

/**
 * The action in a link's query string, or `{ kind: "invalid" }`.
 * Only `mode` and `oobCode` are read: `apiKey` is ignored (see above) and
 * `continueUrl` is never followed (no redirect to an address taken from a link).
 */
export function parseAuthAction(search) {
  const params = new URLSearchParams(typeof search === "string" ? search : "");
  const mode = params.get("mode") ?? "";
  const oobCode = (params.get("oobCode") ?? "").trim();
  if (!AUTH_ACTION_MODES.includes(mode) || !oobCode || oobCode.length > 512 || /\s/.test(oobCode)) {
    return { kind: "invalid" };
  }
  return { kind: "action", mode, oobCode };
}

const NEW_LINK = {
  verifyEmail: "Sign in again to get a new verification link: the web portal sends one on the Pending page, and the Rider app sends one when you sign in.",
  resetPassword: "Request a new link from Forgot Password on the sign-in page.",
  recoverEmail: "Contact your administrator if your sign-in email was changed without your knowledge.",
};

/** Firebase Auth error code → a sentence for the person holding the link. Never Firebase's own text. */
export function authActionErrorMessage(code, mode = "verifyEmail") {
  const next = NEW_LINK[mode] ?? NEW_LINK.verifyEmail;
  switch (code) {
    case "auth/expired-action-code":
      return `This link has expired. ${next}`;
    case "auth/invalid-action-code":
      return mode === "verifyEmail"
        ? `This link was already used or is no longer valid. If you opened it before, your email may already be verified, so try signing in. Otherwise: ${next}`
        : `This link was already used or is no longer valid. ${next}`;
    case "auth/user-disabled":
      return "This account is not active. Contact your administrator.";
    case "auth/user-not-found":
      return "This account no longer exists. Contact your administrator.";
    case "auth/weak-password":
      return "This password was rejected. Use 8 or more characters with uppercase and lowercase letters, a number, and a symbol.";
    case "auth/too-many-requests":
      return "Too many attempts. Please wait a moment and then try again.";
    case "auth/network-request-failed":
      return "Unable to connect. Check your internet connection and try again.";
    default:
      return `Something went wrong and nothing was changed. Please open the link again. If it keeps failing: ${next}`;
  }
}

/** The new password and its confirmation, checked with the same rules as registration. */
export function validateNewPassword(password, confirmPassword) {
  const value = typeof password === "string" ? password : "";
  const missing = passwordRequirements(value).filter((rule) => !rule.met);
  if (missing.length > 0) {
    return {
      ok: false,
      field: "password",
      message: `Your new password needs ${missing.map((rule) => rule.message).join(", ")}.`,
    };
  }
  if (value !== confirmPassword) {
    return { ok: false, field: "confirmPassword", message: "The two passwords do not match." };
  }
  return { ok: true, value };
}

export { MIN_PASSWORD_LENGTH };
