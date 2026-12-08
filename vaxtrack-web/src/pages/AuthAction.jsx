import { useEffect, useRef, useState } from "react";
import { Link, useLocation } from "react-router-dom";
import { AlertCircle, ArrowRight, CheckCircle2, Eye, EyeOff, Loader2, Lock } from "lucide-react";
import {
  applyActionCode,
  checkActionCode,
  confirmPasswordReset,
  verifyPasswordResetCode,
} from "firebase/auth";
import { auth } from "../firebase";
import { authActionErrorMessage, parseAuthAction, validateNewPassword } from "../services/authAction";
import { passwordStrength } from "../services/registration";
import "./Auth.css";

/**
 * /auth/action: VaxTrack's handler for Firebase email links (verify email,
 * set or reset a password, undo an email change). Uses the website's own
 * Firebase setup, never the key inside the link; see services/authAction.js.
 */
function AuthAction() {
  const location = useLocation();
  const [action] = useState(() => parseAuthAction(location.search));
  // checking | verified | recovered | reset-form | reset-done | error
  const [view, setView] = useState(action.kind === "invalid" ? "error" : "checking");
  const [error, setError] = useState(
    action.kind === "invalid" ? "This link is incomplete. Open it again from the email, or copy the whole address into your browser." : ""
  );
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [fieldError, setFieldError] = useState(null); // { field, message }
  const [saving, setSaving] = useState(false);
  const startedRef = useRef(false);

  useEffect(() => {
    // Once per page load (StrictMode runs effects twice in development, and a
    // one-time code must not be spent twice).
    if (action.kind !== "action" || startedRef.current) return;
    startedRef.current = true;
    const fail = (err) => {
      setError(authActionErrorMessage(err?.code, action.mode));
      setView("error");
    };
    if (action.mode === "verifyEmail") {
      applyActionCode(auth, action.oobCode)
        .then(() => auth.currentUser?.reload().catch(() => {}))
        .then(() => setView("verified"), fail);
    } else if (action.mode === "resetPassword") {
      // Only checks the code; it is spent when the new password is saved.
      verifyPasswordResetCode(auth, action.oobCode).then((address) => {
        setEmail(address);
        setView("reset-form");
      }, fail);
    } else if (action.mode === "recoverEmail") {
      checkActionCode(auth, action.oobCode)
        .then((info) => {
          setEmail(info?.data?.email ?? "");
          return applyActionCode(auth, action.oobCode);
        })
        .then(() => setView("recovered"), fail);
    }
  }, [action]);

  const strength = passwordStrength(password);

  const savePassword = async (e) => {
    e.preventDefault();
    if (saving) return;
    const check = validateNewPassword(password, confirmPassword);
    if (!check.ok) {
      setFieldError({ field: check.field, message: check.message });
      document.getElementById(check.field === "password" ? "action-password" : "action-confirm-password")?.focus();
      return;
    }
    setFieldError(null);
    setSaving(true);
    try {
      await confirmPasswordReset(auth, action.oobCode, check.value);
      setPassword("");
      setConfirmPassword("");
      setView("reset-done");
    } catch (err) {
      if (err?.code === "auth/weak-password") {
        setFieldError({ field: "password", message: authActionErrorMessage(err.code, "resetPassword") });
      } else {
        setError(authActionErrorMessage(err?.code, "resetPassword"));
        setView("error");
      }
    } finally {
      setSaving(false);
    }
  };

  const describedBy = (field) =>
    [field === "password" ? "action-password-strength" : null, fieldError?.field === field ? "action-field-error" : null]
      .filter(Boolean)
      .join(" ") || undefined;

  return (
    <div className="auth-page forgot-page">
      {view === "checking" && (
        <div className="auth-card forgot-card success-card" role="status" aria-live="polite">
          <div className="success-icon"><Loader2 size={28} className="auth-action-spin" aria-hidden="true" /></div>
          <h2>Checking your link…</h2>
        </div>
      )}

      {view === "verified" && (
        <div className="auth-card forgot-card success-card" role="status">
          <div className="success-icon"><CheckCircle2 size={28} aria-hidden="true" /></div>
          <h2>Your email is verified</h2>
          <p>An administrator can now review and approve your account.</p>
          <p>Riders: sign in from the VaxTrack Rider app. Office staff: sign in here.</p>
          <Link to="/login" className="primary-auth-btn success-login-btn">
            Go to Sign In
            <ArrowRight size={16} />
          </Link>
        </div>
      )}

      {view === "recovered" && (
        <div className="auth-card forgot-card success-card" role="status">
          <div className="success-icon"><CheckCircle2 size={28} aria-hidden="true" /></div>
          <h2>Your sign-in email was restored</h2>
          <p>{email ? `The account uses ${email} again.` : "The account uses its previous email again."} If you did not ask for the change, reset your password and tell your administrator.</p>
          <Link to="/forgot-password" className="primary-auth-btn success-login-btn">
            Reset Password
            <ArrowRight size={16} />
          </Link>
        </div>
      )}

      {view === "reset-form" && (
        <div className="auth-card forgot-card">
          <div className="auth-brand forgot-brand">
            <h1>VaxTrack</h1>
            <p>Set a New Password</p>
          </div>
          <form className="auth-form" onSubmit={savePassword} noValidate>
            <h2 className="forgot-title">Choose your password</h2>
            {email && <p className="forgot-subtitle">For {email}</p>}

            <label htmlFor="action-password">New Password</label>
            <div className="auth-input">
              <Lock size={16} aria-hidden="true" />
              <input
                id="action-password"
                type={showPassword ? "text" : "password"}
                value={password}
                onChange={(e) => {
                  setPassword(e.target.value);
                  if (fieldError?.field === "password") setFieldError(null);
                }}
                aria-invalid={fieldError?.field === "password" ? "true" : undefined}
                aria-describedby={describedBy("password")}
                disabled={saving}
                autoComplete="new-password"
              />
              <button
                type="button"
                className="icon-ghost"
                onClick={() => setShowPassword((prev) => !prev)}
                aria-label={showPassword ? "Hide password" : "Show password"}
              >
                {showPassword ? <EyeOff size={16} /> : <Eye size={16} />}
              </button>
            </div>
            <div id="action-password-strength" className={`register-password-strength is-${strength.tone}`}>
              <span aria-live="polite">{strength.label}</span>
              <div className="register-password-meter" role="progressbar" aria-label="Password strength" aria-valuemin={0} aria-valuemax={100} aria-valuenow={strength.percent} aria-valuetext={strength.label}>
                <span style={{ width: `${strength.percent}%` }} />
              </div>
            </div>

            <label htmlFor="action-confirm-password">Confirm New Password</label>
            <div className="auth-input">
              <Lock size={16} aria-hidden="true" />
              <input
                id="action-confirm-password"
                type={showPassword ? "text" : "password"}
                value={confirmPassword}
                onChange={(e) => {
                  setConfirmPassword(e.target.value);
                  if (fieldError?.field === "confirmPassword") setFieldError(null);
                }}
                aria-invalid={fieldError?.field === "confirmPassword" ? "true" : undefined}
                aria-describedby={describedBy("confirmPassword")}
                disabled={saving}
                autoComplete="new-password"
              />
            </div>

            {fieldError && (
              <div id="action-field-error" className="auth-error" role="alert">
                {fieldError.message}
              </div>
            )}

            <button className="primary-auth-btn" type="submit" disabled={saving}>
              {saving ? "Saving…" : "Save Password"}
              <ArrowRight size={16} />
            </button>
          </form>
        </div>
      )}

      {view === "reset-done" && (
        <div className="auth-card forgot-card success-card" role="status">
          <div className="success-icon"><CheckCircle2 size={28} aria-hidden="true" /></div>
          <h2>Password saved</h2>
          <p>Sign in with your new password. Riders: use the VaxTrack Rider app.</p>
          <Link to="/login" className="primary-auth-btn success-login-btn">
            Go to Sign In
            <ArrowRight size={16} />
          </Link>
        </div>
      )}

      {view === "error" && (
        <div className="auth-card forgot-card success-card">
          <div className="success-icon auth-action-error-icon"><AlertCircle size={28} aria-hidden="true" /></div>
          <h2>This link didn&apos;t work</h2>
          <p role="alert">{error}</p>
          <Link to="/login" className="primary-auth-btn success-login-btn">
            Go to Sign In
            <ArrowRight size={16} />
          </Link>
        </div>
      )}
    </div>
  );
}

export default AuthAction;
