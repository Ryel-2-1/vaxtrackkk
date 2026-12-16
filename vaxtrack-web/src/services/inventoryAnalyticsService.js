import { collection, doc, serverTimestamp, setDoc } from "firebase/firestore";
import { auth, db } from "../firebase";
import { analyticsConfigPayload } from "./inventoryAnalytics";
import { UserMessageError } from "./userMessageError.js";
import { logSafeError } from "./liveDataErrors.js";
import { listenLive } from "./liveSnapshot.js";

/**
 * The busy-season settings behind the suggested orders: read live (Admin only —
 * firestore.rules) and saved per vaccine. The suggestions themselves come from
 * the server (suggestedOrdersService.js); nothing in this file can touch
 * inventory, orders, reservations, prices or invoices.
 */

const CONFIG = "inventoryAnalyticsConfig";

/** Map vaccineId → stored configuration. */
export function subscribeAnalyticsConfigs(callback, onError) {
  return listenLive(
    collection(db, CONFIG),
    (snap) => callback(new Map(snap.docs.map((d) => [d.id, d.data()]))),
    (err) => {
      logSafeError("Analytics configuration subscription", err);
      onError?.(err);
    }
  );
}

/**
 * Save one vaccine's busy season. Validated here and again by the
 * rules; stamped with server time and the signed-in Admin's uid (the rules
 * refuse any other uid or time). Used the next time suggestions are worked out.
 */
export async function saveAnalyticsConfig(vaccineId, form) {
  const checked = analyticsConfigPayload(vaccineId, form);
  if (!checked.ok) throw new UserMessageError(checked.error);
  const uid = auth.currentUser?.uid;
  if (!uid) throw new UserMessageError("You must be signed in to change analytics configuration.");
  await setDoc(doc(db, CONFIG, vaccineId), {
    ...checked.value,
    updatedAt: serverTimestamp(),
    updatedByUid: uid,
  });
}
