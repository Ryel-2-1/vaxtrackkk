import MiniBar from "../../components/ui/MiniBar";
import InfoHint from "../../components/ui/InfoHint";
import TopbarSlot from "../../components/ui/TopbarSlot";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  Filter,
  Hourglass,
  Loader2,
  PackageCheck,
  Search,
  X,
} from "lucide-react";
import { subscribeInventory } from "../../services/inventoryService";
import { subscribeVaccines } from "../../services/vaccineCatalogService";
import { useInventoryVisibility } from "../../components/useInventoryVisibility";
import InventoryVisibilityToggle from "../../components/inventory/InventoryVisibilityToggle";
import { deriveExpiryCondition, manilaToday } from "../../services/expiry";
import { liveErrorMessage } from "../../services/liveDataErrors";
import { abbreviateBatchId } from "../../services/batchIdDisplay";
import CatalogFilterDialog from "../../components/inventory/CatalogFilterDialog";
import PageNav, { PAGE_SIZE } from "../../components/ui/PageNav";
import "../../components/ui/feedback.css";
import { computeAvailableQuantity } from "../../services/orderEligibility";

// The derived expiry levels, in the order a rep cares about them. These are
// labels from the shared helper, not values of the stored `status` field.
const statusTypes = ["All", "Expired", "Expiring soon", "Expiring later", "In date", "No expiry date"];
const rowsPerPage = PAGE_SIZE;

/* `getDaysUntilExpiry` was deleted: it measured from local midnight, while the
   server and every other surface use a date-only Manila cutoff. The days now
   come from the shared helper, alongside the level they belong to. */

function formatNumber(value) {
  return Number(value || 0).toLocaleString();
}

function formatExpiry(dateStr) {
  if (!dateStr) return "—";
  const date = new Date(dateStr + "T00:00:00");
  return date.toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
  });
}

function normalizeStock(raw, todayIso) {
  // Derived from the expiry date. The stored `status` is stamped once when the
  // batch is created and never recomputed, so it cannot describe the batch now.
  const { level, label, daysRemaining } = deriveExpiryCondition(raw, todayIso);
  return {
    id: raw.id,
    vaccineId: typeof raw.vaccineId === "string" ? raw.vaccineId : null,
    batchId: raw.batchId || raw.id,
    name: raw.vaccineName || "Unknown Vaccine",
    type: raw.vaccineType || "Other",
    manufacturer: raw.manufacturer || "—",
    expiryDate: formatExpiry(raw.expiryDate),
    expiryRaw: raw.expiryDate || "",
    daysRemaining,
    quantity: raw.quantity != null ? Number(raw.quantity) : 0,
    // Free to order today: reserved, held, expired and expiring-today vials are not.
    orderable: level === "expired" || daysRemaining === 0 ? 0 : computeAvailableQuantity(raw) ?? 0,
    status: label,
    statusLower: level,
  };
}

function SalesRepInventory() {
  const [stocks, setStocks] = useState([]);
  const [rawInventory, setRawInventory] = useState([]);
  const [vaccines, setVaccines] = useState([]);
  const [showInactive, setShowInactive] = useState(false);
  // The overview shows the top types; the rest open on request, so the card
  // keeps one height and never squeezes its rows into a tiny scrollbox.
  const [showAllTypes, setShowAllTypes] = useState(false);
  // Archived vaccine products: their batches are not offered to Med Reps.
  const [archivedIds, setArchivedIds] = useState(() => new Set());
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  const [searchTerm, setSearchTerm] = useState("");
  const [selectedTypes, setSelectedTypes] = useState([]);
  const [selectedStatus, setSelectedStatus] = useState("All");
  const [expiryWindow, setExpiryWindow] = useState("all");
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [page, setPage] = useState(1);

  useEffect(() => {
    const unsubscribe = subscribeInventory(
      (raw) => {
        setRawInventory(raw);
        // One Manila date per snapshot, resolved where the data arrives so no
        // render reads the clock.
        const today = manilaToday(Date.now());
        // A voided batch was a mistaken entry: never shown as stock here.
        setStocks(raw.filter((item) => item.voided !== true).map((item) => normalizeStock(item, today)));
        setLoading(false);
        setError("");
      },
      (err) => {
        setError(liveErrorMessage(err, "inventory"));
        setLoading(false);
      }
    );
    return () => unsubscribe();
  }, []);

  useEffect(
    () =>
      subscribeVaccines(
        (docs) => {
          setVaccines(docs);
          setArchivedIds(new Set(docs.filter((v) => v.archived === true).map((v) => v.id)));
        },
        // Without the catalog nothing is hidden; ordering still refuses archived products.
        () => { setVaccines([]); setArchivedIds(new Set()); }
      ),
    []
  );
  const inactiveIds = useInventoryVisibility(vaccines, rawInventory);
  const inventory = useMemo(
    () => stocks.filter((stock) => !archivedIds.has(stock.vaccineId) && (showInactive || !inactiveIds.has(stock.vaccineId))),
    [stocks, archivedIds, inactiveIds, showInactive]
  );

  const vaccineTypes = useMemo(() => {
    const types = new Set(inventory.map((s) => s.type));
    return Array.from(types).sort();
  }, [inventory]);

  const filteredStocks = useMemo(() => {
    const query = searchTerm.trim().toLowerCase();

    return inventory.filter((stock) => {
      const matchesSearch =
        stock.name.toLowerCase().includes(query) ||
        stock.manufacturer.toLowerCase().includes(query) ||
        stock.batchId.toLowerCase().includes(query) ||
        stock.type.toLowerCase().includes(query);

      const matchesType = selectedTypes.length === 0 || selectedTypes.includes(stock.type);
      const matchesStatus = selectedStatus === "All" || stock.status === selectedStatus;
      const days = stock.daysRemaining ?? Infinity;
      const matchesExpiry =
        expiryWindow === "all" || (days >= 0 && days <= Number(expiryWindow));

      return matchesSearch && matchesType && matchesStatus && matchesExpiry;
    });
  }, [inventory, searchTerm, selectedTypes, selectedStatus, expiryWindow]);

  const totalPages = Math.max(1, Math.ceil(filteredStocks.length / rowsPerPage));
  const currentPage = Math.min(page, totalPages);
  const startIndex = (currentPage - 1) * rowsPerPage;
  const visibleStocks = filteredStocks.slice(startIndex, startIndex + rowsPerPage);

  const metrics = useMemo(() => {
    const expiringSoon = inventory
      .filter((stock) => stock.statusLower === "critical")
      .reduce((total, stock) => total + stock.quantity, 0);

    // Vials in batches in date beyond 90 days. Deliberately NOT called "safe":
    // expiry is the only thing measured, and it says nothing about quantity,
    // reserved figures, pricing or storage temperature.
    const inDateStock = inventory
      .filter((stock) => stock.statusLower === "stable")
      .reduce((total, stock) => total + stock.quantity, 0);

    return { expiringSoon, inDateStock };
  }, [inventory]);

  const stockByType = useMemo(() => {
    if (inventory.length === 0) return [];
    const totals = {};

    for (const stock of inventory) {
      const key = stock.type || "Unknown";
      totals[key] = (totals[key] || 0) + stock.orderable;
    }

    const sorted = Object.entries(totals).sort(([, a], [, b]) => b - a);
    const maxQty = sorted.length > 0 ? sorted[0][1] : 1;

    return sorted.map(([label, qty]) => ({
      label,
      qty,
      barHeight: maxQty > 0 ? Math.max(Math.round((qty / maxQty) * 100), 4) : 0,
    }));
  }, [inventory]);

  const applyFilters = ({ types, status, expiry }) => {
    setSelectedTypes(types);
    setSelectedStatus(status);
    setExpiryWindow(expiry);
    setPage(1);
    setFiltersOpen(false);
  };

  const handleSearch = (event) => {
    setSearchTerm(event.target.value);
    setPage(1);
  };

  if (loading) {
    return (
      <>
        <div className="inventory-loading-state">
          <Loader2 size={32} className="spin" />
          <p>Loading inventory data...</p>
        </div>
      </>
    );
  }

  if (error) {
    return (
      <>
        <div className="inventory-loading-state">
          <AlertTriangle size={32} />
          <p>{error}</p>
        </div>
      </>
    );
  }

  if (stocks.length === 0) {
    return (
      <>
        <div className="inventory-loading-state">
          <PackageCheck size={32} />
          <strong>No inventory data</strong>
          <p>No vaccine batches found in the system. Contact your administrator.</p>
        </div>
      </>
    );
  }

  return (
    <>
      {/* Kept as the marker the route view's fixed-height layout keys on
          (:has(> .inventory-v2-title)); empty on desktop, where the hint
          is in the top bar. */}
      <section className="salesrep-page-title inventory-v2-title">
        <TopbarSlot info="Real-time stock availability and expiry tracking." />
      </section>

      <section className="inventory-v2-summary">
        <div className="salesrep-card inventory-stock-chart-card">
          <div className="inventory-card-head">
            <div>
              <h2>Available Stock by Vaccine Type <InfoHint>Vials available now, most stock first</InfoHint></h2>
            </div>
          </div>

          <div className={`stock-hbar-list${showAllTypes ? " is-expanded" : ""}`}>
            {stockByType.length > 0 ? (
              (showAllTypes ? stockByType : stockByType.slice(0, TOP_TYPES)).map((bar) => (
                <HBar key={bar.label} label={bar.label} qty={bar.qty} barWidth={bar.barHeight} />
              ))
            ) : (
              <p className="chart-empty">No stock data available</p>
            )}
          </div>
          {stockByType.length > TOP_TYPES && (
            <button
              type="button"
              className="stock-hbar-toggle"
              aria-expanded={showAllTypes}
              onClick={() => setShowAllTypes((v) => !v)}
            >
              {showAllTypes ? `Show top ${TOP_TYPES}` : `Show all ${stockByType.length} types`}
            </button>
          )}
        </div>

        <div className="inventory-side-metrics">
          <SmallMetric
            icon={<Hourglass size={24} />}
            label="Expiring ≤ 30 Days"
            value={formatMetric(metrics.expiringSoon)}
            sub="vials need priority"
            tone="gold"
          />

          <SmallMetric
            icon={<CheckCircle2 size={24} />}
            label="In Date > 90 Days"
            value={formatMetric(metrics.inDateStock)}
            sub="vials, by expiry date only"
            tone="green"
          />
        </div>
      </section>

      <section className="salesrep-card inventory-table-card inventory-v2-table-card">
        <InventoryVisibilityToggle checked={showInactive} count={[...inactiveIds].filter((id) => !archivedIds.has(id)).length}
          onChange={(value) => { setShowInactive(value); setPage(1); }} />
        <div className="inventory-v2-toolbar">
          <div className="inventory-search-box">
            <Search size={16} />
            <input
              value={searchTerm}
              onChange={handleSearch}
              placeholder="Search vaccine, manufacturer, type, or batch ID..."
            />
          </div>

          <button type="button" className="catalog-filter-trigger" onClick={() => setFiltersOpen(true)} aria-haspopup="dialog">
            <Filter size={16} /> Advanced filters
            {(selectedTypes.length > 0 || selectedStatus !== "All" || expiryWindow !== "all") && <span aria-label="Filters active">{selectedTypes.length + Number(selectedStatus !== "All") + Number(expiryWindow !== "all")}</span>}
          </button>
        </div>

        <div className="inventory-selected-bar">
          <div>
            <strong>{filteredStocks.length}</strong> matching batches
          </div>

          <InfoHint label="About expiry">
            Expired batches and batches expiring today cannot be ordered; batches within 30 days should be
            requested first.
          </InfoHint>
        </div>

        {/* Only the current page is rendered. On desktop, rows scroll in the
            remaining viewport space under a sticky header, with the pager
            outside the scroll area (salesrep-polish.css). */}
        <div className="inventory-v2-table-region">
          <table className="salesrep-inventory-table inventory-v2-table m-phone-cards">
            <thead>
              <tr>
                <th>Vaccine name</th>
                <th>Batch ID</th>
                <th>Expiry date</th>
                <th>On hand</th>
                <th>Status</th>
              </tr>
            </thead>

            <tbody>
              {visibleStocks.length > 0 ? (
                visibleStocks.map((stock) => <StockRow key={stock.id} stock={stock} />)
              ) : (
                <tr>
                  <td colSpan="5">
                    <div className="inventory-empty-state">
                      <PackageCheck size={28} />
                      <strong>No batches found</strong>
                      <p>Try changing the search term, vaccine type, status, or expiry filter.</p>
                    </div>
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>

        <div className="inventory-v2-page-nav">
          <PageNav page={currentPage} total={filteredStocks.length} onPageChange={setPage} label="Inventory pages" />
        </div>
      </section>
      {filtersOpen && <CatalogFilterDialog
        title="Inventory filters"
        types={vaccineTypes}
        selectedTypes={selectedTypes}
        status={selectedStatus}
        statusOptions={statusTypes.map((value) => ({ value, label: value === "All" ? "All statuses" : value }))}
        expiry={expiryWindow}
        expiryOptions={[{ value: "all", label: "All expiry dates" }, { value: "30", label: "Next 30 days" }, { value: "90", label: "Next 90 days" }, { value: "180", label: "Next 180 days" }]}
        onApply={applyFilters}
        onClose={() => setFiltersOpen(false)}
      />}
    </>
  );
}

function StockRow({ stock }) {
  // The name and its manufacturer · type line are clamped to keep the row at
  // its fixed height, so the name opens the full values in a small modal
  // dialog: a button, so keyboard and touch reach it, and nothing depends on
  // hover or a title tooltip. Escape, Close or a tap on the backdrop closes
  // it, the page underneath stays inert meanwhile (a tap outside never lands
  // on what is behind it), and focus returns to the name.
  const detailsRef = useRef(null);
  // A press that starts on the backdrop; a text selection dragged out of the
  // panel also ends with a click on the dialog, and must not close it.
  const pressedBackdrop = useRef(false);
  const abbreviatedBatchId = abbreviateBatchId(stock.batchId);
  return (
    <tr>
      <td>
        <div className="stock-name">
          <button
            type="button"
            className="stock-name-trigger"
            aria-haspopup="dialog"
            onClick={() => detailsRef.current?.showModal()}
          >
            {/* The 3-line clamp lives on this inner span, not the button: a
                button centres its content vertically, so when the text ran
                past 3 lines the overflow was split top and bottom and the
                vaccine NAME (first line) was the part cut off. */}
            <span className="stock-name-text">
              <strong>{stock.name}</strong>
              <small>{stock.manufacturer} · {stock.type}</small>
            </span>
          </button>
          <dialog
            ref={detailsRef}
            className="stock-name-popover"
            aria-label={`${stock.name} details`}
            onPointerDown={(event) => {
              pressedBackdrop.current = event.target === event.currentTarget;
            }}
            onClick={(event) => {
              // The panel fills the dialog, so only the backdrop targets it.
              if (pressedBackdrop.current && event.target === event.currentTarget) event.currentTarget.close();
              pressedBackdrop.current = false;
            }}
          >
            <div className="stock-name-popover-panel">
              <div className="stock-name-popover-head">
                <strong>{stock.name}</strong>
                <form method="dialog">
                  <button type="submit" className="stock-name-popover-close" aria-label="Close details">
                    <X size={16} aria-hidden="true" />
                  </button>
                </form>
              </div>
              <dl>
                <div><dt>Manufacturer</dt><dd>{stock.manufacturer}</dd></div>
                <div><dt>Vaccine type</dt><dd>{stock.type}</dd></div>
                <div><dt>Batch ID</dt><dd>{stock.batchId}</dd></div>
              </dl>
            </div>
          </dialog>
        </div>
      </td>
      <td data-label="Batch ID">
        {abbreviatedBatchId ? (
          <span className="batch-chip is-abbreviated">
            <span aria-hidden="true">{abbreviatedBatchId}</span>
            <span className="m-visually-hidden">{stock.batchId}</span>
          </span>
        ) : (
          <span className="batch-chip">{stock.batchId}</span>
        )}
      </td>
      <td data-label="Expiry date" className="inventory-expiry-cell">
        <strong>{stock.expiryDate}</strong>
        {stock.daysRemaining !== Infinity && (
          <ExpiryBar days={stock.daysRemaining} />
        )}
      </td>
      <td data-label="On hand" className="inventory-qty-cell">{formatNumber(stock.quantity)}</td>
      <td data-label="Status"><span className={`status-chip ${stock.statusLower}`}>{stock.status}</span></td>
    </tr>
  );
}

/** Days left on a one-year scale: red within 30 days, orange within 90. */
function ExpiryBar({ days }) {
  const expired = days < 0;
  return (
    <MiniBar
      value={Math.min(Math.max(days, 0), 365)}
      max={365}
      tone={days <= 30 ? "danger" : days <= 90 ? "warning" : "success"}
      label={expired ? "Expired" : `${days.toLocaleString()}d`}
      title={expired ? "Expired" : `${days.toLocaleString()} ${days === 1 ? "day" : "days"} remaining`}
    />
  );
}

function HBar({ label, qty, barWidth }) {
  return (
    <div className="hbar-row">
      <span className="hbar-label" title={label}>{label}</span>
      <div className="hbar-track">
        <div className="hbar-fill" style={{ width: `${barWidth}%` }} />
      </div>
      <span className="hbar-qty">{formatNumber(qty)} {Number(qty) === 1 ? "vial" : "vials"}</span>
    </div>
  );
}

function SmallMetric({ icon, label, value, sub, tone }) {
  return (
    <div className="small-metric-card">
      <div className={`metric-icon ${tone}`}>{icon}</div>
      <div>
        <span>{label} <InfoHint label={`About ${label}`}>{sub}</InfoHint></span>
        <h2>{value}</h2>
      </div>
    </div>
  );
}

/** Vaccine types shown before "Show all". */
const TOP_TYPES = 5;

/** 1.2K / 3.4M / 5.6B / 7.8T — a figure that always fits its card. */
function formatCompact(value) {
  const v = Number(value) || 0;
  for (const [unit, size] of [["T", 1e12], ["B", 1e9], ["M", 1e6]]) {
    if (v >= size) return `${(v / size).toFixed(1).replace(/\.0$/, "")}${unit}`;
  }
  if (v >= 1000) return `${Math.round(v / 1000)}K`;
  return v.toLocaleString();
}

/** A KPI figure: exact up to 99,999 (each vial matters), compact above. */
function formatMetric(value) {
  return Number(value) < 100000 ? formatNumber(value) : formatCompact(value);
}

export default SalesRepInventory;
