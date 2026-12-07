"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { planSkuBackfill, applyPlanToItems } = require("../src/skuBackfill");

const vaccines = [
  { id: "vRab", data: { internalSku: "rab0000ip01" } },
  { id: "vFlu", data: {} },
];
const batches = [{ id: "inv1", data: { vaccineId: "vRab" } }];
const orders = [
  { id: "o1", data: { items: [{ productKey: "vRab", quantity: 2 }, { productKey: "vRab", sku: "OLD-CODE", quantity: 1 }] } },
  { id: "o2", data: { items: [{ inventoryId: "inv1", quantity: 1 }, { productKey: "vFlu", quantity: 3 }, { name: "Rabies", quantity: 1 }] } },
];

test("plans only lines without a SKU, from deterministic product links, never overwriting", () => {
  const plan = planSkuBackfill({ orders, vaccines, batches });
  assert.deepEqual(plan.updates, [
    { orderId: "o1", changes: [{ lineIndex: 0, vaccineId: "vRab", sku: "RAB0000IP01" }] },
    { orderId: "o2", changes: [{ lineIndex: 0, vaccineId: "vRab", sku: "RAB0000IP01" }] },
  ]);
  assert.deepEqual(plan.skipped, { alreadyHasSku: 1, unresolved: 1, productWithoutSku: 1 });
  assert.equal(plan.lineCount, 2);
});

test("applying the plan touches only planned lines, marks the source, and a second run plans nothing", () => {
  const plan = planSkuBackfill({ orders, vaccines, batches });
  const after = orders.map(({ id, data }) => {
    const u = plan.updates.find((x) => x.orderId === id);
    return { id, data: { ...data, items: u ? applyPlanToItems(data.items, u.changes) : data.items } };
  });
  assert.deepEqual(after[0].data.items[0], { productKey: "vRab", quantity: 2, sku: "RAB0000IP01", skuSource: "backfill-catalog" });
  assert.equal(after[0].data.items[1].sku, "OLD-CODE", "an existing SKU is never changed");
  assert.equal(after[1].data.items[2].sku, undefined, "an unresolvable line is left alone");
  assert.equal(planSkuBackfill({ orders: after, vaccines, batches }).lineCount, 0);
});
