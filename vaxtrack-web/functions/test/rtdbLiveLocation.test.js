"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const L = require("../src/rtdbLiveLocation");
const { trustworthyFixMs } = require("../src/riderLocationStale");

const NOW = Date.parse("2026-12-06T04:00:00Z");
const fix = (over = {}) => ({
  capturedAt: NOW - 5000, serverAt: NOW, trackingState: "active", source: "geolocator", schemaVersion: 1,
  lat: 14.5995, lng: 120.9842, accuracyM: 12, ...over,
});

test("access mirror: approved riders and staff only; archived, disabled and unknown accounts are absent", () => {
  const m = L.accessMirror({
    users: [
      { id: "r1", data: { role: "rider", status: "approved" } },
      { id: "r2", data: { role: "rider", status: "disabled" } },
      { id: "r3", data: { role: "rider", status: "disabled", archivedAtMs: 1 } },
      { id: "r4", data: { role: "rider", status: "approved", archivedAtMs: 1 } },
      { id: "a1", data: { role: "admin", status: "approved" } },
      { id: "d1", data: { role: "Dispatcher", status: " approved " } },
      { id: "m1", data: { role: "salesrep", status: "approved" } },
      { id: "m2", data: { role: "salesrep", status: "pending" } },
    ],
    viewers: [
      { id: "r1", data: { viewerUids: ["m1", "m2", "ghost"] } },
      { id: "r2", data: { viewerUids: ["m1"] } },
    ],
  });
  assert.deepEqual(m.riders, { r1: true });
  assert.deepEqual(m.staff, { a1: "admin", d1: "dispatcher" });
  assert.deepEqual(m.viewers, { r1: { m1: true } }, "a pending Med Rep and a disabled rider's viewers are dropped");
});

test("an RTDB fix reads like a riderLocations fix, so the stale check is reused unchanged", () => {
  const loc = L.toRiderLocation("r1", fix());
  assert.equal(loc.latitude, 14.5995);
  assert.equal(loc.accuracyMeters, 12);
  assert.equal(trustworthyFixMs(loc), NOW - 5000);
  // A fix replayed from an offline queue (written long after capture) is not trusted.
  assert.equal(trustworthyFixMs(L.toRiderLocation("r1", fix({ capturedAt: NOW - 10 * 60 * 1000 }))), null);
  // Ended: no coordinates.
  const ended = L.toRiderLocation("r1", { ...fix({ trackingState: "ended" }), lat: 1, lng: 1 });
  assert.equal(ended.latitude, null);
  assert.equal(trustworthyFixMs(ended), null);
  assert.equal(L.toRiderLocation("r1", { lat: 1 }), null);
  assert.equal(L.toRiderLocation("r1", fix({ mocked: true })).mockedLocation, true);
});

test("transition: proof of delivery stays on Firestore unless the mode is switched", () => {
  const fs = { latitude: 14.5995, longitude: 120.9842, capturedAt: { toMillis: () => NOW - 60000 } };
  const rt = L.toRiderLocation("r1", fix({ lat: 14.6004, capturedAt: NOW - 1000 }));
  assert.equal(L.chooseLiveFix({ firestore: fs, rtdb: rt }).origin, "firestore", "default");
  const cmp = L.chooseLiveFix({ firestore: fs, rtdb: rt, mode: "compare" });
  assert.equal(cmp.fix, fs);
  assert.equal(cmp.comparison.capturedLeadMs, 59000);
  assert.ok(Math.abs(cmp.comparison.distanceM - 100) < 2, String(cmp.comparison.distanceM));
  assert.equal(L.chooseLiveFix({ firestore: fs, rtdb: rt, mode: "rtdb" }).origin, "rtdb", "newer capture wins");
  const older = L.toRiderLocation("r1", fix({ capturedAt: NOW - 120000 }));
  assert.equal(L.chooseLiveFix({ firestore: fs, rtdb: older, mode: "rtdb" }).origin, "firestore");
  assert.equal(L.chooseLiveFix({ firestore: null, rtdb: null, mode: "rtdb" }).fix, null);
  assert.throws(() => L.chooseLiveFix({ mode: "both" }));
});
