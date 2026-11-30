import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { invoiceLotText, invoiceLotsNeedSave } from "../src/services/invoiceModel.js";
import { buildInvoiceWorksheet } from "../src/services/invoiceExport.js";
import { lateStockArrival } from "../src/services/stockArrival.js";

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8").replace(/\r\n/g, "\n");

// Client revisions of 2026-11-13 (synthetic data only).

test("the LN text is the recorded lots, else the Batch ID", () => {
  assert.equal(invoiceLotText({ batchId: "B1", lotNumber: "LOT-A12 (6), B3 (4)" }), "LOT-A12 (6), B3 (4)");
  assert.equal(invoiceLotText({ batchId: "B1" }), "B1", "older invoices and manual lines");
  assert.equal(invoiceLotText({}), "");
});

test("a server-priced invoice waits for Save draft before it can name its lots", () => {
  const order = { pricingVersion: 1, items: [{ reservedQuantity: 4 }] };
  assert.equal(invoiceLotsNeedSave({ order, invoice: null }), true, "no draft yet");
  assert.equal(invoiceLotsNeedSave({ order, invoice: { invoiceStatus: "draft", items: [{ batchId: "B1" }] } }), true, "draft saved before lots existed");
  assert.equal(invoiceLotsNeedSave({ order, invoice: { invoiceStatus: "draft", items: [{ allocatedLots: [{ quantity: 4 }] }] } }), false);
  assert.equal(invoiceLotsNeedSave({ order, invoice: { invoiceStatus: "issued", items: [] } }), false, "issued invoices are left as issued");
  assert.equal(invoiceLotsNeedSave({ order: { pricingVersion: 1, items: [{ reservedQuantity: 0 }] }, invoice: null }), false, "nothing reserved yet");
  assert.equal(invoiceLotsNeedSave({ order: { items: [{ reservedQuantity: 4 }] }, invoice: null }), false, "manual (legacy) orders");
});

test("the Excel LN cell prints the lots in the same cell as before", () => {
  const item = (extra) => ({ itemDescription: "Vaccine", quantity: 10, unitPrice: 100, expiry: "2027-03-01", batchId: "B1", ...extra });
  const totals = { subtotal: 1000, grandTotal: 1000 };
  const cellE = (it) => {
    const rows = buildInvoiceWorksheet({ form: { items: [it], invoiceDate: "2026-11-13" }, totals, invoiceNumber: "INV-1" });
    const row = rows.find((r) => r[4]?.value?.startsWith?.("LN"));
    return row[4].value;
  };
  assert.equal(cellE(item({ lotNumber: "LOT-A12 (6), B3 (4)" })), "LN: LOT-A12 (6), B3 (4)");
  assert.equal(cellE(item({})), "LN: B1");
});

test("the invoice editor labels LN and locks server-recorded lots", () => {
  const editor = read("src/pages/admin/InvoiceEditor.jsx");
  assert.match(editor, /<span className="sit-bn">LN:<\/span>/);
  assert.match(editor, /value=\{serverPriced && lotsNeedSave \? "" : invoiceLotText\(it\)\}/);
  assert.match(editor, /if \(lotsNeedSave\) \{\s*setMessage\(\{ type: "error", text: LOTS_NEED_SAVE_MESSAGE \}\);/);
});

test("checkout warns when cart stock arrives after the requested date", () => {
  const items = [{ inventoryId: "b1", name: "Vaccine A" }, { inventoryId: "b2", name: "Vaccine B" }];
  const batches = [{ id: "b1", arrivalDate: "2026-11-25" }, { id: "b2", arrivalDate: "2026-11-10" }];
  const late = lateStockArrival(items, batches, "2026-11-15");
  assert.equal(late.latestArrival, "2026-11-25");
  assert.deepEqual(late.names, ["Vaccine A"]);
  assert.match(late.text, /after your requested date/);
  assert.equal(lateStockArrival(items, batches, "2026-11-25"), null);
  assert.equal(lateStockArrival(items, null, "2026-11-15"), null, "still loading");
  assert.equal(lateStockArrival(items, [{ id: "b1" }], "2026-11-15"), null, "no arrival date recorded");
});

test("Add Stock and Batch details carry Supplier and Lot Number", () => {
  const add = read("src/pages/admin/AddStock.jsx");
  assert.match(add, /id="stock-supplier"/);
  assert.match(add, /id="stock-lot-number"/);
  assert.match(add, /supplier: supplier\.trim\(\),\s*lotNumber: lotNumber\.trim\(\),/);
  const inv = read("src/pages/admin/Inventory.jsx");
  assert.match(inv, /id="inv-batch-supplier" value=\{batchDraft\?\.supplier \?\? ""\} placeholder="Not recorded"/);
  assert.match(inv, /id="inv-batch-lot" value=\{batchDraft\?\.lotNumber \?\? ""\} placeholder="Not recorded"/);
  assert.match(read("src/services/inventoryCallables.js"), /\.\.\.\(supplier \? \{ supplier \} : \{\}\),\s*\.\.\.\(lotNumber \? \{ lotNumber \} : \{\}\),/);
});

test("an open zero-rating request for other details is explained, never silently dropped", async () => {
  const { zeroRateRequestNoLongerMatching } = await import("../src/services/zeroRateOrderMatch.js");
  const row = {
    id: "z1", status: "approved", doctorId: "d1", doctorAddressId: "home", requestedDeliveryDate: "2026-11-18",
    items: [{ inventoryId: "b1", quantity: 1 }, { inventoryId: "b2", quantity: 3 }], createdAt: { toMillis: () => 5 },
  };
  const cart = { doctorId: "d1", doctorAddressId: "home", requestedDeliveryDate: "2026-11-18", today: "2026-11-13",
    items: [{ inventoryId: "b1", quantity: 1 }, { inventoryId: "b2", quantity: 3 }] };
  assert.equal(zeroRateRequestNoLongerMatching([row], cart), null, "an exact match needs no note");
  const counts = zeroRateRequestNoLongerMatching([row], { ...cart, items: [{ inventoryId: "b1", quantity: 1 }, { inventoryId: "b2", quantity: 4 }] });
  assert.deepEqual(counts.changes, ["vial counts"]);
  assert.match(counts.text, /approved\) no longer matches this cart: the vial counts changed\. Nothing in your cart was removed\./);
  assert.deepEqual(zeroRateRequestNoLongerMatching([row], { ...cart, requestedDeliveryDate: "2026-11-19", items: [{ inventoryId: "b1", quantity: 1 }] }).changes, ["delivery date", "items"]);
  assert.match(zeroRateRequestNoLongerMatching([{ ...row, status: "pending" }], { ...cart, doctorAddressId: "c1" }).text, /waiting for Admin\) .*the delivery address changed/);
  for (const status of ["rejected", "used"]) assert.equal(zeroRateRequestNoLongerMatching([{ ...row, status }], { ...cart, items: [] }), null, status);
  assert.equal(zeroRateRequestNoLongerMatching([{ ...row, requestedDeliveryDate: "2026-11-01" }], { ...cart, items: [] }), null, "past deliveries are not raised");
});

test("a denial is shown after a refresh too, until the Med Rep chooses standard VAT", async () => {
  const { zeroRateStep, ZERO_RATE_STEP: Z } = await import("../src/services/zeroRateStep.js");
  const base = { hasVatable: true, approved: false, pending: false, denied: true, answer: "" };
  assert.equal(zeroRateStep(base), Z.DENIED, "blank answer after a refresh");
  assert.equal(zeroRateStep({ ...base, answer: "no" }), Z.STANDARD);
  assert.equal(zeroRateStep({ ...base, answer: "yes" }), Z.DENIED);
  const page = read("src/pages/salesRep/SalesRepPlaceOrder.jsx");
  assert.match(page, /<p className="zero-rate-checkout-stale" role="status">\{staleZeroRate\.text\}<\/p>/);
});

test("the Dispatcher calendar looks each order's Med Rep name up once per visit", () => {
  const cal = read("src/components/schedule/DeliveryCalendar.jsx");
  assert.match(cal, /\]\.join\("\|"\),\s*\[dayOrders, currentDayPage, unscheduled, currentUnscheduledPage\]\);/, "keyed by the visible ids, not array identity");
  assert.match(cal, /const missing = visibleLookupKey\.split\("\|"\)\.filter\(\(id\) => !nameCache\.has\(id\)\);/);
  assert.match(cal, /fetchOrderMedRepNames\(missing\)/);
});

test("Cargo Loading asks the server only for assigned and loading orders", async () => {
  const src = read("src/services/cargoLoadingService.js");
  assert.match(src, /query\(collection\(db, ORDERS\), where\("status", "in", CARGO_STATUS_QUERY_VALUES\)\)/);
  assert.doesNotMatch(src, /listenLive\(\s*collection\(db, ORDERS\),/, "no whole-collection orders listener");
  const values = src.match(/ACTIVE_LOADING_STATUSES = \["assigned", "loading"\]/);
  assert.ok(values, "the screen's own statuses drive the query");
});

test("dashboards raise orders past their requested date that have not left yet", async () => {
  const { countOverdueBeforeDispatch, isOverdueBeforeDispatch } = await import("../src/services/dashboardAttention.js");
  const today = "2026-11-14";
  const orders = [
    { statusKey: "pending_dispatch", requestedDeliveryDate: "2026-11-13" },
    { statusKey: "assigned", requestedDeliveryDate: "2026-11-10" },
    { statusKey: "loading", requestedDeliveryDate: "2026-11-14" },
    { statusKey: "in_transit", requestedDeliveryDate: "2026-11-01" },
    { statusKey: "pending_dispatch", requestedDeliveryDate: null },
  ];
  assert.equal(countOverdueBeforeDispatch(orders, today), 2, "today is not overdue; left or undated orders are not counted");
  assert.equal(isOverdueBeforeDispatch(orders[0], today), true);
  const admin = read("src/pages/admin/AdminDashboard.jsx");
  assert.match(admin, /id: "overdue-dispatch"/);
  const css = read("src/pages/admin/AdminDashboard.css");
  assert.match(css, /\.adx-grid > \.adx-attention-card \{ order: -1; \}/, "Needs attention first in one column");
  const disp = read("src/pages/dispatcher/DispatcherDashboard.jsx");
  assert.ok(disp.indexOf('id="pending-dispatch-queue"') < disp.indexOf("<DispatcherTrackingOverview"), "queue before the live overview");
  assert.match(disp, /label="Cargo loading"/);
});

test("the Med Rep sees what needs follow-up, and the bell counts only that", async () => {
  const { medRepFollowUps } = await import("../src/services/dashboardAttention.js");
  const today = "2026-11-14";
  const rows = medRepFollowUps([
    { id: "a", statusKey: "delivered", requestedDeliveryDate: "2026-11-01" },
    { id: "b", statusKey: "pending_dispatch", requestedDeliveryDate: "2026-11-12" },
    { id: "c", statusKey: "delivery_failed", requestedDeliveryDate: "2026-11-13" },
    { id: "d", statusKey: "in_transit", timingStatus: "delayed", requestedDeliveryDate: "2026-11-14" },
    { id: "e", statusKey: "assigned", requestedArrivalMissedAt: { seconds: 1 }, requestedDeliveryDate: "2026-11-14" },
    { id: "f", statusKey: "cancelled", requestedDeliveryDate: "2026-11-10" },
  ], today);
  assert.deepEqual(rows.map((r) => [r.order.id, r.reason]), [
    ["c", "Delivery failed"], ["d", "Running late"], ["e", "Past the requested time"],
    ["b", "Past the requested date, not dispatched yet"],
  ]);
  const shell = read("src/pages/salesRep/SalesRepShell.jsx");
  assert.match(shell, /notification\.tone === "critical" && !readNotifications\.includes\(notification\.readId\)/);
  assert.match(shell, /\{followUpUnread > 0 && <span className="salesrep-bell-badge">/);
  assert.match(read("src/pages/salesRep/SalesRepDashboard.jsx"), /\{followUps\.length > 0 && \(/);
});

test("Batch details saves without a Location", () => {
  const inv = read("src/pages/admin/Inventory.jsx");
  assert.doesNotMatch(inv, /!batchDraft\.location\.trim\(\)/);
  assert.match(inv, /id="inv-batch-location" value=\{batchDraft\?\.location \?\? ""\} placeholder="Not recorded"/);
});

test("after its own save the invoice editor follows the saved draft immediately", () => {
  const editor = read("src/pages/admin/InvoiceEditor.jsx");
  const settle = editor.slice(editor.indexOf("const settleAfterOwnWrite"), editor.indexOf("const loadLatest"));
  assert.ok(settle.indexOf("busyRef.current = false;") > -1, "the saving flag is cleared before re-seeding");
  assert.ok(settle.indexOf("busyRef.current = false;") < settle.indexOf("if (liveRef.current.invoice !== invoiceBefore) applyServer();"), "…and before applyServer runs");
});

test("an info hint's hidden description is anchored to its own icon, never to the page", () => {
  const css = read("src/components/ui/InfoHint.css");
  const rule = css.slice(css.indexOf(".m-info-hint {"), css.indexOf("}", css.indexOf(".m-info-hint {")));
  assert.match(rule, /position: relative;/, "the wrapper is the containing block");
  assert.match(css, /\.m-info-description \{\s*position: absolute !important;/);
});

test("info hints sit with the text they explain and never take a page's span styles", () => {
  const css = read("src/components/ui/InfoHint.css");
  for (const decl of ["flex: none !important;", "justify-self: start !important;", "padding: 0 !important;", "background: none !important;"]) {
    assert.ok(css.includes(decl), decl);
  }
  const page = read("src/pages/salesRep/SalesRepPlaceOrder.jsx");
  assert.match(page, /<h2 id="zero-rate-step-title">[\s\S]*?<InfoHint>[\s\S]*?<\/h2>/, "zero-rating hint in its heading");
  assert.match(page, /<VatBreakdown\s+summary=\{priceSummary\}\s+hint=\{\(/, "price hint passed into the final total");
  assert.match(read("src/components/schedule/RequestedArrivalField.jsx"), /<InfoHint id=\{helpId\}>[\s\S]*?<\/InfoHint>\s*<\/legend>/, "arrival hint inside its title");
  assert.match(read("src/components/profile/MyProfile.jsx"), /Account details\s*<InfoHint>/);
  assert.match(read("src/pages/salesRep/SalesRep.css"), /\.place-v2-pricing-card button:not\(\.m-info-trigger\) \{/);
});

test("a new arrival radius starts at 300 m and the mouse wheel cannot change it", () => {
  // A blank number field showing a "300" placeholder stepped to its 50 m
  // minimum on the first wheel tick or arrow (2026-11-28).
  for (const page of ["src/pages/admin/Clinics.jsx", "src/pages/admin/DoctorAddressesPanel.jsx"]) {
    assert.match(read(page), /geofenceRadiusM: String\(DEFAULT_GEOFENCE_RADIUS_M\),/, page);
  }
  assert.match(read("src/pages/admin/ClinicLocationSection.jsx"), /onWheel=\{\(e\) => e\.currentTarget\.blur\(\)\}/);
});

test("the Med Rep's Stock to watch labels an expired batch Expired, not Low stock", () => {
  // The order of checks skipped "already expired", so an expired batch read
  // as Low stock — or as Available, off the list, above 100 vials (2026-11-30).
  const page = read("src/pages/salesRep/SalesRepDashboard.jsx");
  const expired = page.indexOf('status = "Expired"');
  assert.ok(expired > 0, "an Expired status exists");
  assert.ok(expired < page.indexOf('status = "Near expiry"'), "expired is checked before near expiry");
  assert.ok(expired < page.indexOf('status = "Low stock"'), "expired is checked before low stock");
  assert.match(page, /\} else if \(days < 0\) \{/);
});

test("Med Rep order tracking labels the batch with the batch ID, not the SKU", () => {
  // "Batch: VTSEED-SKU-01" showed the product SKU under a Batch label (2026-11-30).
  assert.match(read("src/pages/salesRep/SalesRepOrderTracking.jsx"), /batch: item\.batchId \|\| item\.sku \|\| "—",/);
});

test("saving a price never reports its own write as a change made in another session", () => {
  // updateStockPrice is a direct client write; Firestore echoes it to the live
  // row before the server confirms, so the stale check must pause while saving.
  const inv = read("src/pages/admin/Inventory.jsx");
  assert.match(inv, /const priceStale = pricingLive && !savingPrice \? staleFields\(/);
});
