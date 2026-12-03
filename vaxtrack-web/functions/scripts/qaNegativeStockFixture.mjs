/**
 * STAGING-ONLY QA fixture: negative-stock protection.
 *
 * Makes ONE QA batch's counters inconsistent with the order that holds it, so
 * QA can check — through the normal staging screens — that cancelling or
 * delivering that order is refused and no stock figure changes.
 *
 * What it changes (and nothing else): on the batch, reservedQuantity and
 * quantity (on hand) are lowered BELOW the order's reservation. Available
 * becomes 0, so no other order can be allocated to the batch while the
 * fixture is in place. The original figures are saved in qaFixtures/{id} and
 * --restore puts them back.
 *
 * Expected server behaviour (functions/src/policy.js settleBatch): cancel and
 * delivery both refuse with `inventory-invariant-broken` ("This batch's
 * reserved figure does not cover the order and needs admin review.") and the
 * whole transaction rolls back — the batch, the order and the reservation keep
 * their values.
 *
 * Prepare in the staging web app first (normal screens):
 *   1. Admin → Add Stock: a batch whose Batch ID starts with "QA-"
 *      (e.g. QA-NEGSTOCK-01), e.g. 10 vials.
 *   2. Med Rep → Place Order: order that batch (e.g. 10 vials) so it is fully
 *      reserved by that one order.
 *
 *   # dry run (reads only): shows the batch, the order holding it, the plan
 *   node scripts/qaNegativeStockFixture.mjs --project vaxtrack-staging --batch QA-NEGSTOCK-01
 *   # make it inconsistent
 *   node scripts/qaNegativeStockFixture.mjs --project vaxtrack-staging --batch QA-NEGSTOCK-01 --apply --confirm QA-NEGSTOCK-01
 *   # after QA: put the original figures back
 *   node scripts/qaNegativeStockFixture.mjs --project vaxtrack-staging --batch QA-NEGSTOCK-01 --restore --confirm QA-NEGSTOCK-01
 *
 * Credentials: Application Default Credentials for an account with Firestore
 * access on vaxtrack-staging (`gcloud auth application-default login`), or
 * the Firestore emulator via FIRESTORE_EMULATOR_HOST.
 *
 * Guards: refuses every project except vaxtrack-staging (an emulator run is
 * allowed for testing); the batch ID must start with "QA-"; --apply/--restore
 * need --confirm equal to the batch ID; the batch must be held by exactly one
 * active order; it refuses to apply twice and refuses to restore figures that
 * changed after the fixture was applied (that would itself be a finding).
 */
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

const require = createRequire(import.meta.url);

export const ALLOWED_PROJECT = "vaxtrack-staging";
export const BATCH_PREFIX = "QA-";
const FIXTURES = "qaFixtures";

/** Command-line options, validated. Throws (refusing) on anything unsafe. */
export function parseOptions(argv, env = process.env) {
  const value = (name) => {
    const i = argv.indexOf(name);
    return i >= 0 && i + 1 < argv.length && !argv[i + 1].startsWith("--") ? argv[i + 1] : null;
  };
  const project = value("--project");
  const emulator = Boolean(env.FIRESTORE_EMULATOR_HOST);
  if (!project) throw new Error("--project is required.");
  if (project !== ALLOWED_PROJECT && !(emulator && project.startsWith("demo-vaxtrack-"))) {
    throw new Error(`Refusing: this QA fixture is for --project ${ALLOWED_PROJECT} only.`);
  }
  if (project === ALLOWED_PROJECT && emulator) {
    throw new Error("Refusing: FIRESTORE_EMULATOR_HOST is set — unset it to target staging, or use a demo-vaxtrack-* project.");
  }
  const batch = value("--batch");
  if (!batch) throw new Error("--batch is required.");
  if (!batch.startsWith(BATCH_PREFIX)) throw new Error(`Refusing: the batch ID must start with "${BATCH_PREFIX}".`);
  const apply = argv.includes("--apply");
  const restore = argv.includes("--restore");
  if (apply && restore) throw new Error("Use --apply or --restore, not both.");
  if ((apply || restore) && value("--confirm") !== batch) {
    throw new Error(`Refusing: ${apply ? "--apply" : "--restore"} requires --confirm ${batch}`);
  }
  return { project, batch, mode: apply ? "apply" : restore ? "restore" : "dry-run" };
}

const isCount = (n) => Number.isSafeInteger(n) && n >= 0;

/**
 * The inconsistent figures for a batch held by `heldByOrder` units of one
 * order: reserved and on hand both drop to `heldByOrder - shortfall`, so the
 * reservation is no longer covered and nothing is available.
 */
export function planFixture({ quantity, reservedQuantity, heldByOrder }) {
  if (!isCount(quantity) || !isCount(reservedQuantity)) throw new Error("The batch's quantity/reservedQuantity are not whole numbers — fix the batch first.");
  if (!isCount(heldByOrder) || heldByOrder < 2) throw new Error("The order must reserve at least 2 vials of this batch.");
  if (reservedQuantity !== heldByOrder) {
    throw new Error(`The batch shows ${reservedQuantity} reserved but the order holds ${heldByOrder} — the batch is not in a clean starting state.`);
  }
  if (quantity < reservedQuantity) throw new Error("On hand is already below reserved — the batch is not in a clean starting state.");
  const shortfall = Math.max(1, Math.floor(heldByOrder / 2));
  const target = heldByOrder - shortfall;
  return {
    original: { quantity, reservedQuantity },
    corrupted: { quantity: target, reservedQuantity: target },
    shortfall,
  };
}

/** Active reservation units each order holds on `inventoryId`. */
export function holdersOf(reservationDocs, inventoryId) {
  const holders = new Map();
  for (const doc of reservationDocs) {
    if (doc.status !== "reserved" || !Array.isArray(doc.items)) continue;
    const units = doc.items.filter((s) => s?.inventoryId === inventoryId).reduce((n, s) => n + (isCount(s.quantity) ? s.quantity : 0), 0);
    if (units > 0) holders.set(doc.orderId ?? doc.id, units);
  }
  return holders;
}

async function main() {
  const opts = parseOptions(process.argv.slice(2));
  const admin = require("firebase-admin");
  const app = admin.initializeApp({ projectId: opts.project }, "qa-negative-stock");
  const db = app.firestore();

  const batches = await db.collection("inventory").where("batchId", "==", opts.batch).get();
  if (batches.size !== 1) throw new Error(`Expected exactly one batch "${opts.batch}", found ${batches.size}.`);
  const invRef = batches.docs[0].ref;
  const fixtureRef = db.collection(FIXTURES).doc(invRef.id);
  console.log(`Project ${opts.project} · batch ${opts.batch} (${invRef.id}) · mode ${opts.mode}`);

  if (opts.mode === "restore") {
    await db.runTransaction(async (tx) => {
      const [inv, fx] = await Promise.all([tx.get(invRef), tx.get(fixtureRef)]);
      if (!fx.exists || fx.get("restoredAt")) throw new Error("No active fixture for this batch — nothing to restore.");
      const now = { quantity: inv.get("quantity"), reservedQuantity: inv.get("reservedQuantity") };
      const corrupted = fx.get("corrupted");
      if (now.quantity !== corrupted.quantity || now.reservedQuantity !== corrupted.reservedQuantity) {
        throw new Error(`Refusing to restore: the batch changed while the fixture was in place (now ${JSON.stringify(now)}, fixture set ${JSON.stringify(corrupted)}). Record this as a QA finding; restore by hand after review.`);
      }
      tx.update(invRef, { ...fx.get("original"), updatedAt: admin.firestore.FieldValue.serverTimestamp() });
      tx.update(fixtureRef, { restoredAt: admin.firestore.FieldValue.serverTimestamp() });
    });
    console.log("Restored the original figures. The fixture record is kept with restoredAt for the QA log.");
    return;
  }

  const reservations = await db.collection("inventoryReservations").where("inventoryIds", "array-contains", invRef.id).get();
  const holders = holdersOf(reservations.docs.map((d) => ({ id: d.id, ...d.data() })), invRef.id);
  if (holders.size === 0) {
    // Allocation is per product, first-expiry-first-out: an order that picked
    // this batch may hold its reservation on an older batch of the same product.
    const picked = await db.collection("orders").where("status", "in", ["pending_dispatch", "assigned", "loading"]).get();
    const elsewhere = [];
    for (const o of picked.docs) {
      if (!(o.get("items") ?? []).some((i) => i?.inventoryId === invRef.id)) continue;
      const r = await db.collection("inventoryReservations").doc(o.id).get();
      const batchIds = (r.get("items") ?? []).map((s) => s?.batchId).filter(Boolean);
      elsewhere.push(`${o.get("orderNumber") ?? o.id} → reserved on ${[...new Set(batchIds)].join(", ") || "nothing yet"}`);
    }
    throw new Error(
      "No active order holds this batch." +
      (elsewhere.length ? `\nOrders that picked it, and where their stock is actually reserved (oldest-expiring batch first):\n  ${elsewhere.join("\n  ")}` : "") +
      "\nUse a product whose ONLY batch is the QA batch, then order it again."
    );
  }
  if (holders.size !== 1) throw new Error(`The batch must be held by exactly one active order; found ${holders.size}.`);
  const [[orderId, heldByOrder]] = [...holders];
  const inv = (await invRef.get()).data();
  const plan = planFixture({ quantity: inv.quantity, reservedQuantity: inv.reservedQuantity, heldByOrder });
  const order = (await db.collection("orders").doc(orderId).get()).data() ?? {};
  console.log(`Held by order ${order.orderNumber ?? orderId} (status ${order.status ?? "?"}): ${heldByOrder} vials reserved.`);
  console.log(`Now:   on hand ${plan.original.quantity}, reserved ${plan.original.reservedQuantity}`);
  console.log(`After: on hand ${plan.corrupted.quantity}, reserved ${plan.corrupted.reservedQuantity} (reservation of ${heldByOrder} no longer covered, available 0)`);

  if (opts.mode === "dry-run") {
    console.log(`Dry run only. To apply: --apply --confirm ${opts.batch}`);
    return;
  }
  await db.runTransaction(async (tx) => {
    const [fresh, fx] = await Promise.all([tx.get(invRef), tx.get(fixtureRef)]);
    if (fx.exists && !fx.get("restoredAt")) throw new Error("A fixture is already active on this batch — restore it first.");
    if (fresh.get("quantity") !== plan.original.quantity || fresh.get("reservedQuantity") !== plan.original.reservedQuantity) {
      throw new Error("The batch changed since it was read — run again.");
    }
    tx.set(fixtureRef, {
      kind: "negative-stock-protection",
      project: opts.project,
      batchId: opts.batch,
      inventoryId: invRef.id,
      orderId,
      orderNumber: order.orderNumber ?? null,
      original: plan.original,
      corrupted: plan.corrupted,
      appliedAt: admin.firestore.FieldValue.serverTimestamp(),
      restoredAt: null,
    });
    tx.update(invRef, { ...plan.corrupted, updatedAt: admin.firestore.FieldValue.serverTimestamp() });
  });
  console.log("Applied. QA: cancel or deliver this order through the normal screens — expect a refusal and unchanged figures. Then run --restore.");
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch((error) => {
    console.error(error.message ?? error);
    process.exitCode = 1;
  });
}
