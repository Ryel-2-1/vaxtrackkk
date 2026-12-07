"use strict";

/**
 * SKU backfill PLANNER for order lines saved before the `sku` snapshot existed
 * (2026-12-06). Pure and dry-run: it returns the planned changes; it writes
 * nothing. Reports do not need it (reports.skuFor falls back to the catalog's
 * current SKU); it exists so that, if the client wants every historical line
 * to carry the SKU it was sold under, the change is reviewable first.
 *
 * Rules:
 *   - only lines with NO `sku` are touched; an existing sku is never changed;
 *   - the product comes from inventoryAnalytics.resolveLineProduct (productKey,
 *     vaccineId, productId, the quoted batch) — never a name or a fuzzy match;
 *   - the SKU is the product's CURRENT internalSku, so the plan records that
 *     it is "as of the backfill", not "as sold" (skuSource: "backfill-catalog");
 *   - a line whose product has no SKU, or cannot be resolved, is reported and
 *     left alone;
 *   - running it again on the result plans nothing (idempotent).
 */

const { createProductCatalog, resolveLineProduct } = require("./inventoryAnalytics");

function planSkuBackfill({ orders = [], vaccines = [], batches = [] }) {
  const catalog = createProductCatalog({ vaccines, batchesById: new Map(batches.map((b) => [b.id, b.data])) });
  const skuOf = new Map(vaccines.map((v) => [v.id, typeof v.data?.internalSku === "string" ? v.data.internalSku.trim().toUpperCase() : ""]));
  const updates = [];
  const skipped = { alreadyHasSku: 0, unresolved: 0, productWithoutSku: 0 };
  for (const { id, data } of orders) {
    const items = Array.isArray(data?.items) ? data.items : [];
    const changes = [];
    items.forEach((line, lineIndex) => {
      if (typeof line?.sku === "string" && line.sku.trim()) {
        skipped.alreadyHasSku += 1;
        return;
      }
      const { vaccineId } = resolveLineProduct(line, catalog);
      if (!vaccineId) {
        skipped.unresolved += 1;
        return;
      }
      const sku = skuOf.get(vaccineId);
      if (!sku) {
        skipped.productWithoutSku += 1;
        return;
      }
      changes.push({ lineIndex, vaccineId, sku });
    });
    if (changes.length) updates.push({ orderId: id, changes });
  }
  return { updates, skipped, lineCount: updates.reduce((n, u) => n + u.changes.length, 0) };
}

/** The new items array for one planned order: adds sku + skuSource to the planned lines only. */
function applyPlanToItems(items, changes) {
  const byIndex = new Map(changes.map((c) => [c.lineIndex, c]));
  return items.map((line, i) => (byIndex.has(i) && !(typeof line?.sku === "string" && line.sku.trim())
    ? { ...line, sku: byIndex.get(i).sku, skuSource: "backfill-catalog" }
    : line));
}

module.exports = { planSkuBackfill, applyPlanToItems };
