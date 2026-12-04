import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import {
  MIN_LEAD_LIMITS,
  orderingFormValues,
  orderingSettingsOf,
  validateOrderingSettings,
} from "../src/services/orderingSettings.js";

const require = createRequire(import.meta.url);
const server = require("../functions/src/orderingSettings.js");

test("the browser reads the saved lead time exactly as the server does", () => {
  assert.deepEqual(MIN_LEAD_LIMITS, server.MIN_LEAD_LIMITS);
  for (const doc of [null, {}, { minLeadMinutes: 0 }, { minLeadMinutes: 90 }, { minLeadMinutes: 720 },
    { minLeadMinutes: 721 }, { minLeadMinutes: -5 }, { minLeadMinutes: 30.5 }, { minLeadMinutes: "60" }]) {
    assert.deepEqual(orderingSettingsOf(doc), server.orderingSettingsOf(doc), JSON.stringify(doc));
  }
});

test("the Admin form accepts whole minutes from 0 to 720 and nothing else", () => {
  assert.deepEqual(orderingFormValues(null), { minLeadMinutes: "120" });
  assert.deepEqual(orderingFormValues({ minLeadMinutes: 45 }), { minLeadMinutes: "45" });
  assert.deepEqual(validateOrderingSettings({ minLeadMinutes: " 90 " }).value, { minLeadMinutes: 90 });
  assert.deepEqual(validateOrderingSettings({ minLeadMinutes: "0" }).value, { minLeadMinutes: 0 });
  for (const bad of ["", "-1", "721", "1.5", "abc", null]) {
    const r = validateOrderingSettings({ minLeadMinutes: bad });
    assert.equal(r.ok, false, String(bad));
    assert.match(r.errors.minLeadMinutes, /minimum lead time/i);
  }
});

test("the rules allow exactly what the form saves, and Med Reps may read only this document", () => {
  const rules = readFileSync(new URL("../firestore.rules", import.meta.url), "utf8");
  assert.match(rules, /d.minLeadMinutes is int && d.minLeadMinutes >= 0 && d.minLeadMinutes <= 720/);
  assert.match(rules, /settingId == 'ordering' && isSalesRep()/);
});

test("the server reads the saved lead time inside the order transaction, for new orders only", () => {
  const ops = readFileSync(new URL("../functions/src/operations.js", import.meta.url), "utf8");
  const read = ops.indexOf("tx.get(orderingSettingsRef(db))");
  assert.ok(read > ops.indexOf("No committed order exists under this key"), "after the replay branch");
  assert.ok(read < ops.indexOf("normalizeRequestedArrival(requestedArrival, { requestedDeliveryDate, now, minLeadMinutes })"));
});
