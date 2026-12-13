import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  actorLabel,
  actorOptions,
  auditRow,
  csvRows,
  defaultRange,
  describeAction,
  detailLines,
  filterAuditRows,
  orderIdsOf,
  rangeBounds,
  safeCell,
  summarize,
  targetLabel,
} from "../src/services/auditTrailView.js";

const users = new Map([
  ["u-disp", { fullName: "Dispatcher Test", role: "dispatcher" }],
  ["u-rep", { name: "Sales Rep Testing", role: "salesrep" }],
  ["u-rider", { fullName: "Rider Test", role: "rider" }],
]);
const orderNumbers = new Map([["ord1", "VT-ORD-1-AAAA"]]);

test("every callable the server audits has a plain-words label (no 'Other' fallback)", () => {
  // functions/index.js: every `exports.X = callable(...)` that auditLog does not skip as read-only.
  const index = readFileSync(new URL("../functions/index.js", import.meta.url), "utf8");
  const audit = readFileSync(new URL("../functions/src/auditLog.js", import.meta.url), "utf8");
  const readOnly = new Set([...audit.matchAll(/^\s+"([A-Za-z]+)",$/gm)].map((m) => m[1]));
  const callables = [...index.matchAll(/^exports\.([A-Za-z]+) = callable\(/gm)].map((m) => m[1]);
  assert.ok(callables.length > 30, "found the callables");
  for (const name of callables) {
    if (readOnly.has(name)) continue;
    const d = describeAction(`callable.${name}`);
    assert.notEqual(d.category, "other", `${name} needs a label in auditTrailView.js`);
    assert.equal(d.recordedBy, "person");
  }
});

test("trigger and settings actions read as sentences", () => {
  assert.deepEqual(describeAction("dispatch.departed"), { category: "dispatch", label: "Order left with the rider", recordedBy: "system" });
  assert.equal(describeAction("pod.delivered").label, "Order marked delivered");
  assert.equal(describeAction("order.status.pending_dispatch").label, "Order status changed to Pending dispatch");
  assert.deepEqual(describeAction("config.updated.operationsSettings"), { category: "settings", label: "Changed operations settings", recordedBy: "system" });
  assert.equal(describeAction("callable.someNewThing").label, "Some new thing");
  assert.equal(describeAction("callable.someNewThing").category, "other");
  assert.equal(describeAction(undefined).label, "Unknown action");
});

test("who did it: name and role, System, or an unknown account", () => {
  assert.equal(actorLabel("u-disp", users), "Dispatcher Test (Dispatcher)");
  assert.equal(actorLabel("u-rep", users), "Sales Rep Testing (Med Rep)");
  assert.equal(actorLabel(null, users), "System");
  assert.equal(actorLabel("gone", users), "Unknown account");
});

test("records: order numbers when known, multi-order targets, staff names", () => {
  assert.equal(targetLabel({ targetType: "order", targetId: "ord1" }, { orderNumbers }), "VT-ORD-1-AAAA");
  assert.equal(targetLabel({ targetType: "order", targetId: "ord1+2" }, { orderNumbers }), "VT-ORD-1-AAAA and 2 more");
  assert.equal(targetLabel({ targetType: "order", targetId: "ord9" }, { orderNumbers }), "Order ord9");
  assert.equal(targetLabel({ targetType: "user", targetId: "u-rider" }, { usersById: users }), "Staff: Rider Test");
  assert.equal(targetLabel({ targetType: "inventory", targetId: "inv1" }), "Stock batch inv1");
  assert.equal(targetLabel({ targetType: null, targetId: null }), "—");
  const placed = { action: "callable.createOrderWithReservation", targetType: "request", targetId: "v_key123" };
  assert.equal(targetLabel(placed), "New order");
  assert.ok(detailLines(placed).includes("Request key: v_key123"));
  assert.deepEqual(orderIdsOf({ targetType: "order", targetId: "ord1+2" }), ["ord1"]);
  assert.deepEqual(orderIdsOf({ targetType: "user", targetId: "u" }), []);
});

test("details are plain lines, never raw JSON", () => {
  const status = detailLines({ details: { from: "assigned", to: "loading" }, source: "trigger", correlationId: "abc12345" });
  assert.deepEqual(status, ["Status: Assigned → Loading", "Recorded by: automatic record", "Reference: abc12345"]);
  const config = detailLines({
    details: { changedFields: ["minLeadMinutes"], before: { minLeadMinutes: 120 }, after: { minLeadMinutes: 60 } },
    errorCode: null,
    source: "trigger",
  });
  assert.equal(config[0], "minLeadMinutes: 120 → 60");
  const refused = detailLines({ errorCode: "requested-arrival-too-soon", source: "callable" });
  assert.deepEqual(refused, ["Reason code: requested-arrival-too-soon", "Recorded by: server action"]);
});

test("Manila date range: last 7 days by default, exclusive end, limits", () => {
  // 2026-12-13 10:00 Manila
  const now = Date.parse("2026-12-13T10:00:00+08:00");
  assert.deepEqual(defaultRange(now), { from: "2026-12-07", to: "2026-12-13" });
  const b = rangeBounds({ from: "2026-12-07", to: "2026-12-13" });
  assert.equal(b.fromMs, Date.parse("2026-12-07T00:00:00+08:00"));
  assert.equal(b.toMs, Date.parse("2026-12-14T00:00:00+08:00"));
  // Just before Manila midnight still counts as that day.
  assert.equal(defaultRange(Date.parse("2026-12-13T23:59:00+08:00")).to, "2026-12-13");
  assert.match(rangeBounds({ from: "2026-12-10", to: "2026-12-09" }).error, /on or after/);
  assert.match(rangeBounds({ from: "", to: "2026-12-09" }).error, /both/);
  assert.match(rangeBounds({ from: "2026-01-01", to: "2026-12-09" }).error, /92 days/);
});

const entries = [
  { id: "a", actorUid: "u-rep", action: "callable.createOrderWithReservation", targetType: "order", targetId: "ord1", outcome: "succeeded", correlationId: "corr-aaaa-1111", source: "callable", atMs: 3 },
  { id: "b", actorUid: "u-rep", action: "callable.cancelOrderWithInventoryRelease", targetType: "order", targetId: "ord1", outcome: "refused", errorCode: "reason-too-short", correlationId: "corr-bbbb-2222", source: "callable", atMs: 2 },
  { id: "c", actorUid: null, action: "pod.delivered", targetType: "order", targetId: "ord1", outcome: "succeeded", correlationId: "evt-cccc-3333", source: "trigger", atMs: 1 },
  { id: "d", actorUid: "u-disp", action: "callable.assignRiderToOrder", targetType: "order", targetId: "ord2", outcome: "weird", correlationId: "corr-dddd-4444", source: "callable", atMs: 0 },
];
const rows = entries.map((e) => auditRow(e, { usersById: users, orderNumbers }));

test("rows: an unknown outcome is shown as failed, never hidden", () => {
  assert.equal(rows[3].outcome, "failed");
  assert.equal(rows[0].target, "VT-ORD-1-AAAA");
  assert.equal(rows[0].reference, "corr-aaa");
});

test("filters: type, outcome, person (incl. System) and search by reference prefix", () => {
  assert.deepEqual(filterAuditRows(rows, { category: "delivery" }).map((r) => r.id), ["c"]);
  assert.deepEqual(filterAuditRows(rows, { outcome: "refused" }).map((r) => r.id), ["b"]);
  assert.deepEqual(filterAuditRows(rows, { actorUid: "system" }).map((r) => r.id), ["c"]);
  assert.deepEqual(filterAuditRows(rows, { actorUid: "u-disp" }).map((r) => r.id), ["d"]);
  assert.deepEqual(filterAuditRows(rows, { search: "corr-bbbb" }).map((r) => r.id), ["b"]);
  assert.deepEqual(filterAuditRows(rows, { search: "vt-ord-1" }).map((r) => r.id), ["a", "b", "c"]);
  assert.deepEqual(filterAuditRows(rows, { search: "reason-too-short" }).map((r) => r.id), ["b"]);
});

test("summary counts and the person list", () => {
  assert.deepEqual(summarize(rows), { total: 4, succeeded: 2, refused: 1, failed: 1 });
  assert.deepEqual(actorOptions(rows), [
    { value: "u-disp", label: "Dispatcher Test (Dispatcher)" },
    { value: "u-rep", label: "Sales Rep Testing (Med Rep)" },
    { value: "system", label: "System" },
  ]);
});

test("CSV cells cannot run as spreadsheet formulas", () => {
  assert.equal(safeCell("=HYPERLINK(1)"), "'=HYPERLINK(1)");
  assert.equal(safeCell("+63"), "'+63");
  assert.equal(safeCell("-1"), "'-1");
  assert.equal(safeCell("@x"), "'@x");
  assert.equal(safeCell("Rider Test"), "Rider Test");
  assert.equal(safeCell(null), "");
  const out = csvRows([{ ...rows[1], actor: "=evil()" }]);
  assert.equal(out[0][1], "'=evil()");
  assert.equal(out[0][4], "Refused");
  assert.equal(out[0][5], "reason-too-short");
});

test("the page reads auditLog through listenLive and is registered in the Admin shell", () => {
  const service = readFileSync(new URL("../src/services/auditTrailService.js", import.meta.url), "utf8");
  assert.match(service, /listenLive\(/);
  assert.match(service, /collection\(db, "auditLog"\)/);
  assert.doesNotMatch(service, /addDoc|setDoc|updateDoc|deleteDoc/, "the audit trail never writes");
  const app = readFileSync(new URL("../src/App.jsx", import.meta.url), "utf8");
  assert.match(app, /<Route path="\/admin\/audit-trail" element=\{<AuditTrail \/>\} \/>/);
  const page = readFileSync(new URL("../src/pages/admin/AuditTrail.jsx", import.meta.url), "utf8");
  assert.doesNotMatch(page, /<h1\b|<AdminSidebar|className="inventory-page/, "content only — the shell owns title and sidebar");
});
