import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import {
  CORRELATION_KEY,
  REUSE_WINDOW_MS,
  createCorrelationTracker,
  isCorrelationId,
  newCorrelationId,
  sendCorrelated,
} from "../src/services/auditCorrelation.js";

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8").replace(/\r\n/g, "\n");

function fixture() {
  let n = 0;
  let clock = 1_000_000;
  const tracker = createCorrelationTracker({
    newId: () => `corr-${String(++n).padStart(4, "0")}`,
    now: () => clock,
  });
  return { tracker, advance: (ms) => { clock += ms; } };
}

test("ids match the server's accepted format and are opaque and fresh", () => {
  const a = newCorrelationId();
  const b = newCorrelationId();
  assert.ok(isCorrelationId(a) && isCorrelationId(b));
  assert.equal(a.length, 32);
  assert.notEqual(a, b);
});

test("a retry of the same submission reuses its id; key order does not matter", async () => {
  const { tracker } = fixture();
  const sent = [];
  const failing = async (p) => { sent.push(p[CORRELATION_KEY]); throw new Error("network"); };
  await assert.rejects(sendCorrelated("setStaffStatus", { targetUid: "t1", status: "disabled" }, failing, tracker));
  await assert.rejects(sendCorrelated("setStaffStatus", { status: "disabled", targetUid: "t1" }, failing, tracker));
  assert.deepEqual(sent, ["corr-0001", "corr-0001"]);
});

test("a success ends the submission: the next identical action gets a new id", async () => {
  const { tracker } = fixture();
  const sent = [];
  const ok = async (p) => { sent.push(p[CORRELATION_KEY]); return { data: true }; };
  await sendCorrelated("setStaffStatus", { targetUid: "t1", status: "disabled" }, ok, tracker);
  await sendCorrelated("setStaffStatus", { targetUid: "t1", status: "approved" }, ok, tracker);
  await sendCorrelated("setStaffStatus", { targetUid: "t1", status: "disabled" }, ok, tracker);
  assert.deepEqual(sent, ["corr-0001", "corr-0002", "corr-0003"]);
});

test("a changed payload, another callable, or an old failure starts a new submission", async () => {
  const { tracker, advance } = fixture();
  const sent = [];
  const failing = async (p) => { sent.push(p[CORRELATION_KEY]); throw new Error("refused"); };
  const tryIt = (name, payload) => assert.rejects(sendCorrelated(name, payload, failing, tracker));
  await tryIt("setStaffRole", { targetUid: "t1", role: "dispatcher" });
  await tryIt("setStaffRole", { targetUid: "t1", role: "rider" });       // changed: new
  await tryIt("setStaffStatus", { targetUid: "t1", status: "disabled" }); // other callable: new
  await tryIt("setStaffRole", { targetUid: "t1", role: "rider" });       // retry of #2: reused
  advance(REUSE_WINDOW_MS + 1);
  await tryIt("setStaffRole", { targetUid: "t1", role: "rider" });       // too late: new
  assert.deepEqual(sent, ["corr-0001", "corr-0002", "corr-0003", "corr-0002", "corr-0004"]);
});

test("the payload reaches the server unchanged apart from the reserved key", async () => {
  const { tracker } = fixture();
  let got;
  const payload = { requestId: "req-abc-123456789", inventoryId: "inv1", expectedQuantity: 10, newQuantity: 7 };
  await sendCorrelated("correctStockQuantity", payload, async (p) => { got = p; return {}; }, tracker);
  const { [CORRELATION_KEY]: id, ...rest } = got;
  assert.deepEqual(rest, payload, "requestId and every field untouched");
  assert.equal(id, "corr-0001");
  assert.equal(CORRELATION_KEY in payload, false, "the caller's object is not mutated");
});

test("staff status, reopen, role and Correct Stock send through the correlation helper", () => {
  const staff = read("src/services/staffAccountCallables.js");
  assert.match(staff, /setStaffStatus = \(targetUid, status\) => runCorrelated\("setStaffStatus"/);
  assert.match(staff, /reopenStaffApplication = \(targetUid, reason\) =>\s*runCorrelated\("setStaffStatus"/);
  assert.match(staff, /setStaffRole = \(targetUid, role\) => runCorrelated\("setStaffRole"/);
  assert.match(staff, /sendCorrelated\(name, payload, \(tagged\) => call\(name\)\(tagged\)\)/);
  const inv = read("src/services/inventoryRemovalService.js");
  assert.match(inv, /correct: correlated\("correctStockQuantity", httpsCallable\(fns, "correctStockQuantity"\)\)/);
});

test("every state-changing callable the web calls is correlated; read-only ones are left alone", () => {
  // Mirrors functions/src/auditLog.js READ_ONLY_CALLABLES.
  const readOnly = new Set([
    "getOrderMedRepNames", "listMedRepDoctorAddresses", "getCancelledShipmentAudit",
    "getStaffEmailVerification", "previewRiderRecovery", "getReservationProvenance", "getSalesReport",
    "getSuggestedOrders",
  ]);
  const serverSrc = read("functions/src/auditLog.js");
  for (const name of readOnly) assert.ok(serverSrc.includes(`"${name}"`), `${name} is read-only on the server too`);

  const plain = [];
  const seen = [];
  for (const file of readdirSync(new URL("../src/services/", import.meta.url)).filter((f) => f.endsWith(".js") && f !== "auditCorrelation.js")) {
    const src = read(`src/services/${file}`);
    // httpsCallable(fns, "x") and httpsCallable(getFunctions(app, R), "x").
    for (const m of src.matchAll(/(correlated\(\s*"[A-Za-z]+",\s*)?httpsCallable\((?:[^()]|\([^()]*\))*?"([A-Za-z]+)"\)/g)) {
      seen.push(m[2]);
      if (!m[1] && !readOnly.has(m[2])) plain.push(`${file}: ${m[2]}`);
    }
  }
  assert.ok(seen.length >= 26, `the scan finds every named callable (${seen.length})`);
  assert.deepEqual(plain, [], "wrap these with correlated(name, httpsCallable(...))");

  // Wrappers that take the callable name as an argument.
  for (const file of ["destinationCorrectionService.js", "zeroRateRequests.js"]) {
    assert.match(read(`src/services/${file}`), /correlated\(name, httpsCallable\(getFunctions\(app, "asia-southeast1"\), name\)\)/, file);
  }
  const staff = read("src/services/staffAccountCallables.js");
  assert.deepEqual([...staff.matchAll(/\brun\("([A-Za-z]+)"/g)].map((m) => m[1]), ["getStaffEmailVerification"], "only the read-only staff call is uncorrelated");
});
