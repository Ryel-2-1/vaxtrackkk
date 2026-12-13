"use strict";

/**
 * PROTOTYPE (2026-12-06, emulator only): Realtime Database as the source of
 * a Rider's LATEST live GPS fix. Nothing here is exported from index.js or
 * deployed; firebase.json does not reference database.rules.prototype.json.
 * See docs/backend-pass-2026-12/rtdb-live-gps.md for rollout and rollback.
 *
 * Today: the Rider app writes riderLocations/{uid} (Firestore) every fix;
 * firestore.rules check owner, shape, and that capturedAt only moves forward;
 * trackRiderLocation (trigger) records the trail, deviation and staleness; the
 * web listens to riderLocations; proof of delivery (deliveryGeofence.js) reads
 * riderLocations + the trail on the server.
 *
 * Prototype shape:
 *   riderLive/{uid}      { capturedAt (ms), serverAt (ServerValue.TIMESTAMP),
 *                          trackingState, source, schemaVersion, lat, lng,
 *                          accuracyM, headingDeg?, speedMps?, mocked?, activeOrderId? }
 *   riderPresence/{uid}  { online, at } — the app sets onDisconnect → online:false
 *   access/...           a SERVER-maintained mirror (Admin SDK only), because
 *                        RTDB rules cannot read Firestore:
 *                          access/riders/{uid}: true          approved, not archived riders
 *                          access/staff/{uid}: "admin"|"dispatcher"
 *                          access/viewers/{riderUid}/{uid}: true  from riderLocationViewers
 *
 * TRANSITION. Proof of delivery keeps reading Firestore (mode "firestore")
 * until the RTDB path has been measured; "compare" returns the Firestore fix
 * plus how far the RTDB fix differs, for measurement only. "rtdb" (later)
 * takes the newer of the two.
 */

const LIVE_MODES = Object.freeze(["firestore", "compare", "rtdb"]);
const EARTH_RADIUS_M = 6371008.8;
const DEG = Math.PI / 180;

const clean = (v) => (typeof v === "string" ? v.trim().toLowerCase() : "");
const isArchived = (u) => u?.archivedAt != null || Number.isFinite(u?.archivedAtMs);

/**
 * The /access tree from users [{ id, data }] and riderLocationViewers
 * [{ id: riderUid, data: { viewerUids } }]. Only approved, non-archived
 * accounts appear; anything else is simply absent (= no access).
 */
function accessMirror({ users = [], viewers = [] }) {
  const riders = {};
  const staff = {};
  const approved = new Set();
  for (const { id, data } of users) {
    if (clean(data?.status) !== "approved" || isArchived(data)) continue;
    const role = clean(data?.role);
    approved.add(id);
    if (role === "rider") riders[id] = true;
    else if (role === "admin" || role === "dispatcher") staff[id] = role;
  }
  const viewerTree = {};
  for (const { id: riderUid, data } of viewers) {
    if (!riders[riderUid]) continue;
    const list = Array.isArray(data?.viewerUids) ? data.viewerUids : [];
    const allowed = list.filter((v) => typeof v === "string" && approved.has(v));
    if (allowed.length) viewerTree[riderUid] = Object.fromEntries(allowed.map((v) => [v, true]));
  }
  return { riders, staff, viewers: viewerTree };
}

const tsLike = (ms) => (Number.isFinite(ms) ? { toMillis: () => ms } : null);

/**
 * An RTDB fix in the riderLocations shape, so the existing server logic
 * (riderLocationStale.trustworthyFixMs, deliveryGeofence) reads it unchanged:
 * serverAt → updatedAt, capturedAt → capturedAt, lat/lng/accuracyM →
 * latitude/longitude/accuracyMeters. Null for a missing or malformed value.
 */
function toRiderLocation(uid, value) {
  if (!value || typeof value !== "object") return null;
  if (!Number.isFinite(value.capturedAt) || !Number.isFinite(value.serverAt)) return null;
  const ended = value.trackingState === "ended";
  return {
    riderUid: uid,
    latitude: ended ? null : (Number.isFinite(value.lat) ? value.lat : null),
    longitude: ended ? null : (Number.isFinite(value.lng) ? value.lng : null),
    accuracyMeters: ended ? null : (Number.isFinite(value.accuracyM) ? value.accuracyM : null),
    headingDegrees: Number.isFinite(value.headingDeg) ? value.headingDeg : null,
    speedMps: Number.isFinite(value.speedMps) ? value.speedMps : null,
    capturedAt: tsLike(value.capturedAt),
    updatedAt: tsLike(value.serverAt),
    trackingState: value.trackingState ?? null,
    activeOrderId: typeof value.activeOrderId === "string" ? value.activeOrderId : null,
    source: value.source ?? null,
    schemaVersion: value.schemaVersion ?? null,
    ...(typeof value.mocked === "boolean" ? { mockedLocation: value.mocked } : {}),
    origin: "rtdb",
  };
}

const ms = (v) => (v && typeof v.toMillis === "function" ? v.toMillis() : null);

function distanceM(a, b) {
  if (![a?.latitude, a?.longitude, b?.latitude, b?.longitude].every(Number.isFinite)) return null;
  const dLat = (b.latitude - a.latitude) * DEG;
  const dLng = (b.longitude - a.longitude) * DEG;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.latitude * DEG) * Math.cos(b.latitude * DEG) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(h)));
}

/**
 * The fix the server should trust for live decisions.
 *   firestore  the Firestore fix, unchanged (today's behaviour; POD default)
 *   compare    the Firestore fix + { comparison } for measurement
 *   rtdb       whichever of the two was CAPTURED later (ties → Firestore)
 * [firestore] is riderLocations data; [rtdb] is toRiderLocation output.
 */
function chooseLiveFix({ firestore = null, rtdb = null, mode = "firestore" }) {
  if (!LIVE_MODES.includes(mode)) throw new Error(`unknown live mode: ${mode}`);
  if (mode === "firestore") return { fix: firestore, origin: firestore ? "firestore" : null };
  if (mode === "compare") {
    return {
      fix: firestore,
      origin: firestore ? "firestore" : null,
      comparison: {
        rtdbPresent: Boolean(rtdb),
        firestorePresent: Boolean(firestore),
        capturedLeadMs: rtdb && firestore && ms(rtdb.capturedAt) !== null && ms(firestore.capturedAt) !== null
          ? ms(rtdb.capturedAt) - ms(firestore.capturedAt) : null,
        distanceM: rtdb && firestore ? distanceM(firestore, rtdb) : null,
      },
    };
  }
  const a = ms(firestore?.capturedAt);
  const b = ms(rtdb?.capturedAt);
  if (b !== null && (a === null || b > a)) return { fix: rtdb, origin: "rtdb" };
  return { fix: firestore, origin: firestore ? "firestore" : null };
}

module.exports = { LIVE_MODES, accessMirror, toRiderLocation, chooseLiveFix, distanceM };
