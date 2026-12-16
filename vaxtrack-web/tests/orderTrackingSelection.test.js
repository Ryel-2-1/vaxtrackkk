import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { inTrackingTab, selectionForTab } from "../src/services/orderTrackingSelection.js";

const orders = [
  { id: "done", statusKey: "delivered" },
  { id: "late", statusKey: "delivery_failed" },
  { id: "new", statusKey: "pending_dispatch" },
  { id: "void", statusKey: "cancelled" },
];

test("the panel opens on the tab's first order, not the newest of any status", () => {
  assert.equal(selectionForTab(orders, "active", null), "late");
  assert.equal(selectionForTab(orders, "history", null), "done");
});

test("changing tabs keeps an order that is in the tab and replaces one that is not", () => {
  assert.equal(selectionForTab(orders, "active", "new"), "new");
  assert.equal(selectionForTab(orders, "history", "new"), "done");
  assert.equal(selectionForTab([orders[0]], "active", "done"), "");
});

test("a failed delivery is still open", () => {
  assert.equal(inTrackingTab(orders[1], "active"), true);
});

test("a panel the user closed stays closed when the list updates", () => {
  const page = readFileSync(new URL("../src/pages/salesRep/SalesRepOrderTracking.jsx", import.meta.url), "utf8");
  assert.match(page, /useState\(null\);/);
  assert.match(page, /setSelectedOrderId\(\(current\) => current \?\? \(selectionForTab\(normalized, "active"\) \|\| null\)\)/);
});
