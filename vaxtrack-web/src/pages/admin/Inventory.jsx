import InfoHint from "../../components/ui/InfoHint";
import { useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { Archive, ChevronDown, Download, Filter, Package, Plus, Search, X } from "lucide-react";
import CatalogFilterDialog from "../../components/inventory/CatalogFilterDialog";
import PageNav from "../../components/ui/PageNav";
import { adminWrapperClassFor } from "../../components/admin/adminShellClasses";
import AdminLayout from "../../components/admin/AdminLayout";
import { subscribeInventory } from "../../services/inventoryService";
import { getBatchPurchaseCost } from "../../services/batchPurchaseCostService";
import { useInventoryVisibility } from "../../components/useInventoryVisibility";
import InventoryVisibilityToggle from "../../components/inventory/InventoryVisibilityToggle";
import {
  downloadInventoryWorkbook,
  EmptyInventoryExportError,
} from "../../services/inventoryExport";
import {
  deriveExpiryCondition,
  manilaToday,
} from "../../services/expiry";
import { formatBatchDate, readManufacturingDate } from "../../services/stockBatchDates";
import { saveBatchMetadata } from "../../services/batchMetadataService";
import { setVaccineVatClassification, updateStockPrice } from "../../services/vaccineService";
import { correctStockQuantity, newRequestId } from "../../services/inventoryRemovalService";
import { subscribeVaccines } from "../../services/vaccineCatalogService";
import {
  NOT_CLASSIFIED,
  SELECTABLE_PRODUCT_VAT_CLASSIFICATIONS,
  PRODUCT_VAT_LABELS,
  batchVatClassification,
} from "../../services/vatClassification";
import {
  CORRECTION_REASON_CODES,
  CORRECTION_REASON_LABELS,
  validateStockCorrection,
} from "../../services/stockCorrection";
import {
  centavosToInputValue,
  formatCentavos,
  parsePesosToCentavos,
  readPriceCentavos,
} from "../../services/money";
import KpiCard from "../../components/ui/KpiCard";
import ActionMenu, { MenuItem } from "../../components/ui/ActionMenu";
import { friendlyErrorMessage, liveErrorMessage, logSafeError } from "../../services/liveDataErrors";
import { ToastRegion } from "../../components/ui/Feedback";
import StaleEditNotice from "../../components/ui/StaleEditNotice";
import { staleFields } from "../../services/liveFormSync";
import { useToast } from "../../components/ui/useToast";
import ReservationProvenance from "../../components/admin/ReservationProvenance";
import InventoryBatchDialog, { InventoryDialog } from "./InventoryBatchDialog";
import {
  BatchRemovalHistory,
  ManageVaccinesDialog,
  RemoveStockDialog,
  VoidBatchDialog,
} from "./InventoryRemovalDialogs";
import { OUT_OF_STOCK_LABEL, removalSource } from "../../services/inventoryRemovalModel";
import { MAX_STOCK_QUANTITY } from "../../services/orderEligibility";
import { isLargeStockQuantity, largeQuantityMessage } from "../../services/stockQuantityLimit";
import { buildVaccineAvailabilitySummary, needsExpiryWatch } from "../../services/inventoryOverview";
import {
  describePriceReconfirmation,
  priceNeedsReconfirmation,
  priceReconfirmationFlag,
} from "../../services/priceReconfirmation";
import { vatInclusivePriceCentavos } from "../../services/stockSuggestions";
import "./Inventory.css";

/**
 * The re-price field's starting value, VAT included (every price is entered
 * that way since 2026-11-11). An older batch saved before VAT starts at the
 * amount it was actually sold for, so saving it unchanged keeps its price;
 * a batch with no recorded basis starts empty and must be entered.
 */
function priceInputFor(item) {
  if (item.priceNeedsReconfirm) return "";
  // Before VAT but the product's VAT class is unknown here: whether 12% was
  // being added can't be told, so the Admin enters the amount.
  if (item.priceIsVatInclusive === false && !item.vatClassification) return "";
  const inclusive = vatInclusivePriceCentavos(
    { sellingPriceCentavos: item.priceCentavos, priceIsVatInclusive: item.priceIsVatInclusive },
    item.vatClassification
  );
  return inclusive == null ? "" : centavosToInputValue(inclusive);
}

// What each dialog depends on, compared between the batch as opened and live.
const PRICE_KEYS = ["priceCentavos", "priceIsVatInclusive"];
const CORRECTION_KEYS = ["onHandValue", "reservedValue", "returnPendingValue", "quarantinedValue"];
const CORRECTION_LABELS = {
  onHandValue: "The on-hand quantity",
  reservedValue: "The reserved quantity",
  returnPendingValue: "Returned stock awaiting a decision",
  quarantinedValue: "Quarantined stock",
};
const pickFields = (row, keys) => Object.fromEntries(keys.map((k) => [k, row?.[k] ?? null]));

// The expiry levels the "Expiring & expired stock" card counts and filters to:
// the three exclusive bands, so the figure always equals the filtered list.
const WATCH_LEVELS = new Set(["expired", "critical", "warning"]);

// Expiry choices, shared by the toolbar dropdown and the filter dialog.
const EXPIRY_OPTIONS = [
  { value: "all", label: "All expiry statuses" },
  { value: "watch", label: "Expired or within 90 days" },
  { value: "expired", label: "Expired" },
  { value: "critical", label: "Within 30 days" },
  { value: "warning", label: "31–90 days" },
  { value: "next90", label: "Next 90 days" },
  { value: "next180", label: "Next 180 days" },
  { value: "stable", label: "In date (over 90 days)" },
  { value: "unknown", label: "No valid expiry date" },
];

// Stock status filters, derived from each row's own figures (no new data).
const STOCK_FILTERS = {
  all: { label: "All stock statuses", test: () => true },
  available: { label: "Available for orders", test: (item) => !item.voided && item.availableValue > 0 },
  out: { label: "Out of stock", test: (item) => item.outOfStock },
  voided: { label: "Voided", test: (item) => item.voided },
};
const STOCK_OPTIONS = Object.entries(STOCK_FILTERS).map(([value, { label }]) => ({ value, label }));

/* `getDaysUntilExpiry` was deleted. It built its answer from LOCAL midnight
   while the Expired flag beside it used Manila — two date conventions on the
   same row — and every caller now reads `daysRemaining` off the normalized
   item, which the shared helper derives once, date-only, in Manila. */

function formatExpiry(dateStr) {
  if (!dateStr) return "—";
  const date = new Date(dateStr + "T00:00:00");
  return date.toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
  });
}

/**
 * One row per batch, showing on hand / reserved / available.
 *
 * Available is DERIVED (`quantity - reserved - returnPending - quarantined`),
 * never stored — a third
 * persisted total would be a number nothing could keep honest. Data problems
 * are surfaced as flags rather than smoothed over: a quantity stored as text
 * reads "—", not "0", because those mean very different things to whoever has
 * to act on the row.
 */
function normalizeInventoryItem(raw, todayIso) {
  // The CURRENT expiry condition, derived from the date. The stored `status` is
  // not consulted: it was stamped when the batch was created and nothing has
  // recomputed it since, so it describes what was true then, not now.
  const expiryCondition = deriveExpiryCondition(raw, todayIso);
  const onHandOk = typeof raw.quantity === "number" && Number.isInteger(raw.quantity);
  const reservedRaw = raw.reservedQuantity;
  const reservedOk =
    reservedRaw === undefined ||
    reservedRaw === null ||
    (typeof reservedRaw === "number" && Number.isInteger(reservedRaw) && reservedRaw >= 0);
  const reserved = typeof reservedRaw === "number" ? reservedRaw : 0;
  // Units back from a failed delivery (awaiting an Admin decision) and units
  // in quarantine are on hand but NOT available. Absent means zero.
  const heldOk = (v) =>
    v === undefined || v === null || (typeof v === "number" && Number.isInteger(v) && v >= 0);
  const returnPendingOk = heldOk(raw.returnPendingQuantity);
  const quarantinedOk = heldOk(raw.quarantinedQuantity);
  const returnPending = typeof raw.returnPendingQuantity === "number" ? raw.returnPendingQuantity : 0;
  const quarantined = typeof raw.quarantinedQuantity === "number" ? raw.quarantinedQuantity : 0;
  const available =
    onHandOk && reservedOk && returnPendingOk && quarantinedOk
      ? raw.quantity - reserved - returnPending - quarantined
      : null;

  const flags = [];
  if (!onHandOk) {
    flags.push(
      typeof raw.quantity === "string"
        ? "Quantity stored as text — needs migration"
        : "Quantity is not a whole number"
    );
  }
  if (!reservedOk) flags.push("Reserved figure is invalid");
  if (!returnPendingOk || !quarantinedOk) flags.push("Return or quarantine figure is invalid");
  if (onHandOk && raw.quantity > MAX_STOCK_QUANTITY) {
    flags.push("On hand is above 100,000,000 — not allocated or orderable until an Admin confirms it");
  }
  if (returnPending > 0) flags.push(`${returnPending} returned, awaiting decision`);
  if (quarantined > 0) flags.push(`${quarantined} quarantined`);
  // Surfaced as a flag, not smoothed over: an unpriced batch is invisible to
  // ordering, and the admin looking at this row is the person who can fix it.
  const priceCentavos = readPriceCentavos(raw.sellingPriceCentavos);
  if (priceCentavos === null) {
    flags.push(
      raw.sellingPriceCentavos === undefined || raw.sellingPriceCentavos === null
        ? "No selling price — cannot be ordered"
        : "Selling price is invalid — cannot be ordered"
    );
  }
  // Priced under the legacy VAT-exclusive convention (or with none recorded):
  // the server refuses to quote it until an Admin re-confirms the price.
  const reconfirmFlag = priceReconfirmationFlag(raw);
  if (reconfirmFlag) flags.push(reconfirmFlag);
  if (reservedRaw === undefined || reservedRaw === null) flags.push("No reserved field yet");
  if (available !== null && available < 0) flags.push("Held units exceed stock on hand");
  if (expiryCondition.level === "expired") flags.push("Expired");
  // A batch nobody can date is a batch nobody can judge, and the server refuses
  // it for that reason. Surfaced rather than quietly treated as healthy.
  if (expiryCondition.level === "unknown") {
    flags.push("No usable expiry date — cannot be ordered");
  }
  const voided = raw.voided === true;
  // Leads the list so the table's ⚠ title and the Excel export both say it first.
  if (voided) flags.unshift("Voided — kept as a record; not stock and not orderable");

  return {
    id: raw.id,
    // Voided (a mistaken entry, kept as a record): never stock, never ordered.
    voided,
    voidReason: typeof raw.voidReason === "string" ? raw.voidReason : "",
    voidedAt: raw.voidedAt ?? null,
    voidedByEmail: typeof raw.voidedByEmail === "string" ? raw.voidedByEmail : "",
    // Zero available is shown as "Out of stock"; the batch is never removed for it.
    outOfStock: !voided && available === 0,
    // The stored figures the removal dialogs check (inventoryRemovalModel.js).
    source: removalSource(raw),
    name: raw.vaccineName || "—",
    type: raw.vaccineType || "—",
    batch: raw.batchId || "—",
    expiry: formatExpiry(raw.expiryDate),
    expiryRaw: raw.expiryDate || "",
    // Batches created before this field existed have none: "Not recorded",
    // never an invented date and never "Invalid Date".
    manufacturing: formatBatchDate(raw.manufacturingDate),
    // The vaccine product, which holds the VAT classification.
    vaccineId: typeof raw.vaccineId === "string" && raw.vaccineId ? raw.vaccineId : null,
    manufacturingRaw: readManufacturingDate(raw) ?? "",
    onHand: onHandOk ? raw.quantity.toLocaleString() : "—",
    reserved: reservedOk ? reserved.toLocaleString() : "—",
    available: available === null ? "—" : available.toLocaleString(),
    // Numeric counterparts of the display strings above, so the Excel export can
    // write real numeric cells instead of parsing formatted text. Null carries
    // the same "unusable figure" meaning the "—" display does.
    onHandValue: onHandOk ? raw.quantity : null,
    reservedValue: reservedOk ? reserved : null,
    returnPendingValue: returnPendingOk ? returnPending : null,
    quarantinedValue: quarantinedOk ? quarantined : null,
    availableValue: available,
    priceCentavos,
    price: formatCentavos(priceCentavos),
    // The convention the stored price was recorded under, as stored.
    priceIsVatInclusive: typeof raw.priceIsVatInclusive === "boolean" ? raw.priceIsVatInclusive : null,
    priceNeedsReconfirm: priceNeedsReconfirmation(raw),
    flags,
    qty: raw.quantity != null ? Number(raw.quantity).toLocaleString() : "—",
    // `status` is the derived condition's label, `level` its key. Both used to
    // come from the stored field; every consumer of them — the chip, the drawer,
    // the filter and the KPI cards — now follows the expiry date instead.
    status: expiryCondition.label,
    level: expiryCondition.level,
    daysRemaining: expiryCondition.daysRemaining,
    location: raw.location || "—",
    manufacturer: raw.manufacturer || "—",
    metadata: {
      batchId: typeof raw.batchId === "string" ? raw.batchId : "",
      manufacturingDate: typeof raw.manufacturingDate === "string" ? raw.manufacturingDate : "",
      expiryDate: typeof raw.expiryDate === "string" ? raw.expiryDate : "",
      location: typeof raw.location === "string" ? raw.location : "",
      manufacturer: typeof raw.manufacturer === "string" ? raw.manufacturer : "",
      // Optional (2026-11-13). Older batches have none and show "Not recorded".
      lotNumber: typeof raw.lotNumber === "string" ? raw.lotNumber : "",
      supplier: typeof raw.supplier === "string" ? raw.supplier : "",
    },
    arrivalRaw: typeof raw.arrivalDate === "string" ? raw.arrivalDate : "",
    batchIdLocked: Boolean(raw.firstUsedAt) || raw.usageTracked !== true,
  };
}

function Inventory() {
  const navigate = useNavigate();

  const [inventory, setInventory] = useState([]);
  const [rawInventory, setRawInventory] = useState([]);
  const [showInactive, setShowInactive] = useState(false);
  const [loading, setLoading] = useState(true);
  // A failed listener is its own state, never an empty inventory.
  const [loadError, setLoadError] = useState("");
  const [catalogError, setCatalogError] = useState(false);
  const [searchTerm, setSearchTerm] = useState("");
  const [statusFilter, setStatusFilter] = useState("all");
  // Advanced filters (the shared catalog filter dialog). The dialog's Expiry
  // is the same `statusFilter` the toolbar dropdown sets.
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [stockFilter, setStockFilter] = useState("all");
  const [typeFilter, setTypeFilter] = useState([]);
  const [currentPage, setCurrentPage] = useState(1);
  const [selectedVaccine, setSelectedVaccine] = useState(null);
  const [batchDraft, setBatchDraft] = useState(null);
  const [batchBaseline, setBatchBaseline] = useState(null);
  const [savingBatch, setSavingBatch] = useState(false);
  const [batchError, setBatchError] = useState("");
  const { toast, showToast, dismissToast } = useToast();
  const [exporting, setExporting] = useState(false);
  // Vaccine catalog (VAT classification), and the drawer's classification edit.
  const [vaccines, setVaccines] = useState([]);
  const [vatChoice, setVatChoice] = useState("");
  const [savingVat, setSavingVat] = useState(false);

  /**
   * Price-management dialog state.
   *
   * `pricing` holds the batch being re-priced, or null. Deliberately a separate
   * piece of state from `selectedVaccine` so opening the price editor does not
   * also open the detail drawer behind it.
   */
  const [pricing, setPricing] = useState(null);
  const [priceInput, setPriceInput] = useState("");
  const [priceError, setPriceError] = useState("");
  const [savingPrice, setSavingPrice] = useState(false);

  // Stock correction: its own state, separate from the detail drawer, so the
  // corrected figure and reason cannot bleed between batches.
  const [correcting, setCorrecting] = useState(null);
  const [correctInput, setCorrectInput] = useState("");
  const [correctReason, setCorrectReason] = useState("");
  // entry_error | count_discrepancy — damaged/expired/recalled is not a correction.
  const [correctReasonCode, setCorrectReasonCode] = useState("");
  // One id per correction ATTEMPT, kept across retries so the server replays.
  const [correctRequestId, setCorrectRequestId] = useState(() => newRequestId());
  const [correctError, setCorrectError] = useState("");
  // Which field the correction message belongs to: "quantity" | "reasonCode" | "reason" | null.
  const [correctErrorField, setCorrectErrorField] = useState(null);
  // A figure above the usual batch size waits here for the Admin's "yes".
  const [correctLargePrompt, setCorrectLargePrompt] = useState(null);
  // It opens at the bottom of a scrolling dialog; bring its buttons into view.
  useEffect(() => {
    if (correctLargePrompt === null) return;
    document.querySelector(".inv-large-quantity")?.scrollIntoView({ block: "nearest" });
  }, [correctLargePrompt]);

  // The price and correction dialogs keep the batch as it was when opened.
  // The live row is compared with it on every snapshot: a change made
  // elsewhere is flagged and blocks saving until the Admin loads it or keeps
  // their own figure; a deleted batch blocks saving outright.
  const pricingLive = pricing ? inventory.find((i) => i.id === pricing.id) ?? null : null;
  const pricingGone = Boolean(pricing) && !loading && !loadError && !pricingLive;
  // Not while THIS dialog is saving: the price is a direct client write, and
  // Firestore echoes it to the live row at once (before the server confirms),
  // which would otherwise read as a change made in another session. A
  // refused write is rolled back locally, so nothing stale is hidden by this.
  const priceStale = pricingLive && !savingPrice ? staleFields(pickFields(pricing, PRICE_KEYS), pickFields(pricingLive, PRICE_KEYS)) : [];
  const priceBlocked = priceStale.length > 0 || pricingGone;
  const correctingLive = correcting ? inventory.find((i) => i.id === correcting.id) ?? null : null;
  const correctingGone = Boolean(correcting) && !loading && !loadError && !correctingLive;
  const correctionStale = correctingLive
    ? staleFields(pickFields(correcting, CORRECTION_KEYS), pickFields(correctingLive, CORRECTION_KEYS))
    : [];
  const correctionBlocked = correctionStale.length > 0 || correctingGone;
  const [savingCorrection, setSavingCorrection] = useState(false);

  // Removal controls (InventoryRemovalDialogs.jsx): each dialog keeps the batch
  // as opened and reads its LIVE row, so its figures never go stale.
  const [removing, setRemoving] = useState(null);
  const [voiding, setVoiding] = useState(null);
  const [managingVaccines, setManagingVaccines] = useState(false);
  const removingLive = removing ? inventory.find((i) => i.id === removing.id) ?? null : null;
  const removingGone = Boolean(removing) && !loading && !loadError && !removingLive;
  const voidingLive = voiding ? inventory.find((i) => i.id === voiding.id) ?? null : null;
  const voidingGone = Boolean(voiding) && !loading && !loadError && !voidingLive;

  useEffect(() => {
    const unsubscribe = subscribeInventory((raw) => {
      // Today in Manila, resolved once per snapshot, where the data arrives.
      // The clock is never read during render, so normalization stays pure and
      // two renders of the same batch cannot disagree about what day it is.
      const today = manilaToday(Date.now());
      setRawInventory(raw);
      setInventory(raw.map((item) => normalizeInventoryItem(item, today)));
      setLoadError("");
      setLoading(false);
    }, (error) => {
      setLoadError(liveErrorMessage(error, "inventory"));
      setLoading(false);
    });
    return () => unsubscribe();
  }, []);

  const pageSize = 10;
  const changeStatusFilter = (value) => {
    setStatusFilter(value);
    setCurrentPage(1);
  };

  // A summary card filters the table AND brings it into view, so the rows it
  // just filtered are on screen. The page scrolls inside the shell's main
  // area, not the window, so scrollIntoView (which scrolls whichever
  // container holds the table) is used rather than window.scrollTo.
  // The scroll runs in an effect, after the filtered rows have rendered:
  // started in the click itself, the re-render cut the smooth scroll short.
  const tableCardRef = useRef(null);
  const [tableScrollRequest, setTableScrollRequest] = useState(0);
  const scrollToTable = () => setTableScrollRequest((n) => n + 1);
  useEffect(() => {
    if (!tableScrollRequest) return;
    const reduceMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    tableCardRef.current?.scrollIntoView({ behavior: reduceMotion ? "auto" : "smooth", block: "start" });
  }, [tableScrollRequest]);

  const openPriceDialog = (item) => {
    setPricing(item);
    setPriceInput(priceInputFor(item));
    setPriceError("");
  };

  const closePriceDialog = () => {
    setPricing(null);
    setPriceInput("");
    setPriceError("");
  };

  /**
   * Save a new selling price for one batch.
   *
   * FORWARD-ONLY, and the dialog says so. Orders already placed keep the price
   * snapshot they were created with; re-pricing here changes what the NEXT
   * order will be quoted and nothing else.
   */
  const handleSavePrice = async () => {
    if (savingPrice || !pricing || priceBlocked) return;

    const parsed = parsePesosToCentavos(priceInput);
    if (!parsed.ok) {
      setPriceError(
        {
          empty: "Enter a selling price.",
          "not-positive": "The price must be greater than zero.",
          "not-safe-integer":
            "That amount is too large to record exactly. Please check the figure.",
        }[parsed.reason] ?? "Enter an amount in pesos, e.g. 1250 or 1250.50."
      );
      document.getElementById("inv-price-input")?.focus();
      return;
    }

    setSavingPrice(true);
    setPriceError("");
    try {
      // No uid is passed: the service reads the authenticated session
      // itself, and the rules refuse anything that is not the caller.
      await updateStockPrice({
        inventoryId: pricing.id,
        sellingPriceCentavos: parsed.value,
        // Every batch price is entered with VAT included (2026-11-11).
        priceIsVatInclusive: true,
      });
      // The live subscription re-renders the row; nothing is patched locally,
      // so what is on screen is what Firestore actually holds.
      closePriceDialog();
      showToast(
        pricing.priceNeedsReconfirm
          ? `Price confirmed for batch ${pricing.batch}. It can be ordered again.`
          : `Price updated for batch ${pricing.batch}.`,
        "success"
      );
    } catch (error) {
      logSafeError("Update price", error);
      setPriceError(
        friendlyErrorMessage(error, "The price could not be saved. The previous price still applies — please try again.")
      );
    } finally {
      setSavingPrice(false);
    }
  };

  const openCorrectDialog = (item) => {
    setCorrecting(item);
    setCorrectInput(item.onHandValue != null ? String(item.onHandValue) : "");
    setCorrectReason("");
    setCorrectReasonCode("");
    setCorrectRequestId(newRequestId());
    setCorrectError("");
    setCorrectErrorField(null);
    // Opened from the batch details, it stacks ABOVE them (both are portaled
    // to the viewport and share one dialog stack): Escape or Cancel returns to
    // the batch, with its figures read from the live row.
  };

  const closeCorrectDialog = () => {
    setCorrecting(null);
    setCorrectInput("");
    setCorrectReason("");
    setCorrectReasonCode("");
    setCorrectError("");
    setCorrectErrorField(null);
    setCorrectLargePrompt(null);
  };

  /**
   * Correct a batch's on-hand quantity.
   *
   * The same validation the service and the rules apply runs here first, so an
   * impossible figure (below the reserved amount, not a whole number, no reason)
   * is refused before any write. The write itself re-reads the batch and is
   * bounded again server-side, so a stale on-screen figure cannot slip through.
   */
  const handleSaveCorrection = async ({ largeQuantityConfirmed = false } = {}) => {
    if (savingCorrection || !correcting || correctionBlocked) return;

    const raw = correctInput.trim();
    if (raw === "") {
      setCorrectError("Enter the corrected quantity.");
      setCorrectErrorField("quantity");
      document.getElementById("inv-correct-input")?.focus();
      return;
    }

    const pre = validateStockCorrection({
      newQuantity: Number(raw),
      currentQuantity: correcting.onHandValue,
      reservedQuantity: correcting.reservedValue,
      returnPendingQuantity: correcting.returnPendingValue,
      quarantinedQuantity: correcting.quarantinedValue,
      reasonCode: correctReasonCode,
      reason: correctReason,
      expired: correcting.level === "expired",
    });
    if (!pre.ok) {
      setCorrectError(pre.message);
      setCorrectErrorField(pre.field ?? null);
      document
        .getElementById(
          pre.field === "reason" ? "inv-correct-reason" : pre.field === "reasonCode" ? "inv-correct-code" : "inv-correct-input"
        )
        ?.focus();
      return;
    }

    if (isLargeStockQuantity(pre.value.newQuantity) && !largeQuantityConfirmed) {
      setCorrectError("");
      setCorrectErrorField(null);
      setCorrectLargePrompt(pre.value.newQuantity);
      return;
    }

    setCorrectLargePrompt(null);
    setSavingCorrection(true);
    setCorrectError("");
    setCorrectErrorField(null);
    try {
      // A server callable: it re-checks the batch as it is NOW (the figure
      // shown must still be the stored one), the held-units floor and the
      // expired-stock rule, and writes a permanent before/after audit entry.
      const result = await correctStockQuantity({
        requestId: correctRequestId,
        inventoryId: correcting.id,
        expectedQuantity: correcting.source.quantity,
        newQuantity: pre.value.newQuantity,
        reasonCode: pre.value.reasonCode,
        reason: pre.value.reason,
        largeQuantityConfirmed,
      });
      const batch = correcting.batch;
      const freed = (result?.reallocated ?? []).reduce((sum, a) => sum + (a.units || 0), 0);
      closeCorrectDialog();
      showToast(
        freed > 0
          ? `Stock corrected for batch ${batch}. ${freed} vial${freed === 1 ? "" : "s"} went to waiting orders.`
          : `Stock corrected for batch ${batch}.`,
        "success"
      );
    } catch (error) {
      logSafeError("Correct stock", error);
      // A reused id means an earlier attempt already went through.
      if (error?.code === "idempotency-conflict") setCorrectRequestId(newRequestId());
      setCorrectError(
        friendlyErrorMessage(error, "The stock could not be corrected. Nothing was changed — please try again.")
      );
    } finally {
      setSavingCorrection(false);
    }
  };

  // One catalog listener for the page; each batch inherits its product's VAT.
  // A failed catalog is flagged: without it every batch would read "Not
  // classified", which would be a statement nothing checked.
  useEffect(
    () =>
      subscribeVaccines(
        (docs) => {
          setVaccines(docs);
          setCatalogError(false);
        },
        () => setCatalogError(true)
      ),
    []
  );
  const vaccinesById = useMemo(() => new Map(vaccines.map((v) => [v.id, v])), [vaccines]);
  const inactiveIds = useInventoryVisibility(catalogError ? null : vaccines, rawInventory);
  const listedInventory = useMemo(
    () => showInactive ? inventory : inventory.filter((item) => !inactiveIds.has(item.vaccineId)),
    [inventory, showInactive, inactiveIds]
  );
  const inventoryWithVat = useMemo(
    () =>
      inventory.map((item) => {
        const cls = batchVatClassification(item, vaccinesById);
        return {
          ...item,
          vatClassification: cls,
          vatLabel: cls ? PRODUCT_VAT_LABELS[cls] : NOT_CLASSIFIED,
          vaccineProductName: vaccinesById.get(item.vaccineId)?.vaccineName || item.name,
          vaccineArchived: vaccinesById.get(item.vaccineId)?.archived === true,
        };
      }),
    [inventory, vaccinesById]
  );
  // The drawer reads the live row, so a classification saved from it shows at once.
  const drawerItem = selectedVaccine
    ? inventoryWithVat.find((item) => item.id === selectedVaccine.id) ?? selectedVaccine
    : null;

  const openBatchDetails = (item) => {
    setSelectedVaccine(item);
    setBatchBaseline({ ...item.metadata });
    setBatchDraft({ ...item.metadata });
    setBatchError("");
  };
  const closeBatchDetails = () => {
    if (savingBatch) return;
    setSelectedVaccine(null);
    setBatchDraft(null);
    setBatchBaseline(null);
    setBatchError("");
  };
  const saveBatchDetails = async () => {
    if (!drawerItem || !batchDraft || !batchBaseline || savingBatch) return;
    if (Object.keys(batchBaseline).every((key) => batchDraft[key]?.trim() === batchBaseline[key])) {
      closeBatchDetails();
      return;
    }
    // Location, Supplier and Lot Number are optional (Add Stock collects no location).
    if (!batchDraft.batchId.trim() || !batchDraft.manufacturingDate || !batchDraft.expiryDate ||
        !batchDraft.manufacturer.trim()) {
      setBatchError("Enter the Batch ID, manufacturing and expiry dates, and manufacturer before saving.");
      return;
    }
    setSavingBatch(true);
    setBatchError("");
    try {
      await saveBatchMetadata({ inventoryId: drawerItem.id, expected: batchBaseline, ...batchDraft });
      showToast("Batch details saved. Stock quantities were unchanged.", "success");
      setSelectedVaccine(null);
      setBatchDraft(null);
      setBatchBaseline(null);
    } catch (error) {
      logSafeError("Save batch details", error);
      setBatchError(friendlyErrorMessage(error, "Batch details could not be saved. Review the current record and try again."));
    } finally {
      setSavingBatch(false);
    }
  };

  const saveVatClassification = async () => {
    if (!drawerItem?.vaccineId || savingVat || !vatChoice) return;
    setSavingVat(true);
    try {
      await setVaccineVatClassification(drawerItem.vaccineId, vatChoice);
      setVatChoice("");
      showToast(
        `${drawerItem.vaccineProductName} is now ${PRODUCT_VAT_LABELS[vatChoice]}. Future orders use it; existing orders are unchanged.`,
        "success"
      );
    } catch (error) {
      logSafeError("Set VAT classification", error);
      showToast(
        friendlyErrorMessage(error, "The VAT classification could not be saved. Nothing was changed — please try again."),
        "error"
      );
    } finally {
      setSavingVat(false);
    }
  };

  const filteredVaccines = useMemo(() => {
    const isExpiryWatchFilter = statusFilter === "watch" || WATCH_LEVELS.has(statusFilter);
    return inventoryWithVat.filter((item) => {
      if (!showInactive && inactiveIds.has(item.vaccineId)) return false;
      if (isExpiryWatchFilter && !needsExpiryWatch(item)) return false;
      const searchValue =
        `${item.name} ${item.type} ${item.batch} ${item.status}`.toLowerCase();

      const matchesSearch = searchValue.includes(searchTerm.toLowerCase());
      const daysUntilExpiry = item.daysRemaining ?? Infinity;
      const matchesStatus = statusFilter === "all" ||
        (statusFilter === "next90" && daysUntilExpiry >= 0 && daysUntilExpiry <= 90) ||
        (statusFilter === "next180" && daysUntilExpiry >= 0 && daysUntilExpiry <= 180) ||
        (statusFilter === "watch" && WATCH_LEVELS.has(item.level)) ||
        item.level === statusFilter;
      const matchesStock = STOCK_FILTERS[stockFilter]?.test(item) ?? true;
      const matchesType = typeFilter.length === 0 || typeFilter.includes(item.type);

      return matchesSearch && matchesStatus && matchesStock && matchesType;
    });
  }, [inventoryWithVat, searchTerm, statusFilter, stockFilter, typeFilter, showInactive, inactiveIds]);

  // Every type the listed batches carry, for the filter dialog.
  const vaccineTypes = useMemo(
    () => [...new Set(inventory.map((item) => item.type))].sort((a, b) => a.localeCompare(b)),
    [inventory]
  );
  const activeFilterCount = typeFilter.length + Number(stockFilter !== "all") + Number(statusFilter !== "all");
  const applyFilters = ({ types, status, expiry }) => {
    setTypeFilter(types);
    setStockFilter(status);
    changeStatusFilter(expiry);
    setFiltersOpen(false);
  };

  /**
   * Download the currently filtered inventory as a real .xlsx workbook.
   *
   * Exports every matching in-memory row in the order shown — not just the
   * paginated page — so the file reflects the admin's active search and filters.
   * The heavy spreadsheet library is imported lazily inside the service, so it
   * stays out of the initial bundle until this button is pressed.
   */
  const handleExport = async () => {
    // Guard against a second click while a workbook is already being built, and
    // against generating a misleading empty file.
    if (exporting || filteredVaccines.length === 0) return;

    setExporting(true);
    try {
      const { fileName } = await downloadInventoryWorkbook(filteredVaccines);
      showToast(`Downloaded ${filteredVaccines.length} batches to ${fileName}.`, "success");
    } catch (error) {
      if (error instanceof EmptyInventoryExportError) return;
      logSafeError("Inventory export", error);
      showToast("The inventory download failed. Please try again.", "error");
    } finally {
      setExporting(false);
    }
  };

  // Voided batches are records of mistaken entries, not stock: they stay in the
  // table (tagged) but never count toward the stock figures and expiry cards.
  const stockBatches = useMemo(() => listedInventory.filter((i) => !i.voided), [listedInventory]);
  // Batches per vaccine product, for Manage vaccines.
  const batchCounts = useMemo(() => {
    const counts = new Map();
    for (const i of inventory) if (!i.voided && i.vaccineId) counts.set(i.vaccineId, (counts.get(i.vaccineId) ?? 0) + 1);
    return counts;
  }, [inventory]);

  const availabilitySummary = useMemo(() => buildVaccineAvailabilitySummary(stockBatches), [stockBatches]);
  const watchedBatches = useMemo(() => stockBatches.filter(needsExpiryWatch), [stockBatches]);

  const criticalAndExpiring = useMemo(() => {
    const days = (i) => i.daysRemaining ?? Infinity;
    return watchedBatches
      .filter((i) => i.level === "expired" || i.level === "critical")
      .sort((a, b) => days(a) - days(b))
      .slice(0, 3);
  }, [watchedBatches]);

  const expiredCount = useMemo(
    () => watchedBatches.filter((i) => i.level === "expired").length,
    [watchedBatches]
  );
  const criticalCount = useMemo(
    () => watchedBatches.filter((i) => i.level === "critical").length,
    [watchedBatches]
  );
  const warningCount = useMemo(
    () => watchedBatches.filter((i) => i.level === "warning").length,
    [watchedBatches]
  );

  const totalPages = Math.max(1, Math.ceil(filteredVaccines.length / pageSize));

  // Changing a filter can leave the current page past the end of the results.
  // Clamped here during render rather than reset from an effect: setting state
  // in an effect body renders once with the stale page and again with the new
  // one, and the intermediate frame is the wrong page.
  const safePage = Math.min(currentPage, totalPages);

  const paginatedVaccines = filteredVaccines.slice(
    (safePage - 1) * pageSize,
    safePage * pageSize
  );

  // The open price dialog's legacy-price choice (VAT recorded as exclusive),
  // or null for an ordinary re-price.
  const reconfirm = pricing?.priceNeedsReconfirm
    ? describePriceReconfirmation({
        priceCentavos: pricing.priceCentavos,
        priceIsVatInclusive: pricing.priceIsVatInclusive,
        vatClassification: pricing.vatClassification ?? null,
      })
    : null;

  return (
    <AdminLayout
      active="inventory"
      title="Inventory"
      description="Real-time vaccine stock and batch status."
      actions={
        <>
          {/* One primary action; the rest wait under "More" (2026-12-13). */}
          <ActionMenu>
            {/* Exports the currently filtered inventory to a real .xlsx workbook.
                Disabled while loading, while a workbook is generating, or when no
                rows match — so it never produces a misleading empty file. */}
            <MenuItem
              onClick={handleExport}
              disabled={loading || exporting || filteredVaccines.length === 0}
            >
              <Download size={16} aria-hidden="true" />
              {exporting ? "Exporting…" : "Export to Excel"}
            </MenuItem>
            <MenuItem onClick={() => setManagingVaccines(true)} disabled={loading}>
              <Archive size={16} aria-hidden="true" />
              Manage vaccines
            </MenuItem>
            <MenuItem onClick={() => navigate("/admin/add-vaccine")}>
              <Plus size={16} aria-hidden="true" />
              Add Vaccine
            </MenuItem>
          </ActionMenu>
          <button
            type="button"
            className="qc-btn qc-btn-primary"
            onClick={() => navigate("/admin/add-stock")}
          >
            <Plus size={16} aria-hidden="true" />
            Add Stock
          </button>
        </>
      }
    >
      <ToastRegion toast={toast} onDismiss={dismissToast} />

        <section className="v2-inventory-summary-grid">
          <KpiCard
            label="Total batches"
            value={loading || loadError ? "—" : listedInventory.length}
            context={showInactive ? "Including inactive inventory" : "Excluding long-empty inventory"}
            tone="neutral"
            onClick={() => { changeStatusFilter("all"); scrollToTable(); }}
          />

          {/* One card for the three exclusive expiry bands (expired, within
              30 days, 31–90 days): each batch is counted once, by its derived
              level, and the click filters to exactly those three levels
              ("watch"), so the figure always equals the filtered list. The
              breakdown keeps each band visible; each band is still its own
              option in the expiry filter. */}
          <KpiCard
            label="Expired or within 90 days"
            value={loading || loadError ? "—" : expiredCount + criticalCount + warningCount}
            context={loading || loadError ? "By expiry date" : `${expiredCount} expired · ${criticalCount} within 30d · ${warningCount} in 31–90d`}
            tone={expiredCount > 0 ? "danger" : "warning"}
            attention={!loading && !loadError && expiredCount > 0}
            onClick={() => { changeStatusFilter("watch"); scrollToTable(); }}
          />
        </section>

        <section className="v2-hub-grid">
          <StockOverviewCard summary={availabilitySummary} loading={loading} unavailable={Boolean(loadError)} />

          <ExpiryWatchCard
            batches={criticalAndExpiring}
            expired={expiredCount}
            critical={criticalCount}
            warning={warningCount}
            loading={loading}
            unavailable={Boolean(loadError)}
            onFilter={changeStatusFilter}
            onOpenBatch={openBatchDetails}
          />
        </section>

        <section className="v2-inventory-table-card" ref={tableCardRef}>
          <InventoryVisibilityToggle checked={showInactive} count={inactiveIds.size}
            onChange={(value) => { setShowInactive(value); setCurrentPage(1); }} />
          <div className="v2-inventory-toolbar">
            <div className="v2-inventory-search">
              <Search size={15} />
              <input
                placeholder="Search vaccine name, batch ID, or type..."
                value={searchTerm}
                onChange={(e) => { setSearchTerm(e.target.value); setCurrentPage(1); }}
              />
            </div>

            <div className="v2-inventory-filters">
              <select
                className="v2-expiry-select"
                aria-label="Filter batches by expiry"
                value={statusFilter}
                onChange={(e) => changeStatusFilter(e.target.value)}
              >
                {EXPIRY_OPTIONS.map((option) => (
                  <option key={option.value} value={option.value}>{option.label}</option>
                ))}
              </select>

              <button type="button" className="catalog-filter-trigger" onClick={() => setFiltersOpen(true)} aria-haspopup="dialog">
                <Filter size={16} aria-hidden="true" /> Advanced filters
                {activeFilterCount > 0 && <span aria-label="Filters active">{activeFilterCount}</span>}
              </button>
            </div>
          </div>

          {/* The bulk bar is gone.
              "Mark as Checked" and "Generate Report" only raised a toast — no
              batch was marked, no report produced — and "Clear" existed solely
              to undo a selection that did nothing. Selecting rows had no
              supported operation behind it at all, so the checkboxes went with
              it. Per-batch actions are unaffected: Set/Edit price still writes,
              and a row still opens its detail drawer. */}
          {/* "On hand" is the batch's `quantity`: every unit the business holds
              and has not yet DELIVERED. It drops only when a delivery is
              completed, a return is written off as missing, or an Admin
              corrects it — so it includes stock out with riders. */}
          <InfoHint label="How stock quantities are calculated">On hand counts every unit not yet delivered, including stock reserved for orders, out with riders, returned from a failed delivery and awaiting a decision, or quarantined. Available is what remains for new orders.</InfoHint>
          <div className="v2-table-scroll">
            <table className="v2-vaccine-table">
              <thead>
                <tr>
                  <th>Vaccine name</th>
                  <th>Batch ID</th>
                  <th>Expiry date</th>
                  <th title="Not yet delivered — includes stock out with riders">On hand</th>
                <th>Reserved</th>
                <th title="On hand minus reserved, returned-awaiting-decision and quarantined">Available</th>
                  <th>Unit price</th>
                  <th>Status</th>
                  <th></th>
                </tr>
              </thead>

              <tbody>
                {paginatedVaccines.map((item) => (
                  <tr
                    key={item.id}
                    className={`v2-row-${item.level}`}
                    onClick={() => openBatchDetails(item)}
                  >
                    <td>
                      <div className="v2-vaccine-cell">
                        <div>
                          <strong>{item.name}</strong>
                          <small>{item.type}</small>
                          {item.voided && <span className="inv-tag inv-tag-voided">Voided</span>}
                          {item.vaccineArchived && <span className="inv-tag inv-tag-archived">Vaccine archived</span>}
                          {inactiveIds.has(item.vaccineId) && <span className="inv-tag">Inactive — long-empty stock</span>}
                        </div>
                      </div>
                    </td>

                    <td>{item.batch}</td>
                    <td>{item.expiry}</td>
                    <td>{item.onHand}</td>
                    <td>{item.reserved}</td>
                    <td>
                      {item.voided ? "—" : item.available}
                      {item.outOfStock && <small className="inv-out-of-stock">{OUT_OF_STOCK_LABEL}</small>}
                      {item.flags.length > 0 && (
                        <span className="inv-flag" title={item.flags.join(" · ")}>
                          {' '}⚠
                        </span>
                      )}
                    </td>

                    {/* An unpriced batch reads "—", never "₱0.00". Zero is a
                        price someone chose; this is the absence of one, and
                        the two lead to different actions. */}
                    <td className={item.priceCentavos === null ? "inv-unpriced" : "tnum"}>
                      {item.price}
                      {item.priceCentavos !== null && item.priceIsVatInclusive !== null && (
                        <small className="inv-price-legacy-tag">{item.priceIsVatInclusive ? "VAT included" : "Before VAT"}</small>
                      )}
                      {item.priceNeedsReconfirm && (
                        <small className="inv-price-legacy-tag">
                          {item.priceIsVatInclusive === false ? "Legacy · VAT exclusive" : "VAT not recorded"}
                        </small>
                      )}
                    </td>

                    <td>
                      <span className={`v2-stock-status ${item.level}`}>
                        {item.status}
                      </span>
                    </td>

                    <td onClick={(e) => e.stopPropagation()}>
                      {/* A voided batch is a record, not stock: nothing to price. */}
                      {!item.voided && <button
                        type="button"
                        className="inv-price-btn"
                        onClick={() => openPriceDialog(item)}
                      >
                        {item.priceCentavos === null
                          ? "Set price"
                          : item.priceNeedsReconfirm
                            ? "Re-confirm price"
                            : "Edit price"}
                      </button>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {loading && (
            <div className="v2-empty-inventory">
              <Package size={28} />
              <strong>Loading inventory...</strong>
              <p>Loading vaccine batches.</p>
            </div>
          )}

          {!loading && loadError && (
            <div className="v2-empty-inventory" role="alert">
              <Package size={28} />
              <strong>Inventory unavailable</strong>
              <p>{loadError}</p>
            </div>
          )}

          {!loading && !loadError && catalogError && (
            <p className="v2-catalog-notice" role="status">
              Product VAT classifications could not be loaded, so they are not shown accurately here.
            </p>
          )}

          {!loading && !loadError && filteredVaccines.length === 0 && (
            <div className="v2-empty-inventory">
              <Package size={28} />
              <strong>No vaccine batches found</strong>
              <p>
                {inventory.length === 0
                  ? "No stock has been added yet. Use Add Stock to register a batch."
                  : "Try changing the search keyword or selected filters."}
              </p>
            </div>
          )}

          {/* The shared pager (Med Rep Inventory uses the same one): outlined
              Previous / Next, "Page n of N" and the visible range. */}
          <div className="v2-inventory-footer">
            <PageNav page={safePage} total={filteredVaccines.length} onPageChange={setCurrentPage} label="Inventory pages" />
          </div>
        </section>

      {filtersOpen && (
        <CatalogFilterDialog
          scope={adminWrapperClassFor("/admin/inventory")}
          title="Inventory filters"
          types={vaccineTypes}
          selectedTypes={typeFilter}
          status={stockFilter}
          statusOptions={STOCK_OPTIONS}
          expiry={statusFilter}
          expiryOptions={EXPIRY_OPTIONS}
          onApply={applyFilters}
          onClose={() => setFiltersOpen(false)}
        />
      )}

      {drawerItem && (
        <InventoryBatchDialog
          resetKey={drawerItem.id}
          badge={drawerItem.voided ? "Voided" : drawerItem.status}
          badgeTone={drawerItem.voided ? "unknown" : drawerItem.level}
          title={drawerItem.name}
          description={`${drawerItem.type} vaccine batch details.`}
          onClose={closeBatchDetails}
          footer={
            <div className="inv-batch-footer-stack">
            <div className="inv-batch-save-actions">
              <button type="button" className="inv-price-cancel" onClick={closeBatchDetails} disabled={savingBatch}>Cancel</button>
              <button type="button" className="v2-blue-action" onClick={saveBatchDetails} disabled={savingBatch || drawerItem.voided || !batchDraft || Object.keys(batchBaseline || {}).every((key) => batchDraft[key]?.trim() === batchBaseline[key])}>
                {savingBatch ? "Saving…" : "Save Changes"}
              </button>
            </div>
            <div className="v2-modal-actions">
              {/* No Add Stock here: new stock enters from the page header's
                  Add Stock; a batch's quantity changes only via Correct stock. */}
              <button
                type="button"
                className="inv-price-cancel"
                onClick={() => openCorrectDialog(drawerItem)}
                disabled={drawerItem.voided}
              >
                Correct stock
              </button>

              {/* Removal controls — server-checked, audited, never a delete. */}
              <button
                type="button"
                className="inv-price-cancel"
                onClick={() => setRemoving(drawerItem)}
                disabled={drawerItem.voided}
              >
                Remove unusable stock
              </button>

              <button
                type="button"
                className="inv-price-cancel inv-danger-outline"
                onClick={() => setVoiding(drawerItem)}
                disabled={drawerItem.voided}
              >
                Void batch
              </button>

              {/* "View Batch History" and "Flag for Review" were removed.
                  Neither had anything behind it: there is no history source to
                  open — a batch document holds only its current state, with no
                  audit trail of changes — and no flag schema, writer, reader or
                  review workflow exists, so "flagged for review" recorded
                  nothing and no one would ever have seen it.

                  Both are worth building, and neither is invented here: a
                  history view needs an append-only trail that does not exist
                  yet, and a review flag needs a decision about what a flag
                  means and who acts on it. The batch's price is edited from its
                  table row. */}
            </div>
            </div>
          }
        >
            {drawerItem.voided && (
              <p className="inv-removal-warning" role="note">
                Voided{drawerItem.voidedByEmail ? ` by ${drawerItem.voidedByEmail}` : ""}
                {drawerItem.voidReason ? ` — ${drawerItem.voidReason}` : ""}. This batch is kept as a record only: it is
                not stock and cannot be ordered.
              </p>
            )}
            {drawerItem.vaccineArchived && !drawerItem.voided && (
              <p className="inv-removal-warning" role="note">
                {drawerItem.vaccineProductName} is archived, so this batch is not offered for new orders. Orders already
                waiting for it can still receive its stock. Restore the vaccine from Manage vaccines.
              </p>
            )}
            <div className="v2-modal-detail-grid">
              <div>
                <label htmlFor="inv-batch-id">Batch ID</label>
                <input id="inv-batch-id" value={batchDraft?.batchId ?? ""} maxLength={64} disabled={savingBatch || drawerItem.voided || drawerItem.batchIdLocked} onChange={(e) => setBatchDraft((old) => ({ ...old, batchId: e.target.value }))} />
                {drawerItem.batchIdLocked && <small>Locked after first use or where usage history is unknown.</small>}
              </div>

              {/* Stock figures as three labelled tiles (was "38 / 5 / 32").
                  Same values as before; only the presentation changed. */}
              <section className="inv-stock-figures" aria-label="Stock quantities">
                <dl className="inv-stock-tiles">
                  <div title="Every unit not yet delivered: includes reserved stock, stock out with riders, returns awaiting a decision and quarantined stock">
                    <dt>On hand</dt>
                    <dd className="tnum">{drawerItem.onHand}</dd>
                  </div>
                  <div title="Held for active orders">
                    <dt>Reserved</dt>
                    <dd className="tnum">{drawerItem.reserved}</dd>
                  </div>
                  <div title="Ready for new orders">
                    <dt>Available</dt>
                    <dd className="tnum">{drawerItem.voided ? "—" : drawerItem.available}</dd>
                  </div>
                </dl>
                {drawerItem.outOfStock && <small className="inv-out-of-stock">{OUT_OF_STOCK_LABEL}</small>}
                {drawerItem.flags.length > 0 && (
                  <small className="inv-flag-list">
                    {drawerItem.flags.join(" · ")}
                  </small>
                )}
                <InfoHint label="About these figures">
                  On hand is every vial not yet delivered, including reserved ones. Reserved is held for active orders.
                  Available is ready for new orders. To change a quantity, use Correct stock, so it is checked and logged.
                </InfoHint>
              </section>

              <div>
                <label htmlFor="inv-batch-manufacturing">Manufacturing Date</label>
                <input id="inv-batch-manufacturing" type="date" value={batchDraft?.manufacturingDate ?? ""} disabled={savingBatch || drawerItem.voided} onChange={(e) => setBatchDraft((old) => ({ ...old, manufacturingDate: e.target.value }))} />
              </div>

              <div>
                <label htmlFor="inv-batch-expiry">Expiry Date</label>
                <input id="inv-batch-expiry" type="date" value={batchDraft?.expiryDate ?? ""} disabled={savingBatch || drawerItem.voided} onChange={(e) => setBatchDraft((old) => ({ ...old, expiryDate: e.target.value }))} />
              </div>

              <div>
                <label htmlFor="inv-batch-location">Location</label>
                <input id="inv-batch-location" value={batchDraft?.location ?? ""} placeholder="Not recorded" maxLength={120} disabled={savingBatch || drawerItem.voided} onChange={(e) => setBatchDraft((old) => ({ ...old, location: e.target.value }))} />
              </div>

              <div>
                <label htmlFor="inv-batch-manufacturer">Manufacturer</label>
                <input id="inv-batch-manufacturer" value={batchDraft?.manufacturer ?? ""} maxLength={120} disabled={savingBatch || drawerItem.voided} onChange={(e) => setBatchDraft((old) => ({ ...old, manufacturer: e.target.value }))} />
              </div>

              <div>
                <label htmlFor="inv-batch-supplier">Supplier</label>
                <input id="inv-batch-supplier" value={batchDraft?.supplier ?? ""} placeholder="Not recorded" maxLength={120} disabled={savingBatch || drawerItem.voided} onChange={(e) => setBatchDraft((old) => ({ ...old, supplier: e.target.value }))} />
              </div>

              <div>
                <label htmlFor="inv-batch-lot">Lot Number</label>
                <input id="inv-batch-lot" value={batchDraft?.lotNumber ?? ""} placeholder="Not recorded" maxLength={64} disabled={savingBatch || drawerItem.voided} onChange={(e) => setBatchDraft((old) => ({ ...old, lotNumber: e.target.value }))} aria-describedby="inv-batch-lot-note" />
                <small id="inv-batch-lot-note">Printed as LN on invoices; blank prints the Batch ID.</small>
              </div>

              <BatchPurchaseCost key={drawerItem.id} inventoryId={drawerItem.id} />

              <div className="inv-vat-field">
                <span>VAT Classification</span>
                <strong>{drawerItem.vatLabel}</strong>
                {drawerItem.vaccineId ? (
                  <div className="inv-vat-edit">
                    <select
                      id="inv-vat-choice"
                      aria-label="Set VAT classification for this vaccine"
                      value={vatChoice}
                      onChange={(e) => setVatChoice(e.target.value)}
                      disabled={savingVat}
                    >
                      <option value="">{drawerItem.vatClassification ? "Change…" : "Classify…"}</option>
                      {SELECTABLE_PRODUCT_VAT_CLASSIFICATIONS.filter((v) => v !== drawerItem.vatClassification).map((v) => (
                        <option key={v} value={v}>
                          {PRODUCT_VAT_LABELS[v]}
                        </option>
                      ))}
                    </select>
                    <button type="button" onClick={saveVatClassification} disabled={!vatChoice || savingVat}>
                      {savingVat ? "Saving…" : "Save"}
                    </button>
                    <small>Applies to {drawerItem.vaccineProductName} for future orders only.</small>
                  </div>
                ) : (
                  <small>
                    Not linked to a registered vaccine, so it cannot be classified
                    or ordered.
                  </small>
                )}
              </div>
            </div>
            {batchError && <p className="inv-batch-error" role="alert">{batchError}</p>}

            {/* "2 reserved" is always inspectable: which orders hold it,
                and whether those add up to the batch's counter. */}
            <ReservationProvenance key={drawerItem.id} inventoryId={drawerItem.id} />

            {/* Quarantine, disposal and void entries for this batch (audit). */}
            <BatchRemovalHistory inventoryId={drawerItem.id} />
        </InventoryBatchDialog>
      )}

      {removing && (
        <RemoveStockDialog
          key={removing.id}
          item={removing}
          live={removingLive}
          gone={removingGone}
          onClose={() => setRemoving(null)}
          onDone={(message) => {
            setRemoving(null);
            showToast(message, "success");
          }}
        />
      )}

      {voiding && (
        <VoidBatchDialog
          key={voiding.id}
          item={voiding}
          live={voidingLive}
          gone={voidingGone}
          onClose={() => setVoiding(null)}
          onDone={(message) => {
            setVoiding(null);
            showToast(message, "success");
          }}
          onRemoveInstead={() => {
            const batch = voiding;
            setVoiding(null);
            setRemoving(batch);
          }}
        />
      )}

      {managingVaccines && (
        <ManageVaccinesDialog
          vaccines={vaccines}
          batchCounts={batchCounts}
          onClose={() => setManagingVaccines(false)}
          onDone={(message) => showToast(message, "success")}
        />
      )}

      {pricing && (
        <InventoryDialog
          labelledBy="inv-price-title"
          onClose={closePriceDialog}
          busy={savingPrice}
          className="inv-price-modal"
        >
            <button
              type="button"
              className="v2-inventory-modal-close"
              onClick={closePriceDialog}
              aria-label="Close"
            >
              <X size={18} />
            </button>

            <h2 id="inv-price-title">{reconfirm ? "Re-confirm selling price" : "Set selling price"}</h2>

            <p className="inv-price-batch">
              <strong>{pricing.name}</strong>
              <span>Batch {pricing.batch}</span>
            </p>

            {/* A legacy price: show what was recorded and what it came to, and
                let the Admin choose. Nothing is converted automatically — a
                choice only fills the field; Save is still required. */}
            {reconfirm && (
              <div className="inv-price-legacy" role="note">
                <p className="inv-price-legacy-note">{reconfirm.recordedNote}</p>
                <p>{reconfirm.recordedLine}</p>
                <p>{reconfirm.explanation}</p>
                <p>
                  Enter the price per vial with VAT included
                  {reconfirm.options.length > 0 ? ", or use one of these amounts:" : "."}
                </p>
                <div className="inv-price-legacy-options">
                  {reconfirm.options.map((option) => (
                    <button
                      key={option.key}
                      type="button"
                      className="inv-price-legacy-option"
                      onClick={() => {
                        setPriceInput(centavosToInputValue(option.centavos));
                        setPriceError("");
                      }}
                      disabled={savingPrice}
                    >
                      <strong>{option.label}</strong>
                      <span>{option.detail}</span>
                    </button>
                  ))}
                </div>
              </div>
            )}

            <label htmlFor="inv-price-input">Unit selling price (₱)</label>
            <input
              id="inv-price-input"
              type="text"
              inputMode="decimal"
              placeholder="e.g. 1250.00"
              value={priceInput}
              onChange={(e) => setPriceInput(e.target.value)}
              aria-invalid={priceError ? "true" : undefined}
              aria-describedby={priceError ? "inv-price-error inv-price-help" : "inv-price-help"}
            />
            <small id="inv-price-help">
              The amount per vial, with VAT included. Applies to this batch
              only, and only to orders placed from now on — orders already
              placed keep the price they were quoted.
            </small>
            {pricing.priceIsVatInclusive === false && Number.isSafeInteger(pricing.priceCentavos) && (
              <p className="inv-price-converted" role="status">
                This batch was entered before VAT ({formatCentavos(pricing.priceCentavos)}).
                {pricing.vatClassification === "vatable"
                  ? " The amount above adds the 12% VAT it was being sold with, so saving it keeps the same price."
                  : " Its product has no VAT, so the amount is the same."}
              </p>
            )}

            <StaleEditNotice
              labels={priceStale.length > 0 ? ["The selling price"] : []}
              gone={pricingGone}
              what="this batch"
              disabled={savingPrice}
              onLoadLatest={() => {
                setPricing(pricingLive);
                setPriceInput(priceInputFor(pricingLive));
                setPriceError("");
              }}
              onKeepMine={() => setPricing(pricingLive)}
            />

            {/* assertive: it reports the outcome of an action just taken. */}
            <div aria-live="assertive">
              {priceError && (
                <p id="inv-price-error" className="inv-price-error" role="alert">
                  {priceError}
                </p>
              )}
            </div>

            <div className="inv-price-actions">
              <button
                type="button"
                className="inv-price-cancel"
                onClick={closePriceDialog}
                disabled={savingPrice}
              >
                Cancel
              </button>
              <button
                type="button"
                className="inv-price-save"
                onClick={handleSavePrice}
                disabled={savingPrice || priceBlocked}
              >
                {savingPrice ? "Saving…" : reconfirm ? "Confirm price" : "Save price"}
              </button>
            </div>
        </InventoryDialog>
      )}

      {correcting && (
        <InventoryDialog
          labelledBy="inv-correct-title"
          onClose={closeCorrectDialog}
          busy={savingCorrection}
          className="inv-price-modal"
        >
            <button
              type="button"
              className="v2-inventory-modal-close"
              onClick={closeCorrectDialog}
              aria-label="Close"
            >
              <X size={18} />
            </button>

            <h2 id="inv-correct-title">Correct stock quantity</h2>

            <p className="inv-price-batch">
              <strong>{correcting.name}</strong>
              <span>Batch {correcting.batch}</span>
            </p>

            <p className="inv-correct-current">
              On hand <strong>{correcting.onHand}</strong> · Reserved{" "}
              <strong>{correcting.reserved}</strong> · Available{" "}
              <strong>{correcting.available}</strong>
            </p>

            <label htmlFor="inv-correct-input">Corrected on-hand quantity (vials)</label>
            <input
              id="inv-correct-input"
              type="number"
              min="0"
              step="1"
              inputMode="numeric"
              placeholder="e.g. 120"
              value={correctInput}
              onChange={(e) => {
                setCorrectInput(e.target.value);
                setCorrectLargePrompt(null);
              }}
              aria-invalid={correctErrorField === "quantity" ? "true" : undefined}
              aria-describedby={
                correctError && correctErrorField !== "reason" ? "inv-correct-error inv-correct-help" : "inv-correct-help"
              }
            />
            <small id="inv-correct-help">
              Fixes the recorded on-hand figure. It cannot go below the vials
              reserved, returned awaiting a decision or quarantined, and
              it does not change reservations or any order already placed.
              Damaged, expired or recalled vials are not a correction — use
              Remove unusable stock.
            </small>

            <label htmlFor="inv-correct-code">What kind of correction is this?</label>
            <select
              id="inv-correct-code"
              className="inv-correct-code"
              value={correctReasonCode}
              onChange={(e) => setCorrectReasonCode(e.target.value)}
              aria-invalid={correctErrorField === "reasonCode" ? "true" : undefined}
            >
              <option value="">Choose…</option>
              {CORRECTION_REASON_CODES.map((code) => (
                <option key={code} value={code}>
                  {CORRECTION_REASON_LABELS[code]}
                </option>
              ))}
            </select>

            <label htmlFor="inv-correct-reason">Reason — at least 10 characters (kept permanently in the audit trail)</label>
            <textarea
              id="inv-correct-reason"
              rows={2}
              placeholder="e.g. Miscounted at intake — recount confirms 120"
              value={correctReason}
              onChange={(e) => setCorrectReason(e.target.value)}
              aria-invalid={correctErrorField === "reason" ? "true" : undefined}
              aria-describedby={correctErrorField === "reason" ? "inv-correct-error" : undefined}
            />

            <StaleEditNotice
              labels={correctionStale.map((f) => CORRECTION_LABELS[f] ?? f)}
              gone={correctingGone}
              what="this batch"
              disabled={savingCorrection}
              onLoadLatest={() => {
                setCorrecting(correctingLive);
                setCorrectInput(correctingLive.onHandValue != null ? String(correctingLive.onHandValue) : "");
                setCorrectError("");
                setCorrectErrorField(null);
              }}
              onKeepMine={() => setCorrecting(correctingLive)}
            />

            {/* assertive: it reports the outcome of an action just taken. */}
            <div aria-live="assertive">
              {correctError && (
                <p id="inv-correct-error" className="inv-price-error" role="alert">
                  {correctError}
                </p>
              )}
            </div>

            {correctLargePrompt !== null && (
              <div className="inv-large-quantity" role="alert">
                <strong>Is this quantity correct?</strong>
                <p>{largeQuantityMessage(correctLargePrompt)} If the figure is right, it will be saved as entered.</p>
                <div className="inv-large-quantity-actions">
                  <button
                    type="button"
                    className="inv-price-cancel"
                    onClick={() => {
                      setCorrectLargePrompt(null);
                      document.getElementById("inv-correct-input")?.focus();
                    }}
                  >
                    Change the quantity
                  </button>
                  <button
                    type="button"
                    className="inv-price-save"
                    onClick={() => handleSaveCorrection({ largeQuantityConfirmed: true })}
                  >
                    Yes, save {correctLargePrompt.toLocaleString("en-PH")} vials
                  </button>
                </div>
              </div>
            )}

            <div className="inv-price-actions" hidden={correctLargePrompt !== null}>
              <button
                type="button"
                className="inv-price-cancel"
                onClick={closeCorrectDialog}
                disabled={savingCorrection}
              >
                Cancel
              </button>
              <button
                type="button"
                className="inv-price-save"
                onClick={handleSaveCorrection}
                disabled={savingCorrection || correctionBlocked}
              >
                {savingCorrection ? "Saving…" : "Save correction"}
              </button>
            </div>
        </InventoryDialog>
      )}
    </AdminLayout>
  );
}

const STOCK_OVERVIEW_HINT = [
  "Counts vaccine products with visible batch records.",
  "Available: at least one dated batch has stock.",
  "None available: the dated batches are empty or fully held.",
  "Needs review: a batch is expired, undated, invalid or oversized. One flagged batch is enough, even when another batch has vials.",
  "Pricing and product visibility are checked separately before ordering.",
].join("\n\n");

function StockOverviewCard({ summary, loading, unavailable }) {
  const [activeCategory, setActiveCategory] = useState(null);
  const categoryProducts = {
    stocked: summary.availableProducts,
    empty: summary.emptyProducts,
    review: summary.reviewProducts,
  };
  const stockedEnd = summary.total > 0 ? (summary.stocked / summary.total) * 100 : 0;
  const emptyEnd = summary.total > 0 ? ((summary.stocked + summary.empty) / summary.total) * 100 : 0;
  const chartBackground = `conic-gradient(#19744f 0 ${stockedEnd}%, #d99024 ${stockedEnd}% ${emptyEnd}%, #c5483f ${emptyEnd}% 100%)`;
  const segments = [
    { key: "stocked", label: "Available", tone: "is-stocked", heading: "Available vials by vaccine" },
    { key: "empty", label: "None available", tone: "is-empty", heading: "Vaccines with no available vials" },
    { key: "review", label: "Needs review", tone: "is-review", heading: "Vaccines needing batch review" },
  ];
  return (
    <div className="v2-hub-card vaccine-overview">
      <div className="v2-card-head">
        <h2>Stock availability <InfoHint>{STOCK_OVERVIEW_HINT}</InfoHint></h2>
      </div>

      {loading ? (
        <p className="v2-stock-empty">Loading...</p>
      ) : unavailable ? (
        <p className="v2-stock-empty">Inventory could not be loaded.</p>
      ) : summary.total === 0 ? (
        <p className="v2-stock-empty">No inventory data yet. Add stock to see the overview.</p>
      ) : (
        <>
          <div className="vaccine-availability-chart">
            <div className="vaccine-availability-ring" role="img"
              aria-label={`${summary.stocked} vaccine products have available vials, ${summary.empty} have no available vials, and ${summary.review} need batch review`}
              style={{ background: chartBackground }}>
              <div className="vaccine-availability-center">
                <strong>{summary.total}</strong>
                <span>{summary.total === 1 ? "vaccine" : "vaccines"}</span>
              </div>
            </div>
            <div className="vaccine-availability-legend">
              {segments.map((segment) => {
                const expanded = activeCategory === segment.key;
                return (
                  <button key={segment.key} type="button" className={`vaccine-availability-legend-row is-action ${segment.tone} ${expanded ? "is-selected" : ""}`}
                    onClick={() => setActiveCategory((current) => current === segment.key ? null : segment.key)}
                    aria-expanded={expanded}>
                    <i className={segment.tone} aria-hidden="true" />
                    <span><b>{segment.label}</b></span>
                    <strong>{summary[segment.key]} <small>({Math.round((summary[segment.key] / summary.total) * 100)}%)</small></strong>
                    <ChevronDown size={15} className={expanded ? "is-open" : ""} aria-hidden="true" />
                  </button>
                );
              })}
            </div>
          </div>
          {activeCategory && (
            <div id="vaccine-available-details" className="vaccine-available-details">
              <div className="vaccine-available-details-head">
                <strong>{segments.find((segment) => segment.key === activeCategory)?.heading}</strong>
                <span>{categoryProducts[activeCategory].length} {categoryProducts[activeCategory].length === 1 ? "product" : "products"}</span>
              </div>
              {categoryProducts[activeCategory].length === 0 ? (
                <p className="vaccine-available-empty">No vaccines in this category.</p>
              ) : <div className="vaccine-available-list">
                {categoryProducts[activeCategory].map((product) => (
                  <div key={product.key} className="vaccine-available-row">
                    <div><strong>{product.name}</strong><small>{product.type}{product.reasons?.length ? ` · ${product.reasons.join(", ")}` : ""}</small></div>
                    <span>{activeCategory === "stocked" ? product.availableDoses.toLocaleString() : activeCategory === "review" && product.availableDoses > 0 ? product.availableDoses.toLocaleString() : "0"} <small>{activeCategory === "review" && product.availableDoses > 0 ? "valid vials" : "vials"}</small></span>
                  </div>
                ))}
              </div>}
            </div>
          )}
        </>
      )}
    </div>
  );
}

function BatchPurchaseCost({ inventoryId }) {
  const [label, setLabel] = useState("Loading…");

  useEffect(() => {
    let active = true;
    getBatchPurchaseCost(inventoryId).then((cost) => {
      if (!active) return;
      setLabel(cost === null ? "Not recorded" : cost === 0 ? "₱0.00" : formatCentavos(cost));
    }).catch((error) => {
      if (!active) return;
      logSafeError("Batch purchase cost", error);
      setLabel("Could not load purchase cost");
    });
    return () => { active = false; };
  }, [inventoryId]);

  return (
    <div>
      <span>Unit Purchase Cost</span>
      <strong aria-live="polite">{label}</strong>
    </div>
  );
}

function ExpiryWatchCard({ batches, expired, critical, warning, loading, unavailable, onFilter, onOpenBatch }) {
  const summary = [
    { key: "expired", label: "Expired", value: expired },
    { key: "critical", label: "Within 30 days", value: critical },
    { key: "warning", label: "31–90 days", value: warning },
  ];
  return (
    <div className="v2-hub-card inventory-watch-card">
      <div className="v2-card-head">
        <h2>Expiry watch <InfoHint>Batches with stock that still needs an expiry review</InfoHint></h2>
      </div>
      <div className="inventory-watch-body">
        {!loading && !unavailable && expired + critical + warning > 0 && (
          <div className="inventory-watch-bar" aria-hidden="true">
            {summary.filter((item) => item.value > 0).map((item) => (
              <span key={item.key} className={`is-${item.key}`} style={{ flexGrow: item.value }} />
            ))}
          </div>
        )}
        <div className="inventory-watch-summary" aria-label="Expiry status filters">
          {summary.map((item) => (
            <button key={item.key} type="button" className={`inventory-watch-filter is-${item.key}`}
              onClick={() => onFilter(item.key)} disabled={loading || unavailable}>
              <strong>{loading || unavailable ? "—" : item.value}</strong>
              <span>{item.label}</span>
            </button>
          ))}
        </div>
        <div className="inventory-watch-list">
          <strong className="inventory-watch-list-title">Priority batches</strong>
          <div className="inventory-watch-records">
            {loading ? <p>Loading…</p> : unavailable ? <p>Inventory could not be loaded.</p> : batches.length === 0 ? (
              <p>No batches need priority expiry review.</p>
            ) : batches.map((item) => (
              <button key={item.id} type="button" className={`inventory-watch-row is-${item.level}`} onClick={() => onOpenBatch(item)}>
                <span><b>{item.name}</b><small>Batch {item.batch} · {item.level === "expired" ? "Expired" : `${item.daysRemaining} days left`}</small></span>
                <strong>{item.expiry}</strong>
              </button>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}

export default Inventory;
