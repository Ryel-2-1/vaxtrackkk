/**
 * PROTOTYPE: Realtime Database as the source of the latest Rider GPS fix,
 * against the Database emulator with database.rules.prototype.json.
 * Run: npm run test:rtdb-prototype   (never touches staging or production)
 *
 * Proves: rider ownership, scoped reads (Admin/Dispatcher all, Med Rep only a
 * listed viewer, rider only self), out-of-order and replayed fixes refused,
 * offline reconnect (a queued old fix is refused, presence drops on
 * disconnect), and that a stale fix is readable but not trusted by the
 * existing server stale check.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { initializeTestEnvironment, assertFails, assertSucceeds } from "@firebase/rules-unit-testing";

const require = createRequire(import.meta.url);
const { toRiderLocation, accessMirror } = require("../functions/src/rtdbLiveLocation.js");
const { trustworthyFixMs } = require("../functions/src/riderLocationStale.js");

const [host, port] = (process.env.FIREBASE_DATABASE_EMULATOR_HOST || "127.0.0.1:9010").split(":");
const TS = { ".sv": "timestamp" };

const env = await initializeTestEnvironment({
  projectId: "demo-vaxtrack-rtdb",
  database: { host, port: Number(port), rules: readFileSync(new URL("../database.rules.prototype.json", import.meta.url), "utf8") },
});

const db = (uid) => (uid ? env.authenticatedContext(uid) : env.unauthenticatedContext()).database();
const fix = (over = {}) => ({
  capturedAt: Date.now() - 2000, serverAt: TS, trackingState: "active", source: "geolocator", schemaVersion: 1,
  lat: 14.5995, lng: 120.9842, accuracyM: 12, ...over,
});

async function reset() {
  await env.clearDatabase();
  const access = accessMirror({
    users: [
      { id: "r1", data: { role: "rider", status: "approved" } },
      { id: "r2", data: { role: "rider", status: "approved" } },
      { id: "rOff", data: { role: "rider", status: "disabled" } },
      { id: "rArch", data: { role: "rider", status: "approved", archivedAtMs: 1 } },
      { id: "adm", data: { role: "admin", status: "approved" } },
      { id: "disp", data: { role: "dispatcher", status: "approved" } },
      { id: "rep1", data: { role: "salesrep", status: "approved" } },
      { id: "rep2", data: { role: "salesrep", status: "approved" } },
    ],
    viewers: [{ id: "r1", data: { viewerUids: ["rep1"] } }],
  });
  await env.withSecurityRulesDisabled((ctx) => ctx.database().ref("access").set(access));
}

test.after(async () => {
  await env.cleanup();
});

test("a rider writes only their own live fix, and only while approved and not archived", async () => {
  await reset();
  await assertSucceeds(db("r1").ref("riderLive/r1").set(fix()));
  await assertFails(db("r1").ref("riderLive/r2").set(fix()));
  await assertFails(db("rOff").ref("riderLive/rOff").set(fix()));
  await assertFails(db("rArch").ref("riderLive/rArch").set(fix()));
  await assertFails(db("adm").ref("riderLive/r1").set(fix({ capturedAt: Date.now() })));
  await assertFails(db(null).ref("riderLive/r1").set(fix()));
  // Nobody but the server writes the access mirror.
  await assertFails(db("r1").ref("access/riders/rOff").set(true));
  await assertFails(db("adm").ref("access/staff/rep1").set("admin"));
});

test("shape: required fields, ranges, server time, no extra fields, ended carries no coordinates", async () => {
  await reset();
  const r1 = db("r1").ref("riderLive/r1");
  await assertFails(r1.set(fix({ lat: 91 })));
  await assertFails(r1.set(fix({ accuracyM: -1 })));
  await assertFails(r1.set(fix({ serverAt: Date.now() }))); // serverAt must be the server's clock
  await assertFails(r1.set(fix({ capturedAt: Date.now() + 10 * 60 * 1000 })), "not in the future");
  await assertFails(r1.set(fix({ capturedAt: Date.now() - 2 * 60 * 60 * 1000 })), "not older than an hour");
  await assertFails(r1.set(fix({ clinicName: "x" })));
  await assertFails(r1.set(fix({ source: "manual" })));
  const { lat, lng, accuracyM, ...noCoords } = fix();
  void lat; void lng; void accuracyM;
  await assertFails(r1.set(noCoords), "an active fix needs coordinates");
  await assertSucceeds(r1.set({ ...noCoords, trackingState: "ended", capturedAt: Date.now() - 1000 }));
  await assertFails(r1.set(fix({ trackingState: "ended", capturedAt: Date.now() })), "ended must not carry coordinates");
});

test("scoped reads: Admin and Dispatcher all riders; a Med Rep only a rider they may view; a rider only self", async () => {
  await reset();
  await db("r1").ref("riderLive/r1").set(fix());
  await db("r2").ref("riderLive/r2").set(fix());
  await assertSucceeds(db("adm").ref("riderLive").get());
  await assertSucceeds(db("disp").ref("riderLive").get());
  await assertSucceeds(db("rep1").ref("riderLive/r1").get());
  await assertFails(db("rep1").ref("riderLive/r2").get());
  await assertFails(db("rep1").ref("riderLive").get(), "no enumeration");
  await assertFails(db("rep2").ref("riderLive/r1").get());
  await assertSucceeds(db("r1").ref("riderLive/r1").get());
  await assertFails(db("r1").ref("riderLive/r2").get());
  await assertFails(db("r1").ref("riderLive").get());
  await assertFails(db(null).ref("riderLive/r1").get());
  await assertFails(db("adm").ref("access").get(), "the mirror is server-only");
});

test("out-of-order: an older or equal capture never overwrites a newer one", async () => {
  await reset();
  const ref = db("r1").ref("riderLive/r1");
  const t = Date.now() - 1000;
  await assertSucceeds(ref.set(fix({ capturedAt: t })));
  await assertFails(ref.set(fix({ capturedAt: t - 5000, lat: 10 })));
  await assertFails(ref.set(fix({ capturedAt: t, lat: 10 })));
  await assertSucceeds(ref.set(fix({ capturedAt: t + 500 })));
  const stored = (await db("adm").ref("riderLive/r1").get()).val();
  assert.equal(stored.capturedAt, t + 500);
  assert.equal(stored.lat, 14.5995);
});

test("offline reconnect: a fix queued while offline is refused if a newer one landed meanwhile; presence drops on disconnect", async () => {
  await reset();
  const phone = db("r1");
  const t0 = Date.now() - 30000;
  // Presence with an onDisconnect, as the app would set it.
  await assertSucceeds(phone.ref("riderPresence/r1").set({ online: true, at: TS }));
  await phone.ref("riderPresence/r1").onDisconnect().set({ online: false, at: TS });

  phone.goOffline();
  const queued = phone.ref("riderLive/r1").set(fix({ capturedAt: t0 })); // captured offline, sent later
  // Meanwhile a second device (or the same rider after a reinstall) reports a newer fix.
  await assertSucceeds(db("r1").ref("riderLive/r1").set(fix({ capturedAt: t0 + 20000 })));
  const presence = (await db("adm").ref("riderPresence/r1").get()).val();
  assert.equal(presence.online, false, "the server ran the onDisconnect");
  phone.goOnline();
  await assertFails(queued);
  assert.equal((await db("adm").ref("riderLive/r1").get()).val().capturedAt, t0 + 20000);
  // Back online, a new fix goes through and presence comes back.
  await assertSucceeds(phone.ref("riderLive/r1").set(fix({ capturedAt: Date.now() })));
  await assertSucceeds(phone.ref("riderPresence/r1").set({ online: true, at: TS }));
});

test("stale: an old-but-valid fix is readable, and the existing server stale check refuses to trust it", async () => {
  await reset();
  await assertSucceeds(db("r1").ref("riderLive/r1").set(fix({ capturedAt: Date.now() - 50 * 60 * 1000 })));
  const value = (await db("disp").ref("riderLive/r1").get()).val();
  const loc = toRiderLocation("r1", value);
  assert.equal(trustworthyFixMs(loc), null, "written long after capture: replayed, not live");
  await assertSucceeds(db("r1").ref("riderLive/r1").set(fix({ capturedAt: Date.now() - 1000 })));
  const fresh = toRiderLocation("r1", (await db("disp").ref("riderLive/r1").get()).val());
  assert.ok(trustworthyFixMs(fresh) > 0);
});
