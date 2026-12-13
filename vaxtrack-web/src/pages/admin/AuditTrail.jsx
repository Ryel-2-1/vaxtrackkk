import { Fragment, useEffect, useMemo, useState } from "react";
import { AlertTriangle, ChevronDown, ChevronRight, Download, Loader2, RotateCcw, ScrollText, Search } from "lucide-react";
import InfoHint from "../../components/ui/InfoHint";
import KpiCard from "../../components/ui/KpiCard";
import { ToastRegion } from "../../components/ui/Feedback";
import { useToast } from "../../components/ui/useToast";
import { kpiValue, liveErrorMessage, logSafeError } from "../../services/liveDataErrors";
import { subscribeUsers } from "../../services/userService";
import { AUDIT_ENTRY_LIMIT, fetchOrderNumbers, subscribeAuditLog } from "../../services/auditTrailService";
import {
  CATEGORIES,
  CSV_HEADERS,
  OUTCOME_LABEL,
  actorOptions,
  auditRow,
  csvRows,
  defaultRange,
  filterAuditRows,
  orderIdsOf,
  rangeBounds,
  summarize,
} from "../../services/auditTrailView";
import { downloadCsv, toCsv } from "../../utils/csv";
import "./AuditTrail.css";

const PAGE_SIZE = 25;

function AuditTrail() {
  const { toast, showToast, dismissToast } = useToast();

  const [range, setRange] = useState(() => defaultRange());
  const bounds = useMemo(() => rangeBounds(range), [range]);

  // A failed listener is closed for good; Retry opens a new one.
  const [retryKey, setRetryKey] = useState(0);
  // The latest result, tagged with the query it answers, so a new range shows
  // "Loading" until its own first snapshot arrives (no stale rows meanwhile).
  const queryKey = bounds.error ? null : `${bounds.fromMs}:${bounds.toMs}:${retryKey}`;
  const [result, setResult] = useState({ key: null, entries: [], error: "" });
  const current = result.key === queryKey;
  const entries = useMemo(() => (current ? result.entries : []), [current, result.entries]);
  const error = current ? result.error : "";
  const loading = Boolean(queryKey) && !current;

  const [users, setUsers] = useState([]);
  const [orderNumbers, setOrderNumbers] = useState(() => new Map());

  const [category, setCategory] = useState("all");
  const [outcome, setOutcome] = useState("all");
  const [actorUid, setActorUid] = useState("all");
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(1);
  const [expanded, setExpanded] = useState(null);

  useEffect(() => subscribeUsers(setUsers, () => setUsers([])), []);

  useEffect(() => {
    if (!queryKey) return undefined;
    return subscribeAuditLog(
      bounds,
      (next) => setResult({ key: queryKey, entries: next, error: "" }),
      (err) => setResult({ key: queryKey, entries: [], error: liveErrorMessage(err, "the audit trail") })
    );
  }, [bounds, queryKey]);

  // Order numbers for the orders the entries name, fetched once per id.
  useEffect(() => {
    const missing = [...new Set(entries.flatMap(orderIdsOf))].filter((id) => !orderNumbers.has(id));
    if (missing.length === 0) return undefined;
    let cancelled = false;
    fetchOrderNumbers(missing)
      .then((found) => {
        if (cancelled) return;
        setOrderNumbers((prev) => {
          const next = new Map(prev);
          // Remember ids with no number too, so they are not fetched again.
          for (const id of missing) next.set(id, found.get(id) || null);
          return next;
        });
      })
      .catch((err) => logSafeError("Audit trail order numbers", err));
    return () => {
      cancelled = true;
    };
  }, [entries, orderNumbers]);

  const usersById = useMemo(() => new Map(users.map((u) => [u.id, u])), [users]);
  const rows = useMemo(
    () => entries.map((entry) => auditRow(entry, { usersById, orderNumbers })),
    [entries, usersById, orderNumbers]
  );
  const people = useMemo(() => actorOptions(rows), [rows]);
  const filtered = useMemo(
    () => filterAuditRows(rows, { category, outcome, actorUid, search }),
    [rows, category, outcome, actorUid, search]
  );
  const counts = useMemo(() => summarize(filtered), [filtered]);

  const totalPages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  const currentPage = Math.min(page, totalPages);
  const pageRows = filtered.slice((currentPage - 1) * PAGE_SIZE, currentPage * PAGE_SIZE);
  const reachedLimit = entries.length >= AUDIT_ENTRY_LIMIT;

  const resetPage = () => {
    setPage(1);
    setExpanded(null);
  };

  const handleExport = () => {
    if (filtered.length === 0) return;
    downloadCsv(`audit-trail-${range.from}-to-${range.to}.csv`, toCsv(CSV_HEADERS, csvRows(filtered)));
    showToast(`Exported ${filtered.length} entr${filtered.length === 1 ? "y" : "ies"} to CSV.`, "success");
  };

  const showReference = (correlationId) => {
    setSearch(correlationId);
    setCategory("all");
    setOutcome("all");
    setActorUid("all");
    resetPage();
  };

  const kpiState = { loading, error: error || bounds.error };

  return (
    <main className="aud-page">
      <ToastRegion toast={toast} onDismiss={dismissToast} />

      <header className="aud-header">
        <InfoHint label="About the audit trail">
          Every action that changes something in VaxTrack, who did it and whether the server allowed it: orders,
          dispatch, deliveries, stock, invoices, staff accounts and settings. Refused attempts are listed too. Entries
          are written by the server and cannot be edited or deleted. Recorded since 7 December 2026.
        </InfoHint>
      </header>

      <section className="aud-kpis" aria-label="Summary for the filtered entries">
        <KpiCard label="Entries" value={kpiValue(counts.total, kpiState)} tone="neutral" />
        <KpiCard label="Succeeded" value={kpiValue(counts.succeeded, kpiState)} tone="success" />
        <KpiCard label="Refused" value={kpiValue(counts.refused, kpiState)} tone="warning" />
        <KpiCard label="Failed" value={kpiValue(counts.failed, kpiState)} tone="danger" attention={counts.failed > 0} />
      </section>

      <section className="aud-card">
        <div className="aud-toolbar">
          <h2>Activity</h2>
          <div className="aud-toolbar-actions">
            <div className="aud-search">
              <Search size={15} aria-hidden="true" />
              <input
                aria-label="Search the audit trail"
                placeholder="Search person, action, order or reference…"
                value={search}
                onChange={(e) => {
                  setSearch(e.target.value);
                  resetPage();
                }}
              />
            </div>
            <button type="button" className="aud-btn aud-btn-outline" onClick={handleExport} disabled={filtered.length === 0}>
              <Download size={14} aria-hidden="true" /> Export CSV
            </button>
          </div>
        </div>

        <div className="aud-filters">
          <label>
            From
            <input
              type="date"
              value={range.from}
              max={range.to}
              onChange={(e) => {
                setRange((r) => ({ ...r, from: e.target.value }));
                resetPage();
              }}
            />
          </label>
          <label>
            To
            <input
              type="date"
              value={range.to}
              min={range.from}
              onChange={(e) => {
                setRange((r) => ({ ...r, to: e.target.value }));
                resetPage();
              }}
            />
          </label>
          <label>
            Type
            <select
              value={category}
              onChange={(e) => {
                setCategory(e.target.value);
                resetPage();
              }}
            >
              <option value="all">All types</option>
              {CATEGORIES.map((c) => (
                <option key={c.key} value={c.key}>
                  {c.label}
                </option>
              ))}
            </select>
          </label>
          <label>
            Person
            <select
              value={actorUid}
              onChange={(e) => {
                setActorUid(e.target.value);
                resetPage();
              }}
            >
              <option value="all">Everyone</option>
              {people.map((p) => (
                <option key={p.value} value={p.value}>
                  {p.label}
                </option>
              ))}
            </select>
          </label>
          <label>
            Outcome
            <select
              value={outcome}
              onChange={(e) => {
                setOutcome(e.target.value);
                resetPage();
              }}
            >
              <option value="all">All outcomes</option>
              {Object.entries(OUTCOME_LABEL).map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </select>
          </label>
        </div>

        {bounds.error && (
          <p className="aud-range-error" role="alert">
            {bounds.error}
          </p>
        )}
        {!bounds.error && reachedLimit && !loading && !error && (
          <p className="aud-limit-note">
            Showing the newest {AUDIT_ENTRY_LIMIT.toLocaleString()} entries in this range. Choose a shorter range to see
            older ones.
          </p>
        )}

        <div className="aud-table-wrap">
          <table className="aud-table">
            <thead>
              <tr>
                <th scope="col" className="aud-col-toggle">
                  <span className="aud-sr">Details</span>
                </th>
                <th scope="col">Time</th>
                <th scope="col">Person</th>
                <th scope="col">Action</th>
                <th scope="col">Record</th>
                <th scope="col">Outcome</th>
                <th scope="col">Reference</th>
              </tr>
            </thead>
            <tbody>
              {!bounds.error &&
                !error &&
                pageRows.map((row) => {
                  const open = expanded === row.id;
                  return (
                    <Fragment key={row.id}>
                      <tr className={open ? "is-open" : undefined}>
                        <td className="aud-col-toggle">
                          <button
                            type="button"
                            className="aud-toggle"
                            aria-expanded={open}
                            aria-label={`${open ? "Hide" : "Show"} details for ${row.action}, ${row.time}`}
                            onClick={() => setExpanded(open ? null : row.id)}
                          >
                            {open ? <ChevronDown size={16} aria-hidden="true" /> : <ChevronRight size={16} aria-hidden="true" />}
                          </button>
                        </td>
                        <td className="aud-nowrap aud-time">{row.time}</td>
                        <td>{row.actor}</td>
                        <td>
                          {row.action}
                          {row.recordedBy === "system" && <span className="aud-auto">Automatic</span>}
                        </td>
                        <td className="aud-record">{row.target}</td>
                        <td>
                          <span className={`aud-outcome ${row.outcome}`}>{OUTCOME_LABEL[row.outcome]}</span>
                          {row.errorCode && <code className="aud-code">{row.errorCode}</code>}
                        </td>
                        <td>
                          {row.correlationId ? (
                            <button
                              type="button"
                              className="aud-ref"
                              title="Show every entry with this reference"
                              onClick={() => showReference(row.correlationId)}
                            >
                              {row.reference}
                            </button>
                          ) : (
                            "—"
                          )}
                        </td>
                      </tr>
                      {open && (
                        <tr className="aud-details-row">
                          <td />
                          <td colSpan={6}>
                            <ul className="aud-details">
                              {row.details.map((line) => (
                                <li key={line}>{line}</li>
                              ))}
                            </ul>
                          </td>
                        </tr>
                      )}
                    </Fragment>
                  );
                })}
            </tbody>
          </table>

          {loading && !bounds.error && (
            <div className="aud-state">
              <Loader2 size={28} className="aud-spin" aria-hidden="true" />
              <p>Loading the audit trail…</p>
            </div>
          )}

          {!loading && error && (
            <div className="aud-state" role="alert">
              <AlertTriangle size={28} aria-hidden="true" />
              <p>{error}</p>
              <button
                type="button"
                className="aud-btn aud-btn-outline"
                onClick={() => setRetryKey((k) => k + 1)}
              >
                <RotateCcw size={14} aria-hidden="true" /> Try again
              </button>
            </div>
          )}

          {!loading && !error && !bounds.error && filtered.length === 0 && (
            <div className="aud-state">
              <ScrollText size={28} aria-hidden="true" />
              <p>
                {rows.length === 0
                  ? "Nothing was recorded in this date range."
                  : "No entries match your search or filters."}
              </p>
            </div>
          )}
        </div>

        {!loading && !error && !bounds.error && filtered.length > 0 && (
          <div className="aud-pagination">
            <p>
              Showing {(currentPage - 1) * PAGE_SIZE + 1}–{Math.min(currentPage * PAGE_SIZE, filtered.length)} of{" "}
              {filtered.length.toLocaleString()} entries
            </p>
            <div>
              <button
                type="button"
                aria-label="Previous page"
                disabled={currentPage <= 1}
                onClick={() => {
                  setPage(currentPage - 1);
                  setExpanded(null);
                }}
              >
                ‹
              </button>
              <span>
                {currentPage} / {totalPages}
              </span>
              <button
                type="button"
                aria-label="Next page"
                disabled={currentPage >= totalPages}
                onClick={() => {
                  setPage(currentPage + 1);
                  setExpanded(null);
                }}
              >
                ›
              </button>
            </div>
          </div>
        )}
      </section>
    </main>
  );
}

export default AuditTrail;
