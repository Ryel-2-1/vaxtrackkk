# Live Rider GPS on Realtime Database — prototype (emulator only)

Status: prototype. `database.rules.prototype.json` is **not** referenced by `firebase.json`, so no normal deploy ships it; there is no RTDB instance on staging or production.

## Today's path (traced 2026-12-06)

1. **Write.** The rider app writes `riderLocations/{uid}` (Firestore) on every fix: owner-only, strict shape, `capturedAt` must move forward, within −1 h / +2 min of server time, `updatedAt == request.time`, `activeOrderId` must be assigned to the rider (`firestore.rules validRiderLocation`).
2. **Server.** `trackRiderLocation` (trigger) records the trail (`riderLocationTrails`, TTL 4 h), deviation (500 m for 3 min), arrival proximity and stale-location alerts (`riderLocationStale.js`: a fix written > 2 min after capture is a replay; > 10 min without a trustworthy fix is stale).
3. **Web.** Live Tracking, Geofence and the Med Rep tracker listen to `riderLocations` (Admin/Dispatcher list; a Med Rep only riders in `riderLocationViewers`).
4. **Proof of delivery.** `validateDeliveryCompletionGeofence` / completion read `riderLocations` on the server: inside the clinic radius, accuracy ≤ 100 m, fix ≤ 3 min old, not mocked. Offline completion compares against the server trail.

Cost driver: one Firestore write + one trigger invocation + N listener reads per fix per watcher.

## Prototype

| Path | Written by | Read by |
|---|---|---|
| `riderLive/{uid}` latest fix `{ capturedAt, serverAt, trackingState, source, schemaVersion, lat, lng, accuracyM, headingDeg?, speedMps?, mocked?, activeOrderId? }` | that rider, if `access/riders/{uid}` | the rider; Admin/Dispatcher (whole node); a Med Rep listed in `access/viewers/{uid}` |
| `riderPresence/{uid}` `{ online, at }` + `onDisconnect` | that rider | Admin/Dispatcher |
| `access/riders`, `access/staff`, `access/viewers` | **server only** (Admin SDK) | nobody (rules) |

RTDB rules cannot read Firestore, so access is a server-maintained mirror: `functions/src/rtdbLiveLocation.js accessMirror()` derives it from `users` (approved and not archived only) and `riderLocationViewers`. In production it would be kept by triggers on those two collections.

`toRiderLocation()` turns an RTDB fix into the `riderLocations` shape, so `trustworthyFixMs`, the stale check and the geofence decision are reused unchanged. `chooseLiveFix({ firestore, rtdb, mode })`:
- `firestore` (default): today's behaviour; **proof of delivery stays here throughout the transition**;
- `compare`: still Firestore, plus how much later/earlier and how far the RTDB fix is (for measurement);
- `rtdb`: the later-captured of the two.

### Tested (`npm run test:rtdb-prototype`, database emulator port 9010, project `demo-vaxtrack-rtdb`)

- ownership: only your own node; disabled, archived, unauthenticated, or Admin writing for a rider are refused; nobody writes `access`;
- shape: ranges, server time, no extra fields, an active fix needs coordinates, `ended` has none;
- scoped reads: Admin/Dispatcher all; Med Rep only a listed rider and no enumeration; rider only self;
- out-of-order: older or equal capture refused, newer accepted;
- offline reconnect: a fix queued offline is refused when a newer one landed meanwhile; `onDisconnect` marks presence offline; writes resume after reconnect;
- stale: an old-but-valid fix is readable but the existing server stale check does not trust it.

Plus unit tests `functions/test/rtdbLiveLocation.test.js` (mirror, conversion, mode switch).

## Rollout (if the measurements justify it)

1. **Instance + rules on staging** (`asia-southeast1`), access-mirror triggers deployed, rules deployed. Decision needed (new service, small cost).
2. **Dual write.** Rider app writes Firestore as today **and** RTDB. Nothing reads RTDB yet. Ship as a staging APK.
3. **Measure 1–2 weeks** (below) with `chooseLiveFix(..., "compare")` logged from the geofence check.
4. **Web reads RTDB** for the live map (Admin/Dispatcher, then Med Rep), Firestore listener removed. Firestore writes drop to e.g. one per minute (trail, deviation and stale still run from them, or move to an RTDB trigger).
5. **Proof of delivery** switches to `rtdb` mode only after step 3 shows no regressions (completion refusals, accuracy, staleness).

**Rollback** at any step: the app still writes Firestore until step 4 is finished for a full release; switch the web back to the Firestore listener and the geofence mode back to `firestore` (one constant). The RTDB data is disposable (latest fix only).

## What to measure before deciding

| Measure | How | Decision threshold (proposal) |
|---|---|---|
| Firestore cost attributable to tracking | billing export, reads/writes on `riderLocations*` | worth changing if > ~30% of the bill |
| Fix-to-screen latency | `serverAt` vs dispatcher's receive time, both paths | RTDB should be ≥ 30% faster to matter |
| Missed/rejected fixes | rule denials per path, offline replays | RTDB must not lose more |
| Geofence outcome agreement | `compare` mode: same allow/refuse in ≥ 99.5% of completions | required before step 5 |
| Battery / data on the phone | two 20-minute locked-screen rides, both builds | no worse |

**Smaller setup or another platform?** At ~8 trips a day and a handful of riders, the current Firestore path is probably cheaper to keep than to migrate: RTDB adds a second database, a second rules language, an access mirror and triggers to keep in sync. Recommend RTDB only if the measurements show Firestore tracking cost or latency is a real problem. A different platform (e.g. a dedicated tracking service or MQTT broker) is only worth it at fleet sizes far beyond the client's; it would also move proof-of-delivery data out of Firebase, which needs its own privacy review.
