import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import {
  DISPATCHER_TRANSITIONS,
  ORDER_STATUSES,
  RIDER_TRANSITIONS,
  STATUS_LABELS,
  TERMINAL_STATUSES,
} from "../src/services/orderWorkflow.js";

// Cross-contract: the Dart policy must not drift from the JavaScript one.
//
// The Rider app cannot import orderWorkflow.js, so lib/utils/order_workflow.dart
// carries an equivalent. Two hand-maintained copies of a security-relevant
// matrix will diverge unless something fails when they do — this is that
// something. It parses the Dart source and compares every table.

const here = dirname(fileURLToPath(import.meta.url));
const dartPath = join(here, "..", "..", "vaxtrack_mobile", "lib", "utils", "order_workflow.dart");
const dart = readFileSync(dartPath, "utf8");

/** Parse `const List<String> name = [ 'a', 'b' ];` */
function parseDartList(name) {
  const re = new RegExp(`const\\s+List<String>\\s+${name}\\s*=\\s*\\[([\\s\\S]*?)\\];`);
  const match = dart.match(re);
  assert.ok(match, `could not find Dart list ${name}`);
  return [...match[1].matchAll(/'([^']*)'/g)].map((m) => m[1]);
}

/** Parse `const Map<String, List<String>> name = { 'k': ['a'], … };` */
function parseDartMapOfLists(name) {
  const re = new RegExp(`const\\s+Map<String,\\s*List<String>>\\s+${name}\\s*=\\s*\\{([\\s\\S]*?)\\n\\};`);
  const match = dart.match(re);
  assert.ok(match, `could not find Dart map ${name}`);
  const out = {};
  for (const entry of match[1].matchAll(/'([a-z_]+)'\s*:\s*\[([^\]]*)\]/g)) {
    out[entry[1]] = [...entry[2].matchAll(/'([^']*)'/g)].map((m) => m[1]);
  }
  return out;
}

/** Parse `const Map<String, String> name = { 'k': 'v', … };` */
function parseDartMapOfStrings(name) {
  const re = new RegExp(`const\\s+Map<String,\\s*String>\\s+${name}\\s*=\\s*\\{([\\s\\S]*?)\\n\\};`);
  const match = dart.match(re);
  assert.ok(match, `could not find Dart map ${name}`);
  const out = {};
  for (const entry of match[1].matchAll(/'([a-z_]+)'\s*:\s*'([^']*)'/g)) {
    out[entry[1]] = entry[2];
  }
  return out;
}

test("the Dart file is actually parseable — the harness itself is honest", () => {
  // If these ever come back empty the comparisons below would pass vacuously.
  assert.ok(parseDartList("kOrderStatuses").length > 0);
  assert.ok(Object.keys(parseDartMapOfLists("kRiderTransitions")).length > 0);
  assert.ok(Object.keys(parseDartMapOfStrings("kStatusLabels")).length > 0);
});

test("canonical statuses match between Dart and JavaScript", () => {
  assert.deepEqual(parseDartList("kOrderStatuses"), [...ORDER_STATUSES]);
});

test("terminal statuses match between Dart and JavaScript", () => {
  assert.deepEqual(parseDartList("kTerminalStatuses"), [...TERMINAL_STATUSES]);
});

test("the dispatcher matrix matches between Dart and JavaScript", () => {
  const dartTable = parseDartMapOfLists("kDispatcherTransitions");
  assert.deepEqual(Object.keys(dartTable).sort(), [...ORDER_STATUSES].sort());
  for (const status of ORDER_STATUSES) {
    assert.deepEqual(
      dartTable[status],
      [...DISPATCHER_TRANSITIONS[status]],
      `dispatcher: ${status}`
    );
  }
});

test("the rider matrix matches between Dart and JavaScript", () => {
  const dartTable = parseDartMapOfLists("kRiderTransitions");
  assert.deepEqual(Object.keys(dartTable).sort(), [...ORDER_STATUSES].sort());
  for (const status of ORDER_STATUSES) {
    assert.deepEqual(
      dartTable[status],
      [...RIDER_TRANSITIONS[status]],
      `rider: ${status}`
    );
  }
});

test("status labels match between Dart and JavaScript", () => {
  assert.deepEqual(parseDartMapOfStrings("kStatusLabels"), { ...STATUS_LABELS });
});

test("the Dart rider surface exposes no loading or dispatch transition", () => {
  const riderTable = parseDartMapOfLists("kRiderTransitions");
  assert.deepEqual(riderTable.assigned, [], "rider cannot act on an assigned order");
  assert.deepEqual(riderTable.loading, [], "rider cannot act on a loading order");
  assert.ok(!riderTable.in_transit.includes("cancelled"), "rider cannot cancel");
  assert.ok(!riderTable.delayed.includes("cancelled"), "rider cannot cancel");
});

test("the Flutter service exposes no loading, dispatch or arbitrary status write", () => {
  const servicePath = join(here, "..", "..", "vaxtrack_mobile", "lib", "services", "delivery_service.dart");
  const service = readFileSync(servicePath, "utf8");

  // Method declarations, not the explanatory comment that records their removal.
  assert.doesNotMatch(service, /Future<void>\s+startLoading\s*\(/);
  assert.doesNotMatch(service, /Future<void>\s+startTransit\s*\(/);
  assert.doesNotMatch(service, /Future<void>\s+updateStatus\s*\(/);

  // The four that remain, each taking the current status so it can validate.
  assert.match(service, /Future<void>\s+reportDelay\(String orderId, String currentStatus, String reason\)/);
  assert.match(service, /Future<void>\s+resumeTransit\(String orderId, String currentStatus\)/);
  assert.match(service, /Future<void>\s+markDelivered\(String orderId, String currentStatus\)/);
  assert.match(
    service,
    // Plus the optional audit correlation id an offline record passes.
    /Future<void>\s+reportDeliveryFailure\(\s*String orderId, String currentStatus, String reason, \{String\? correlationId\}\)/
  );

  // Each validates before writing.
  const calls = service.match(/assertTransition\(kActorRider,/g) ?? [];
  assert.equal(calls.length, 4, "every rider write validates its transition");

  // The failure report runs on the SERVER (it moves reserved stock to
  // return-pending), which stamps its fields and takes the reporter from the
  // authenticated call — the client sends only the order id and the reason.
  assert.match(service, /httpsCallable\('reportDeliveryFailure'\)/);
  assert.match(service, /\{'orderId': orderId, 'reason': checked\.value\}/);
  assert.doesNotMatch(service, /'deliveryFailedByUid'/);
  assert.match(service, /FirebaseAuth\.instance\.currentUser\?\.uid/);

  // Server timestamps and audit identity are unchanged for the writes that
  // remain client-side.
  assert.match(service, /'delayedAt': FieldValue\.serverTimestamp\(\)/);
  assert.match(service, /'startedAt': FieldValue\.serverTimestamp\(\)/);
  assert.match(service, /_auditFields\(\)/);

  // `deliveredAt` is no longer stamped here. Completing a delivery consumes
  // reserved stock, so it moved to a trusted callable in workflow checkpoint 5
  // and the server stamps every field. The client keeps only its local
  // transition check and must NOT write the status itself.
  assert.doesNotMatch(service, /'deliveredAt': FieldValue\.serverTimestamp\(\)/);
  assert.doesNotMatch(service, /'status': 'delivered'/);
  assert.match(service, /markOrderDeliveredWithInventoryConsumption/);
  assert.match(service, /httpsCallable/);
});

test("the Flutter detail screen offers no loading or transit control", () => {
  const screenPath = join(here, "..", "..", "vaxtrack_mobile", "lib", "screens", "delivery_detail_screen.dart");
  const screen = readFileSync(screenPath, "utf8");

  assert.ok(!screen.includes("'Start Loading'"), "Start Loading must be gone");
  assert.ok(!screen.includes("'Start Transit'"), "Start Transit must be gone");
  assert.ok(!screen.includes("canStartLoading"));
  assert.ok(!screen.includes("canStartTransit"));

  // The approved rider actions, and the waiting states.
  assert.match(screen, /'Resume Transit'/);
  // Proof and completion are ONE action now; the separate button is gone. Its
  // label is the shared constant (one line beside "Report Delay").
  assert.match(screen, /kSubmitAndCompleteLabel/);
  const button = readFileSync(join(here, "..", "..", "vaxtrack_mobile", "lib", "widgets", "rider_action_button.dart"), "utf8");
  assert.match(button, /const String kSubmitAndCompleteLabel = 'Submit Proof & Complete';/);
  assert.ok(!screen.includes("'Complete Delivery'"), "no separate Complete Delivery button");
  assert.match(screen, /'Report Delay'/);
  assert.match(screen, /'Report Delivery Failure'/);
  assert.match(screen, /isAwaitingLoading/);
  assert.match(screen, /isAwaitingDispatch/);
  assert.match(screen, /isDeliveryFailed/, "the awaiting-dispatcher state");
  assert.match(screen, /Awaiting dispatcher action/);
});

test("the Flutter app stops location tracking when a delivery fails", () => {
  // Tracking is owned app-wide by the rider tracking controller, which tracks
  // only orders in kTrackedOrderStatuses. The rider has stopped carrying a
  // failed order, so streaming their position against it would record
  // movement unrelated to the delivery: delivery_failed must not be tracked,
  // and must end navigation.
  const mobile = join(here, "..", "..", "vaxtrack_mobile", "lib");
  const contract = readFileSync(join(mobile, "tracking", "tracking_contract.dart"), "utf8");
  const tracked = contract.match(/const List<String> kTrackedOrderStatuses = \[([\s\S]*?)\];/);
  assert.ok(tracked);
  assert.deepEqual([...tracked[1].matchAll(/'([^']+)'/g)].map((m) => m[1]), ["assigned", "loading", "in_transit", "delayed"]);
  const navigable = contract.match(/const List<String> kNavigableOrderStatuses = \[([^\]]*)\];/);
  assert.equal(navigable[1].includes("delivery_failed"), false);
  // The detail screen no longer runs a tracker of its own.
  const screen = readFileSync(join(mobile, "screens", "delivery_detail_screen.dart"), "utf8");
  assert.equal(/LocationService|startTracking|stopTracking/.test(screen), false);
});

test("awaiting-dispatcher statuses match between Dart and JavaScript", () => {
  assert.deepEqual(parseDartList("kAwaitingDispatcherStatuses"), ["delivery_failed"]);
});
