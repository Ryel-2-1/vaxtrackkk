import { doc, serverTimestamp, setDoc } from "firebase/firestore";
import { auth, db } from "../firebase";
import { listenLive } from "./liveSnapshot.js";
import { logSafeError } from "./liveDataErrors.js";
import { UserMessageError } from "./userMessageError.js";
import {
  ORDERING_SETTINGS_COLLECTION,
  ORDERING_SETTINGS_DOC,
  validateOrderingSettings,
} from "./orderingSettings.js";

/**
 * Firestore side of the ordering settings (operationsSettings/ordering).
 * Admin, Dispatcher and Med Rep may read it; only Admin writes (firestore.rules).
 */
const settingsRef = () => doc(db, ORDERING_SETTINGS_COLLECTION, ORDERING_SETTINGS_DOC);

/** Live settings document, or null when none has been saved yet. */
export function subscribeOrderingSettings(callback, onError) {
  return listenLive(
    settingsRef(),
    (snap) => callback(snap.exists() ? snap.data() : null),
    (err) => {
      logSafeError("Ordering settings subscription", err);
      if (onError) onError(err);
    }
  );
}

/** Admin only. Validates first, so an invalid form never reaches the rules. */
export async function saveOrderingSettings(form) {
  const result = validateOrderingSettings(form);
  if (!result.ok) throw new UserMessageError("Check the minimum lead time.");
  const uid = auth.currentUser?.uid;
  if (!uid) throw new UserMessageError("Sign in again to save the ordering settings.");
  await setDoc(settingsRef(), {
    ...result.value,
    updatedAt: serverTimestamp(),
    updatedByUid: uid,
  });
  return result.value;
}
