import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { ChevronDown, RefreshCw } from "lucide-react";
import AdminLayout from "../../components/admin/AdminLayout";
import PageNav, { PAGE_SIZE } from "../../components/ui/PageNav";
import StaleEditNotice from "../../components/ui/StaleEditNotice";
import { useLiveDraft } from "../../components/useLiveDraft";
import { subscribeAnalyticsConfigs, saveAnalyticsConfig } from "../../services/inventoryAnalyticsService";
import { loadSuggestedOrders } from "../../services/suggestedOrdersService";
import {
  ANALYTICS_DISCLAIMER,
  FORECAST_VIEWS,
  HORIZONS,
  NO_FORECAST_MESSAGE,
  PRIMARY_HORIZON,
  STALE_AFTER_DAYS,
  configFormFrom,
  environmentNotice,
  forecastAdvice,
  PLAIN_CONFIDENCE,
  periodLabel,
  plainDataNote,
  plainFigures,
  plainForecastStory,
  FORECAST_STATUS_HELP,
  MAX_BUSY_MONTHLY_VIALS,
  MONTH_NAMES,
  seasonSummary,
  forecastRow,
  forecastViewCounts,
  forecastsByVaccine,
  formatCheckedTime,
  formatGeneratedAt,
  formatQuantity,
  orderTotals,
  isStale,
  shortDay,
  sortRows,
} from "../../services/inventoryAnalytics";
import { analyticsConfigPayload } from "../../services/inventoryAnalytics";
import { friendlyErrorMessage, logSafeError } from "../../services/liveDataErrors";
import ForecastList from "./ForecastList";
import "./AiInventoryAnalytics.css";

/**
 * Admin › Suggested Orders.
 *
 * How many vials of each vaccine to order, worked out by the server each time
 * the page opens (or Refresh is pressed) from the saved sales history and the
 * stock, waiting orders and busy seasons at that moment. The page never
 * computes or fills in a figure: a missing one shows as "—" or as the reason.
 * The only thing an Admin can change here is a vaccine's busy season. Nothing
 * here orders anything or changes inventory.
 */

const CONFIG_FIELD_LABELS = {
  busyMonths: "Busy months",
  busyMonthlyVials: "Monthly vial total",
};

/** How many recent weeks the weekly-orders chart shows. */
const RECENT_WEEKS_SHOWN = 8;

function ForecastSection({ title, description, summary, children }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  return (
    <section className={`aia-disclosure${open ? " is-open" : ""}`}>
      <button type="button" className="aia-disclosure-toggle" aria-expanded={open} aria-controls={id} onClick={() => setOpen(!open)}>
        <span className="aia-disclosure-label"><strong>{title}</strong><small>{description}</small></span>
        {summary && <span className="aia-disclosure-summary">{summary}</span>}
        <ChevronDown size={18} aria-hidden="true" />
      </button>
      <div id={id} className="aia-disclosure-content" aria-hidden={!open} inert={!open}>
        <div className="aia-disclosure-clip"><div className="aia-disclosure-inner">{children}</div></div>
      </div>
    </section>
  );
}

function SeasonEditor({ vaccineId, config, onSaved }) {
  // Follows the live settings while untouched; once edited, a change saved by
  // another Admin is flagged and blocks saving until reviewed.
  const liveForm = useLiveDraft(configFormFrom(config));
  const form = liveForm.draft;
  const setForm = liveForm.setDraft;
  const staleLabels = liveForm.stale.map((f) => CONFIG_FIELD_LABELS[f] ?? f);
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const [error, setError] = useState("");
  const [fieldError, setFieldError] = useState(null);
  const months = form.busyMonths.split(",").filter(Boolean).map(Number);
  const quantityId = `aia-busy-vials-${vaccineId}`;
  const errorId = `aia-config-error-${vaccineId}`;

  const toggleMonth = (m) => {
    // From the latest draft, so two quick taps both count.
    setForm((f) => {
      const current = f.busyMonths.split(",").filter(Boolean).map(Number);
      const next = current.includes(m) ? current.filter((x) => x !== m) : [...current, m].sort((a, b) => a - b);
      return { ...f, busyMonths: next.join(",") };
    });
    setFieldError(null);
  };

  const submit = async (e) => {
    e.preventDefault();
    if (savingRef.current || staleLabels.length > 0) return;
    setError("");
    const checked = analyticsConfigPayload(vaccineId, form);
    if (!checked.ok) {
      setFieldError({ field: checked.field ?? null, text: checked.error });
      if (checked.field === "busyMonthlyVials") document.getElementById(quantityId)?.focus();
      return;
    }
    setFieldError(null);
    savingRef.current = true;
    setSaving(true);
    try {
      await saveAnalyticsConfig(vaccineId, form);
      liveForm.markSaved(form);
      onSaved();
    } catch (err) {
      logSafeError("Save busy season", err);
      setError(friendlyErrorMessage(err, "The busy season could not be saved. Nothing was changed — please try again."));
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };

  return (
    <form className="aia-config" onSubmit={submit} noValidate>
      <fieldset className="aia-months">
        <legend>Busy months</legend>
        {MONTH_NAMES.map((name, i) => (
          <button
            key={name}
            type="button"
            className={`aia-month${months.includes(i + 1) ? " is-on" : ""}`}
            aria-pressed={months.includes(i + 1)}
            onClick={() => toggleMonth(i + 1)}
          >
            {name}
          </button>
        ))}
      </fieldset>
      {months.length > 0 && (
        <label className="aia-busy-vials" htmlFor={quantityId}>
          Expected vials per selected month (total)
          <input
            id={quantityId}
            type="number"
            min="1"
            max={MAX_BUSY_MONTHLY_VIALS}
            step="1"
            inputMode="numeric"
            value={form.busyMonthlyVials}
            onChange={(e) => {
              setForm((f) => ({ ...f, busyMonthlyVials: e.target.value }));
              setFieldError(null);
            }}
            placeholder="e.g. 500"
            aria-invalid={fieldError?.field === "busyMonthlyVials" ? "true" : undefined}
            aria-describedby={fieldError ? errorId : undefined}
          />
          <small className="aia-muted">For example, 500 means 500 vials total in each selected calendar month. Partial months are prorated. Once enough history is available, the same weeks last year take priority.</small>
          {config?.busyIncreasePercent !== undefined && config?.busyMonthlyVials === undefined && <small className="aia-muted">An older percentage setting is saved. Enter a vial total to replace it; it has not been converted automatically.</small>}
        </label>
      )}
      {fieldError && <p id={errorId} className="aia-error" role="alert">{fieldError.text}</p>}
      {error && <p className="aia-error" role="alert">{error}</p>}
      <StaleEditNotice
        labels={staleLabels}
        what="this busy season"
        disabled={saving}
        onLoadLatest={liveForm.loadLatest}
        onKeepMine={liveForm.keepMine}
      />
      <div className="aia-config-actions">
        <button type="submit" className="aia-btn" disabled={saving || staleLabels.length > 0}>
          {saving ? "Saving…" : "Save busy season"}
        </button>
        <span className="aia-muted">The suggestion is worked out again when you save.</span>
      </div>
    </form>
  );
}

function ForecastDetail({ horizons, config, salesUpTo, onSeasonSaved, onClose }) {
  const [savedNote, setSavedNote] = useState("");
  const primary = horizons[PRIMARY_HORIZON] ?? horizons[HORIZONS.find((h) => horizons[h])];
  const row = forecastRow(primary);
  // The recent weeks are what the estimate leans on; months of empty weeks
  // before a vaccine was first ordered only push them off the screen.
  const history = (Array.isArray(primary.weeklyHistory) ? primary.weeklyHistory : []).slice(-RECENT_WEEKS_SHOWN);
  const peak = history.reduce((m, w) => Math.max(m, Number.isSafeInteger(w.quantity) ? w.quantity : 0), 0);
  const historyTotal = history.length > 0 && history.every((week) => Number.isSafeInteger(week.quantity) && week.quantity >= 0)
    ? history.reduce((total, week) => total + week.quantity, 0)
    : null;
  const advice = forecastAdvice(row);

  return (
    <section className="aia-card aia-detail" aria-labelledby="aia-detail-title">
      <header className="aia-detail-head">
        <div>
          <h2 id="aia-detail-title">{row.name}</h2>
          <p className="aia-muted">
            SKU <strong className={row.skuMissing ? "aia-missing" : ""}>{row.sku}</strong>
          </p>
        </div>
        <button type="button" className="aia-btn aia-btn--ghost" onClick={onClose}>
          Close
        </button>
      </header>

      <div className="aia-answer">
        <span className={`aia-risk aia-risk--${advice.tone}`}>{advice.status}</span>
        <strong>{advice.action}</strong>
        {advice.why && <p>{advice.why}</p>}
      </div>
      <dl className="aia-facts">
        <div><dt>Free stock now</dt><dd className="tnum">{row.free}</dd></div>
        <div><dt>Expected vials, next {primary.horizonDays} days</dt><dd className="tnum">{row.insufficient ? "—" : row.predicted}</dd></div>
        <div><dt>Vials to order</dt><dd className="tnum">{row.suggested}</dd></div>
        {row.hasBackorders && (
          <div><dt>Already ordered, waiting for stock</dt><dd className="tnum">{row.backordered}</dd></div>
        )}
      </dl>
      {row.hasCurrentShortage && (
        <p className="aia-note aia-note--high">
          Short now: orders already placed need {row.currentShortage} more vials than you have. This is not an
          estimate; these orders are waiting.
        </p>
      )}

      {row.insufficient && (
        <p className="aia-note aia-note--unknown">
          Only {primary.usableWeekCount ?? 0} week(s) of orders so far. VaxTrack needs at least 4 full weeks before it
          can estimate future orders. Until then it only suggests what waiting orders need.
        </p>
      )}
      {savedNote && <p className="aia-note aia-note--low" role="status">{savedNote}</p>}
      {/* Set once per vaccine (e.g. flu vaccine before Christmas), not read every visit. */}
      <details className="aia-workings aia-settings">
        <summary>
          Busy season
          <span className="aia-settings-summary">{seasonSummary(config) ?? "None set"}</span>
        </summary>
        <p className="aia-muted">
          Choose the busy months and enter the total vials expected in each one.
        </p>
        <SeasonEditor
          key={primary.vaccineId}
          vaccineId={primary.vaccineId}
          config={config}
          onSaved={() => {
            setSavedNote("Busy season saved.");
            onSeasonSaved();
          }}
        />
      </details>

      <p className="aia-muted">All stock and demand quantities below are in vials.</p>
      <div className="aia-detail-sections">
        <ForecastSection title="How this was worked out" description={`How stock and expected demand affect the next ${primary.horizonDays} days`} summary={row.suggestedQuantity === null ? "Not available" : `${row.suggested} ${row.suggestedQuantity === 1 ? "vial" : "vials"} to order`}>
        <div className="aia-story">
          {plainForecastStory(primary).map((line) => (
            <p key={line}>{line}</p>
          ))}
        </div>

        <dl className="aia-calc">
          {plainFigures(primary).map((f) => (
            <div key={f.label}>
              <dt>{f.label}</dt>
              <dd className="tnum">{f.value}</dd>
            </div>
          ))}
        </dl>
        </ForecastSection>

        <ForecastSection title="Past sales" description={`Weekly order history · last ${RECENT_WEEKS_SHOWN} weeks`} summary={historyTotal === null ? "History unavailable" : `${formatQuantity(historyTotal)} ${historyTotal === 1 ? "vial" : "vials"} recorded`}>
        {history.length === 0 ? (
          <p className="aia-muted">No orders in the weeks VaxTrack looked at.</p>
        ) : (
          <ol className="aia-history">
            {history.map((w, i) => (
              <li key={w.weekStart} style={{ "--aia-i": i }}>
                <span className="aia-history-week">Week of {shortDay(w.weekStart)}</span>
                <span className="aia-history-bar" aria-hidden="true">
                  <span style={{ width: peak > 0 ? `${(w.quantity / peak) * 100}%` : "0%" }} />
                </span>
                <span className="aia-history-qty tnum">{formatQuantity(w.quantity)}</span>
              </li>
            ))}
          </ol>
        )}
        </ForecastSection>

        <ForecastSection title="Compare periods" description="Expected vials, shortages and suggested quantities" summary="7 · 30 · 90 days">
        <div className="aia-table-wrap">
          <table className="aia-table">
            <thead>
              <tr>
                <th>Period</th>
                <th className="aia-num">Expected vials</th>
                <th className="aia-num">Short if orders come as expected</th>
                <th className="aia-num">Vials to order</th>
                <th>Status</th>
                <th>How sure</th>
              </tr>
            </thead>
            <tbody>
              {HORIZONS.map((h) => {
                const doc = horizons[h];
                if (!doc) {
                  return (
                    <tr key={h}>
                      <td>{periodLabel(h)}</td>
                      <td colSpan={5} className="aia-muted">Not worked out for this period.</td>
                    </tr>
                  );
                }
                const r = forecastRow(doc);
                const c = doc.calculation ?? {};
                return (
                  <tr key={h}>
                    <td>{periodLabel(h)}</td>
                    <td className="aia-num">{r.predicted}</td>
                    <td className="aia-num">{r.insufficient ? "—" : formatQuantity(c.forecastShortageQuantity)}</td>
                    <td className="aia-num">{r.suggested}</td>
                    <td>{forecastAdvice(r).status}</td>
                    <td>{PLAIN_CONFIDENCE[doc.confidenceLevel] ?? "—"}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        </ForecastSection>

        {(primary.dataQualityWarnings ?? []).length > 0 && (
          <ForecastSection title="Data notes" description="What to consider before using this estimate" summary={`${primary.dataQualityWarnings.length} ${primary.dataQualityWarnings.length === 1 ? "note" : "notes"}`}>
            <ul className="aia-warnings">
              {primary.dataQualityWarnings.map((w) => (
                <li key={w.code}>{plainDataNote(w)}</li>
              ))}
            </ul>
          </ForecastSection>
        )}
      </div>

        {!row.insufficient && (
          <p className="aia-muted aia-basis">
            Expected need is an average of past sales{salesUpTo ? ` up to ${shortDay(salesUpTo)}` : ""}, not artificial intelligence, so
            treat it as a guide. Supplier delivery time and box sizes are not included.
          </p>
        )}

    </section>
  );
}

function AiInventoryAnalytics() {
  const [result, setResult] = useState(null); // null until the first answer
  const [loading, setLoading] = useState(true);
  const [configs, setConfigs] = useState(new Map());
  const [error, setError] = useState("");
  const [configError, setConfigError] = useState("");
  const [selected, setSelected] = useState(null);
  const [page, setPage] = useState(1);
  const [view, setView] = useState(null); // null = to order, or all when nothing needs ordering
  const [search, setSearch] = useState("");
  // Only the latest request may update the page.
  const requestRef = useRef(0);

  // The details open below the table: bring them into view, wherever the row was.
  useEffect(() => {
    if (selected) document.getElementById("aia-detail-title")?.scrollIntoView({ block: "start" });
  }, [selected]);

  const fetchSuggestions = useCallback(() => {
    const request = ++requestRef.current;
    const current = () => request === requestRef.current;
    return loadSuggestedOrders()
      .then((value) => {
        if (!current()) return;
        setResult(value);
        setError("");
      })
      .catch((err) => {
        if (!current()) return;
        logSafeError("Suggested orders", err);
        setError(friendlyErrorMessage(err, "Suggested orders could not be worked out right now. Please try again."));
      })
      .finally(() => {
        if (current()) setLoading(false);
      });
  }, []);
  const refresh = () => {
    setLoading(true);
    return fetchSuggestions();
  };

  useEffect(() => {
    fetchSuggestions();
    return () => {
      requestRef.current += 1;
    };
  }, [fetchSuggestions]);

  useEffect(
    () =>
      subscribeAnalyticsConfigs(
        (value) => {
          setConfigs(value);
          setConfigError("");
        },
        () => setConfigError("The busy-season settings could not be loaded. The suggestions below are not affected.")
      ),
    []
  );

  const byVaccine = useMemo(
    () => forecastsByVaccine(result?.suggestions ?? []),
    [result]
  );
  const rows = useMemo(
    () => sortRows([...byVaccine.values()].filter((h) => h[PRIMARY_HORIZON]).map((h) => forecastRow(h[PRIMARY_HORIZON]))),
    [byVaccine]
  );
  const totals = orderTotals(rows);
  const history = result?.salesHistory ?? null;
  const counts = forecastViewCounts(rows);
  const needle = search.trim().toLowerCase();
  const activeView = view ?? (counts.attention > 0 ? "attention" : "all");
  // A search looks through every vaccine, whichever view is open.
  const shownRows = rows.filter((r) =>
    needle
      ? `${r.name} ${r.sku}`.toLowerCase().includes(needle)
      : activeView === "all" || forecastAdvice(r).view === activeView
  );
  const currentPage = Math.min(page, Math.max(1, Math.ceil(shownRows.length / PAGE_SIZE)));
  const pageRows = shownRows.slice((currentPage - 1) * PAGE_SIZE, currentPage * PAGE_SIZE);

  let body;
  if (!result) {
    body = loading ? (
      <p className="aia-state aia-muted" role="status">Working out what to order…</p>
    ) : (
      <div className="aia-state">
        <p className="aia-error" role="alert">{error}</p>
        <button type="button" className="aia-btn" onClick={refresh}>Try again</button>
      </div>
    );
  } else if (rows.length === 0) {
    body = (
      <div className="aia-state aia-empty">
        <strong>{NO_FORECAST_MESSAGE}</strong>
        <p className="aia-muted">Add a vaccine to the catalog and it will be listed here.</p>
      </div>
    );
  } else {
    const selectedHorizons = selected ? byVaccine.get(selected) : null;
    body = (
      <>
        {error && <p className="aia-note aia-note--high" role="alert">{error} The list below was worked out at {formatCheckedTime(result.checkedAtMs)}.</p>}
        {configError && <p className="aia-note aia-note--medium" role="status">{configError}</p>}
        {!history && (
          <p className="aia-note aia-note--medium" role="status">
            No sales history has been prepared yet, so only vials for waiting orders can be suggested.
          </p>
        )}
        {history && isStale(history.updatedAtMs, result.checkedAtMs) && (
          <p className="aia-note aia-note--medium" role="status">
            Stock and waiting orders are current, but the sales history was last updated {formatGeneratedAt(history.updatedAtMs)}, more
            than {STALE_AFTER_DAYS} days ago. Check recent sales before ordering.
          </p>
        )}

        <section className="aia-card" aria-labelledby="aia-table-title" aria-busy={loading}>
          <header className="aia-list-head">
            <div>
              <h2 id="aia-table-title">
                {totals.vaccines === 0
                  ? "Nothing to order right now"
                  : `${totals.vaccines} vaccine${totals.vaccines === 1 ? "" : "s"} to order · ${formatQuantity(totals.vials)} vial${totals.vials === 1 ? "" : "s"}`}
              </h2>
              <p className="aia-muted">
                Covers the next 30 days. Stock checked at {formatCheckedTime(result.checkedAtMs)}
                {history?.salesUpTo ? `, sales up to ${shortDay(history.salesUpTo)}` : ""}.
              </p>
            </div>
            <button type="button" className="aia-row-btn aia-refresh" onClick={refresh} disabled={loading}>
              <RefreshCw size={15} aria-hidden="true" /> {loading ? "Checking…" : "Refresh"}
            </button>
          </header>

          <details className="aia-workings aia-help">
            <summary>What do these mean?</summary>
            <dl className="aia-help-list">
              {FORECAST_STATUS_HELP.map((h) => (
                <div key={h.status}>
                  <dt>{h.status}</dt>
                  <dd>{h.meaning}</dd>
                </div>
              ))}
            </dl>
            <p className="aia-muted">
              Nothing is ordered automatically. Open a vaccine to see why, and to mark the months it is ordered more
              (for example, flu vaccine before Christmas).
            </p>
          </details>

          <div className="aia-toolbar">
            <div className="aia-filters" role="group" aria-label="Show">
              {FORECAST_VIEWS.map((v) => (
                <button
                  key={v.key}
                  type="button"
                  className={`aia-filter${!needle && activeView === v.key ? " is-active" : ""}`}
                  aria-pressed={!needle && activeView === v.key}
                  onClick={() => {
                    setView(v.key);
                    setSearch("");
                    setPage(1);
                  }}
                >
                  {v.label} <span className="tnum">{counts[v.key]}</span>
                </button>
              ))}
            </div>
            <input
              id="aia-search"
              className="aia-search"
              type="search"
              value={search}
              onChange={(e) => {
                setSearch(e.target.value);
                setPage(1);
              }}
              placeholder="Search vaccine or SKU"
              aria-label="Search vaccine or SKU"
            />
          </div>

          <ForecastList
            rows={pageRows}
            selectedId={selected}
            onSelect={setSelected}
            emptyText={needle ? "No vaccine matches that search." : "Nothing here right now."}
          />
          <PageNav page={currentPage} total={shownRows.length} onPageChange={setPage} label="Suggested order pages" />
        </section>

        {selectedHorizons && (
          <ForecastDetail
            key={selected}
            horizons={selectedHorizons}
            config={configs.get(selected) ?? null}
            salesUpTo={history?.salesUpTo ?? null}
            onSeasonSaved={refresh}
            onClose={() => setSelected(null)}
          />
        )}

        {(history?.notes ?? []).length > 0 && (
          <details className="aia-workings aia-card">
            <summary>About the sales history ({history.notes.length})</summary>
            <ul className="aia-warnings">
              {history.notes.map((w) => (
                <li key={w.code}>{plainDataNote(w)}</li>
              ))}
            </ul>
          </details>
        )}
      </>
    );
  }

  // The project this page reads from (build config). Staging data may include seed/test orders.
  const environment = environmentNotice(import.meta.env.VITE_FIREBASE_PROJECT_ID);

  return (
    <AdminLayout description="How many vials of each vaccine to order, based on past sales, waiting orders and the stock you have now.">
      {body}
      <p className="aia-disclaimer" role="note">
        <strong>{ANALYTICS_DISCLAIMER}</strong> Nothing is ordered or set aside from this page.
      </p>
      {environment && (
        <p className={`aia-environment${environment.warning ? " aia-environment--staging" : ""}`} role="note">
          Environment: <strong>{environment.label}</strong> ({environment.projectId})
          {environment.warning && <> — {environment.warning}</>}
        </p>
      )}
    </AdminLayout>
  );
}

export default AiInventoryAnalytics;
