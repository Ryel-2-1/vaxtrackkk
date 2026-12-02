"use strict";

// The staging-only negative-stock QA fixture (scripts/qaNegativeStockFixture.mjs).

const test = require("node:test");
const assert = require("node:assert/strict");

const load = () => import("../scripts/qaNegativeStockFixture.mjs");

test("the QA fixture refuses every project except staging (emulator demo projects allowed)", async () => {
  const { parseOptions } = await load();
  const args = (p) => ["--project", p, "--batch", "QA-NEGSTOCK-01"];
  assert.throws(() => parseOptions(args("vaxtrack-bef1b"), {}), /vaxtrack-staging only/);
  assert.throws(() => parseOptions(args("anything-else"), {}), /vaxtrack-staging only/);
  assert.throws(() => parseOptions(args("demo-vaxtrack-x"), {}), /vaxtrack-staging only/, "demo projects only with the emulator");
  assert.throws(() => parseOptions(args("vaxtrack-staging"), { FIRESTORE_EMULATOR_HOST: "127.0.0.1:8080" }), /EMULATOR_HOST is set/);
  assert.equal(parseOptions(args("demo-vaxtrack-x"), { FIRESTORE_EMULATOR_HOST: "127.0.0.1:8080" }).mode, "dry-run");
  assert.deepEqual(parseOptions(args("vaxtrack-staging"), {}), { project: "vaxtrack-staging", batch: "QA-NEGSTOCK-01", mode: "dry-run" });
});

test("the QA fixture only touches QA- batches and needs an exact confirmation to write", async () => {
  const { parseOptions } = await load();
  const base = ["--project", "vaxtrack-staging"];
  assert.throws(() => parseOptions([...base], {}), /--batch is required/);
  assert.throws(() => parseOptions([...base, "--batch", "BT-2026-2912"], {}), /must start with "QA-"/);
  assert.throws(() => parseOptions([...base, "--batch", "QA-1", "--apply"], {}), /requires --confirm QA-1/);
  assert.throws(() => parseOptions([...base, "--batch", "QA-1", "--apply", "--confirm", "QA-2"], {}), /requires --confirm QA-1/);
  assert.throws(() => parseOptions([...base, "--batch", "QA-1", "--apply", "--restore", "--confirm", "QA-1"], {}), /not both/);
  assert.equal(parseOptions([...base, "--batch", "QA-1", "--apply", "--confirm", "QA-1"], {}).mode, "apply");
  assert.equal(parseOptions([...base, "--batch", "QA-1", "--restore", "--confirm", "QA-1"], {}).mode, "restore");
});

test("the fixture leaves the order's reservation uncovered and nothing available", async () => {
  const { planFixture } = await load();
  const plan = planFixture({ quantity: 10, reservedQuantity: 10, heldByOrder: 10 });
  assert.deepEqual(plan.original, { quantity: 10, reservedQuantity: 10 });
  assert.deepEqual(plan.corrupted, { quantity: 5, reservedQuantity: 5 });
  assert.ok(plan.corrupted.reservedQuantity < 10, "reserved no longer covers the order");
  assert.equal(plan.corrupted.quantity - plan.corrupted.reservedQuantity, 0, "nothing is available to other orders");
  assert.deepEqual(planFixture({ quantity: 12, reservedQuantity: 2, heldByOrder: 2 }).corrupted, { quantity: 1, reservedQuantity: 1 });
});

test("the fixture refuses a batch that is not in a clean starting state", async () => {
  const { planFixture } = await load();
  assert.throws(() => planFixture({ quantity: 10, reservedQuantity: 1, heldByOrder: 1 }), /at least 2 vials/);
  assert.throws(() => planFixture({ quantity: 10, reservedQuantity: 6, heldByOrder: 4 }), /not in a clean starting state/);
  assert.throws(() => planFixture({ quantity: 3, reservedQuantity: 4, heldByOrder: 4 }), /On hand is already below reserved/);
  assert.throws(() => planFixture({ quantity: "10", reservedQuantity: 4, heldByOrder: 4 }), /not whole numbers/);
});

test("only active reservations count toward the batch's holders", async () => {
  const { holdersOf } = await load();
  const docs = [
    { id: "o1", orderId: "o1", status: "reserved", items: [{ inventoryId: "inv", quantity: 6 }, { inventoryId: "inv", quantity: 4 }, { inventoryId: "other", quantity: 9 }] },
    { id: "o2", orderId: "o2", status: "released", items: [{ inventoryId: "inv", quantity: 3 }] },
    { id: "o3", orderId: "o3", status: "consumed", items: [{ inventoryId: "inv", quantity: 2 }] },
  ];
  assert.deepEqual([...holdersOf(docs, "inv")], [["o1", 10]]);
});
