# Inventory integrity: expiry, supplier and SKU

## 1. Expiry from checkout to delivery (traced 2026-12-06)

| Step | Code | Which batch is checked | Rule |
|---|---|---|---|
| Checkout (`createOrderWithReservation`) | `policy.evaluateBatch`, `operations.js` | the batch the Med Rep **quoted** | not expired (`batch-expired`), not expiring today (`batch-expires-today`), expiry **after** the delivery date (`batch-expires-before-delivery`) |
| Allocation (right after, and on every stock change) | `allocation.allocateInTransaction` | every batch it **actually reserves** (FEFO across the product) | `allocatableUnits` (not expired / today, usable status, not void) + `expiryGuard.outlastsDate` + `arrivesBy`; batches that fail are skipped, the order stays backordered |
| Reschedule | `scheduleOperations.js` | the reserved batches | must outlast the new date (`reserved-batch-expires-first`), have arrived (`reserved-batch-arrives-later`) |
| Batch expiry edit | `batchMetadata.js` | the edited batch vs every order holding it | cannot move onto/before a reserved delivery date |
| Dispatch | `riderDispatchOps.js` | the reserved batches | usable through the delivery day (`reserved-batch-expired`) |
| Delivery | `operations.markOrderDelivered…` | the reserved batches | same |

The quoted batch only fixes price and VAT; the expiry rule is enforced on the batches actually reserved. Proven end to end on the emulator in `functions/test/integration/expiryAllocation.test.js`: expired, today and short-dated batches with free stock are skipped by FEFO; a large line spills into the next usable batch, never into doomed stock; stock expiring before a later delivery is not reserved (the order waits backordered); stock arriving after the delivery day is not reserved; reschedule checks the reserved batches.

Fixed in passing: `reserved-batch-expired` and `reserved-batch-expires-first` had no entry in `toHttpsError` and went out as `invalid-argument`; now `failed-precondition` (the web reads `details.code`, so nothing changes for users).

### Data for the later checkout UI

`functions/src/checkoutExpiry.js` → `checkoutExpiryOptions({ batches, requestedDeliveryDate, now })`, built from the same functions allocation uses:

```
{ deliveryDate, usableUnits, earliestUsableExpiry, latestDeliveryDate,
  usableBatches: [{ inventoryId, batchId, lotNumber, expiryDate, arrivalDate, freeUnits }],   // FEFO
  excluded:      [{ ..., reason: expired | expires-today | expires-before-delivery |
                               arrives-after-delivery | no-free-stock | unusable }] }
```

UI pass: show "N vials can be delivered by <date>", the earliest usable expiry, and why other batches don't count, before Place order. It is advisory; the server re-checks in the transaction. To serve it, either the web computes it from the inventory it already reads (port to `src/services`, sharing a test fixture), or a read-only callable wraps it.

## 2. Supplier information — client sign-off checklist

Today: `inventory.supplier` is optional free text at Add Stock and in batch edits (2026-11-13), internal only, never on invoices; older batches show "Not recorded". Please confirm:

- [ ] **When required.** From which date must every new batch name a supplier? (Proposal: from go-live with 3MGS's catalog import.)
- [ ] **Which field.** Free text, or a pick-list from a `suppliers` collection (name, TIN, contact)? A list prevents "Zuellig" / "Zuellig Pharma" / "ZP" duplicates. (Proposal: a list, Admin-managed.)
- [ ] **Per batch or per delivery receipt.** One supplier per batch (current) or per delivery receipt with several batches?
- [ ] **Historical records.** Leave "Not recorded" (proposal), or back-fill from 3MGS's purchase records? A back-fill must be dated and audited (`inventoryAuditEvents`), never silently edit history.
- [ ] **Imports.** Must the catalog/stock import carry the supplier? What happens to a row without one: refuse, or import as "Not recorded" and list it?
- [ ] **Who sees it.** Admin only (current), or Dispatcher too? Never Med Reps or invoices (current).
- [ ] **Lot number.** Is the manufacturer's lot number (`lotNumber`) also required from the same date? Invoices already print it when present.
- [ ] **Recalls.** Should a supplier or lot recall block every batch of that lot at once (a future "quarantine by lot")?

## 3. Identifiers and naming

The business identifier in reports is the **SKU** (`vaccines.internalSku`, 3MGS's own code such as `RAB0000IP01`). Firestore document ids stay the references; nothing is renamed.

| Collection.field | Meaning | Who writes | Notes |
|---|---|---|---|
| `vaccines/{vaccineId}` | a product | Admin | doc id is the stable reference |
| `vaccines.internalSku` | **SKU** (business id) | Admin | 4–20 `A-Z 0-9` with optional `-` (`src/services/internalSku.js`); upper-case |
| `inventory/{inventoryId}` | one stock batch | server (Add Stock) | doc id; called `inventoryId` everywhere |
| `inventory.batchId` | the batch code people read (e.g. `MOD-STG-001`) | Admin | **not** the doc id, despite the name |
| `inventory.lotNumber` | manufacturer's printed lot | Admin | optional; printed on invoices |
| `inventory.vaccineId` | the product the batch belongs to | Admin | link to `vaccines` |
| `orders.items[].productKey` | the product the line is demand for | server | = `vaccineId` |
| `orders.items[].inventoryId` / `.batchId` | the **quoted** batch (price/VAT source) | server | not necessarily the batch reserved |
| `orders.items[].sku` | SKU snapshot at order time | server | missing on older orders |
| `inventoryReservations/{orderId}.items[]` | the batches **actually reserved** | server | `{ inventoryId, batchId, quantity }` |
| `salesHistory` | imported past sales | import script | `vaccineId`, `saleDate`, `quantity`; no customer |
| `users.role = salesrep` | shown as "Med Rep" | server | not renamed (rules, guards) |

Report rule (`functions/src/reports.js skuFor`): product resolved deterministically → its current `internalSku`; else the line's snapshot `sku`; else `NO-SKU:<vaccineId>` (flagged, never merged with another product). The response always carries the `vaccineIds` too.

### Migration map (proposed; none applied)

| Current | Proposed | Why | Do it? |
|---|---|---|---|
| `inventory.batchId` | keep stored name; label "Batch code" in UI | confused with `inventoryId` | UI label only |
| `orders.items[].inventoryId` / `batchId` | keep; document as "quoted batch" | people assume it is the reserved batch | docs only |
| `orders.items[].sku` missing on old orders | back-fill `sku` + `skuSource: "backfill-catalog"` | SKU-keyed history | only if the client wants it (reports don't need it) |
| `vaccines.internalSku` | keep name; label "SKU" | already the business id | no |
| `salesrep` role | keep | touches rules, guards, claims | no |

### Rollout plan for any rename or back-fill (expand → migrate → contract)

1. **Expand.** Writers write the new field alongside the old; readers prefer new, fall back to old; rules allow both. Deploy functions → rules → web (CLAUDE.md order).
2. **Plan (dry run).** Run the planner against an export or the emulator and review the counts. For the SKU back-fill: `functions/src/skuBackfill.js planSkuBackfill` (tested: only lines without a SKU, deterministic product links only, never overwrites, idempotent, unresolved lines reported and left).
3. **Back up.** Managed backup / PITR checkpoint noted before applying.
4. **Apply** in batches of ≤ 300 orders with an `inventoryAuditEvents`-style record per batch, on staging first, then production with written approval.
5. **Verify.** Re-run the planner: it must plan 0. Compare report totals before/after (they must not change for the SKU back-fill).
6. **Contract.** After one release with no reads of the old field, stop writing it; remove from rules last.
7. **Rollback.** Until step 6, readers still understand the old field; the applied back-fill only added fields, so rollback is "stop reading the new field".
