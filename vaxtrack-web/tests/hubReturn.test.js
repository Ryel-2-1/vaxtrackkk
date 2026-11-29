import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { hubReturnField } from "../src/services/hubReturnModel.js";
import { fetchHubReturn } from "../src/services/routeService.js";
import { hubReturnOf } from "../src/components/maps/hubReturn.js";

/**
 * The ride back to the hub (2026-11-28): routed once when a plan is saved,
 * stored on the order, drawn dashed on the Admin and Dispatcher maps.
 */

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8").replace(/\r\n/g, "\n");
const HUB = { latLng: [14.3123223, 121.0848667], name: "Puremart Zapote" };
const LAST = [14.3439, 121.0691];

test("the return is routed from the last stop to the hub with the same verified motorcycle routing", async () => {
  const calls = [];
  const fake = async (from, to) => {
    calls.push([from, to]);
    return { polyline: "abc_line", distanceMeters: 5100.4, durationSeconds: 839.6 };
  };
  const back = await fetchHubReturn(LAST, HUB, fake);
  assert.deepEqual(calls, [[LAST, HUB.latLng]]);
  assert.deepEqual(back, {
    polyline: "abc_line", distanceMeters: 5100, durationSeconds: 840,
    hubLat: HUB.latLng[0], hubLng: HUB.latLng[1], hubName: "Puremart Zapote",
  });
});

test("a return that cannot be routed never blocks the plan: it is simply absent", async () => {
  const refused = async () => { throw Object.assign(new Error("toll"), { code: "route-restricted" }); };
  assert.equal(await fetchHubReturn(LAST, HUB, refused), null);
  assert.equal(await fetchHubReturn(LAST, null, refused), null, "no hub set");
  assert.equal(await fetchHubReturn(null, HUB, refused), null, "no last stop");
  assert.equal(await fetchHubReturn(LAST, HUB, async () => ({ polyline: "" })), null, "no line");
});

test("only the known keys are stored, and a malformed return is not stored at all", () => {
  const stored = hubReturnField({ polyline: "x", distanceMeters: -4, durationSeconds: "60", hubLat: 14.3, hubLng: 121.08, hubName: "  Hub A  ", extra: "dropped" });
  assert.deepEqual(stored, { polyline: "x", distanceMeters: 0, durationSeconds: 60, hubLat: 14.3, hubLng: 121.08, hubName: "Hub A" });
  for (const bad of [null, {}, { polyline: "x" }, { polyline: "x", hubLat: 91, hubLng: 0 }, { polyline: "", hubLat: 1, hubLng: 1 }]) {
    assert.equal(hubReturnField(bad), null);
  }
});

test("the map draws the trip's return on a trip, else the route's, and the same object until it changes", () => {
  const tripReturn = { polyline: "trip_back", hubLat: 14.31, hubLng: 121.08, hubName: "" };
  const routeReturn = { polyline: "route_back", hubLat: 14.31, hubLng: 121.08, hubName: "Puremart Zapote" };
  const order = { tripReturn, routeReturn };
  assert.equal(hubReturnOf(order, true).polyline, "trip_back");
  assert.equal(hubReturnOf(order, true).hubName, "Hub", "unnamed hub");
  assert.equal(hubReturnOf(order, false).polyline, "route_back");
  assert.equal(hubReturnOf(order, true), hubReturnOf({ tripReturn }, true), "stable for one saved value");
  assert.equal(hubReturnOf({}, true), null);
});

test("every plan save routes the return, and a new route without one removes the old one", () => {
  const svc = read("src/services/orderService.js");
  assert.match(svc, /routeReturn: hubReturnField\(route\.returnRoute\) \?\? deleteField\(\)/);
  assert.match(svc, /tripReturn: tripReturn \?\? deleteField\(\)/);
  const planner = read("src/components/dispatch/DeparturePlanner.jsx");
  assert.match(planner, /const returnRoute = await fetchHubReturn\(stopLatLng\(ordered\.at\(-1\)\), hub\);/);
  assert.match(planner, /saveRiderTripRoute\(\{ \.\.\.route, stops: plannedEtas, returnRoute \}\)/);
  const geofence = read("src/pages/dispatcher/DispatcherGeofence.jsx");
  assert.match(geofence, /fetchHubReturn\(byId\.get\(result\.order\.at\(-1\)\)\?\.latLng, routing\.hub\)/);
  assert.match(geofence, /fetchHubReturn\(clinicLL, routing\.hub\)/);
  assert.match(geofence, /returnRoute=\{hubReturnOf\(selected, hasTrip\)\}/);
  // Admin sees it; the Med Rep tracking page does not carry it.
  assert.match(read("src/pages/admin/Deliveries.jsx"), /tripReturn: raw\.tripReturn \?\? null/);
  assert.doesNotMatch(read("src/pages/salesRep/SalesRepOrderTracking.jsx"), /tripReturn|routeReturn/);
});

test("a map torn down mid-load never blanks the page, and a re-created map draws the return again", () => {
  // Google refusing the key tears its map down while it is still starting;
  // an error from Google in that cleanup used to unmount the whole page.
  const google = read("src/components/maps/GoogleRouteMap.jsx");
  assert.match(google, /const detach = \(fn\) => \{\s*try \{\s*fn\(\);\s*\} catch \{/);
  assert.match(google, /if \(m\) detach\(\(\) => \{ m\.map = null; \}\);/);
  assert.match(google, /returnLineRef\.current = null;\s*hubRef\.current = null;/);
  // OpenStreetMap canvases forget the old map's return layers with the map.
  for (const page of ["src/components/LiveDeliveryMap.jsx", "src/pages/dispatcher/DispatcherGeofence.jsx"]) {
    assert.match(read(page), /routeLineRef\.current = null;[\s\S]{0,200}returnRefs\.current = \{ line: null, pin: null \};/, page);
  }
});

test("the map explains the dashed line in one line, and the rider stays above the hub pin", async () => {
  const { hubReturnText, RETURN_LINE_COLOR } = await import("../src/components/maps/hubReturn.js");
  assert.equal(hubReturnText({ hubName: "Puremart Zapote", distanceMeters: 2880, durationSeconds: 669 }),
    "Return to Puremart Zapote: 2.9 km · about 11 min (dashed blue line).");
  assert.equal(hubReturnText({ hubName: "Hub", distanceMeters: 0, durationSeconds: 0 }), "Return to Hub (dashed blue line).");
  assert.equal(hubReturnText(null), "");
  // Blue, not gray: the way back often runs on the green outbound line.
  assert.equal(RETURN_LINE_COLOR, "#2563eb");
  assert.match(read("src/components/maps/leafletHubReturn.js"), /zIndexOffset: -500/);
  assert.match(read("src/components/maps/GoogleRouteMap.jsx"), /hubRef\.current = new lib\.AdvancedMarkerElement\(\{ map \}\)/);
  // Shown under both staff maps, never on the Med Rep's.
  assert.match(read("src/pages/dispatcher/DispatcherGeofence.jsx"), /hubReturnText\(hubReturnOf\(selected, hasTrip\)\)/);
  assert.match(read("src/components/LiveDeliveryMap.jsx"), /\{returnRoute && <p className="ldm-muted tnum">\{hubReturnText\(returnRoute\)\}<\/p>\}/);
});
