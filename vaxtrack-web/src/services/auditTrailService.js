import { collection, documentId, getDocs, limit, orderBy, query, where } from "firebase/firestore";
import { db } from "../firebase";
import { listenLive } from "./liveSnapshot.js";
import { logSafeError } from "./liveDataErrors.js";

/**
 * Admin Audit Trail reads. `auditLog` is readable by an approved Admin only
 * and is written only by the server (firestore.rules), so this module only
 * reads. The model lives in auditTrailView.js.
 */

/** Newest entries shown for one date range; the page says so when it is reached. */
export const AUDIT_ENTRY_LIMIT = 1000;

/**
 * Live entries with fromMs <= atMs < toMs, newest first. A range and an
 * orderBy on the same single field need no composite index.
 */
export function subscribeAuditLog({ fromMs, toMs }, onData, onError) {
  const q = query(
    collection(db, "auditLog"),
    where("atMs", ">=", fromMs),
    where("atMs", "<", toMs),
    orderBy("atMs", "desc"),
    limit(AUDIT_ENTRY_LIMIT)
  );
  return listenLive(
    q,
    (snap) => onData(snap.docs.map((d) => ({ ...d.data(), id: d.id }))),
    (err) => {
      logSafeError("Audit log subscription", err);
      if (onError) onError(err);
    }
  );
}

/** Firestore allows up to 30 values in an `in` filter. */
const IN_LIMIT = 30;

/**
 * Order numbers for the given order document ids: Map<orderId, orderNumber>.
 * Ids that no longer exist, or have no number, are left out.
 */
export async function fetchOrderNumbers(orderIds) {
  const ids = [...new Set((orderIds || []).filter((id) => typeof id === "string" && id && !id.includes("/")))];
  const found = new Map();
  for (let i = 0; i < ids.length; i += IN_LIMIT) {
    const chunk = ids.slice(i, i + IN_LIMIT);
    const snap = await getDocs(query(collection(db, "orders"), where(documentId(), "in", chunk)));
    for (const d of snap.docs) {
      const number = d.data()?.orderNumber;
      if (typeof number === "string" && number) found.set(d.id, number);
    }
  }
  return found;
}
