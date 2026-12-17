import InfoHint from "../../components/ui/InfoHint";
import "./AdminDashboard.css";
import { useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { AlertTriangle, ArrowRight, CalendarClock, CheckCircle2, Package, Truck } from "lucide-react";
import AdminLayout from "../../components/admin/AdminLayout";
import { DELIVERY_EXCEPTION_STATUSES, countOrderTotals, subscribeOpenDeliveries, subscribeRecentOrders } from "../../services/deliveryService";
import { subscribeActiveAlerts } from "../../services/alertService";
import { subscribeRiders } from "../../services/riderService";
import { subscribeInventory } from "../../services/inventoryService";
import { manilaToday } from "../../services/expiry";
import { countExpiringOrExpiredBatches } from "../../services/inventoryRemovalModel";
import { ORDER_STATUSES } from "../../services/orderWorkflow";
import StatusBadge from "../../components/ui/StatusBadge";
import CountUp from "../../components/ui/CountUp";
import RequestedArrivalNote from "../../components/schedule/RequestedArrivalNote";
import { liveErrorMessage, logSafeError } from "../../services/liveDataErrors";
import { presentAlert } from "../../services/alertPresentation";
import { isRunningLate } from "../../services/deliveryTiming";
import { countOverdueBeforeDispatch } from "../../services/dashboardAttention";

// Small shimmer placeholder used while the first snapshots load, so sections
// don't flash their empty state before real data arrives.
function Skel({ w = "100%", h = 12, radius = 6 }) {
  return (
    <span
      className="adx-skel"
      style={{ width: w, height: h, borderRadius: radius }}
      aria-hidden="true"
    />
  );
}

function formatRelativeTime(timestamp) {
  if (!timestamp) return "—";
  const ms = timestamp.toMillis ? timestamp.toMillis() : timestamp;
  const diff = Date.now() - ms;
  const mins = Math.floor(diff / 60000);
  if (mins < 1) return "Just now";
  if (mins < 60) return `${mins} min ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}

// The exact time behind "2d ago", shown on hover. Manila time, like every
// other date in the portal.
function formatExactTime(timestamp) {
  const ms = timestamp?.toMillis ? timestamp.toMillis() : timestamp;
  if (!Number.isFinite(ms)) return undefined;
  return new Date(ms).toLocaleString("en-PH", { dateStyle: "medium", timeStyle: "short", timeZone: "Asia/Manila" });
}

const ALERT_TYPE_MAP = {
  stock_expiry: "warning",
  route_deviation: "critical",
  delivery_delay: "warning",
  rider_location_stale: "warning",
};

function normalizeAlert(raw) {
  // Wording shared with Admin Alerts and the Dispatcher bell: names and the
  // human order code, never ids.
  const view = presentAlert(raw, { role: "admin", fallbackTitle: raw.type || "Alert" });
  return {
    id: raw.id,
    // An unrecognised type falls back to "unknown", which paints the neutral
    // dot. It used to fall back to "warning", which assigned a severity the
    // alert never declared — an alert of an unmapped type was shown to an admin
    // as amber on nothing more than the absence of a mapping. (The old
    // `status === "resolved" ? "success"` arm was unreachable: this list is
    // filtered to unresolved alerts before it gets here.)
    type: ["critical", "warning", "notice"].includes(raw.severity)
      ? raw.severity
      : ALERT_TYPE_MAP[raw.type] || "unknown",
    title: view.title,
    desc: view.message || raw.description || "—",
    time: formatRelativeTime(raw.createdAt),
    createdAtMs: raw.createdAt?.toMillis?.() ?? 0,
  };
}

const ALERT_PRIORITY = { critical: 0, warning: 1, notice: 2, unknown: 3 };

// Status rows shown in the delivery breakdown, in operational order.
//
// Derived from the canonical list rather than retyped. The hardcoded copy that
// stood here omitted `delivery_failed`, so a failed delivery was counted in the
// total — and in the percentage denominator — but had no row of its own and
// never appeared. The one status that most needs an admin's attention was the
// one the breakdown silently dropped. Taking the order from ORDER_STATUSES
// means a status added there cannot go missing here again.
const BREAKDOWN_ORDER = ORDER_STATUSES;

const ALERT_DOT = {
  critical: "var(--danger-text)",
  warning: "var(--warning-text)",
  notice: "var(--info-text)",
};

function AdminDashboard() {
  const navigate = useNavigate();

  const [deliveryCount, setDeliveryCount] = useState(0);
  const [exceptionCount, setExceptionCount] = useState(0);
  // Not yet dispatched and already past the requested day (dashboardAttention.js).
  const [overdueCount, setOverdueCount] = useState(0);
  const [criticalCount, setCriticalCount] = useState(0);
  const [riderCount, setRiderCount] = useState(0);
  const [statusBreakdown, setStatusBreakdown] = useState({});
  const [recentOrders, setRecentOrders] = useState([]);
  const [activeAlerts, setActiveAlerts] = useState([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  // Which sources failed. A failed source shows "—" / "unavailable", never a
  // zero or an "All clear" that nothing measured.
  const [failed, setFailed] = useState({});
  const anyFailed = Object.values(failed).some(Boolean);

  useEffect(() => {
    let loaded = { deliveries: false, alerts: false, riders: false, inventory: false };

    const checkAllLoaded = () => {
      if (loaded.deliveries && loaded.alerts && loaded.riders && loaded.inventory) {
        setLoading(false);
      }
    };

    // A listener that recovers (automatic reconnect, or the shell's "Try
    // again") clears its own failure; the banner shows only while some source
    // is still failing.
    const recover = (source) =>
      setFailed((prev) => (prev[source] ? { ...prev, [source]: false } : prev));

    const failSource = (source, what) => (error) => {
      logSafeError(`Dashboard subscription (${source})`, error);
      setLoadError(liveErrorMessage(error, what));
      setFailed((prev) => ({ ...prev, [source]: true }));
      loaded[source] = true;
      checkAllLoaded();
    };

    // Orders come from three narrow sources (2026-11-14), not every order ever
    // placed: the OPEN orders live (exceptions, overdue, the open part of the
    // breakdown), the six newest live (Recent orders), and totals COUNTED on
    // the server (all, delivered, cancelled), refreshed whenever an open order
    // changes, which is when a delivery or cancellation can move them.
    let openBreakdown = {};
    let totals = null;
    let cancelled = false;
    const publishBreakdown = () => {
      setStatusBreakdown({
        ...openBreakdown,
        ...(totals ? { delivered: totals.delivered, cancelled: totals.cancelled } : {}),
      });
    };
    let countTimer = null;
    const refreshTotals = () => {
      clearTimeout(countTimer);
      countTimer = setTimeout(() => {
        countOrderTotals()
          .then((next) => {
            if (cancelled) return;
            totals = next;
            setDeliveryCount(next.total);
            publishBreakdown();
            loaded.deliveries = true;
            recover("deliveries");
            checkAllLoaded();
          })
          .catch((error) => { if (!cancelled) failSource("deliveries", "orders")(error); });
      }, 600);
    };

    const unsubDeliveries = subscribeOpenDeliveries(
      (orders) => {
        setExceptionCount(orders.filter((o) => DELIVERY_EXCEPTION_STATUSES.includes(o.statusKey) || isRunningLate(o)).length);
        setOverdueCount(countOverdueBeforeDispatch(orders, manilaToday(Date.now())));
        openBreakdown = {};
        orders.forEach((o) => {
          openBreakdown[o.statusKey] = (openBreakdown[o.statusKey] || 0) + 1;
        });
        publishBreakdown();
        refreshTotals();
      },
      failSource("deliveries", "orders")
    );
    const unsubRecent = subscribeRecentOrders(
      6,
      (orders) => {
        setRecentOrders(
          orders.map((o) => ({
            id: o.id,
            orderNumber: o.orderNumber || o.id,
            clinicName: o.clinicName || "—",
            vaccineName: o.vaccineName || "—",
            statusKey: o.statusKey,
            requestedDeliveryDate: o.requestedDeliveryDate ?? null,
            originalRequestedDeliveryDate: o.originalRequestedDeliveryDate ?? null, scheduledDeliveryTime: o.scheduledDeliveryTime ?? null,
            requestedArrival: o.requestedArrival ?? null,
            time: formatRelativeTime(o.createdAt),
            placedAt: formatExactTime(o.createdAt),
          }))
        );
      },
      failSource("deliveries", "orders")
    );

    let unsubAlerts = () => {};
    try {
      unsubAlerts = subscribeActiveAlerts((raw) => {
        setActiveAlerts(
          raw
            .map(normalizeAlert)
            .sort((a, b) => ALERT_PRIORITY[a.type] - ALERT_PRIORITY[b.type] || b.createdAtMs - a.createdAtMs)
        );
        loaded.alerts = true;
        recover("alerts");
        checkAllLoaded();
      }, failSource("alerts", "alerts"));
    } catch (e) {
      failSource("alerts", "alerts")(e);
    }

    const unsubRiders = subscribeRiders(
      (riders) => {
        setRiderCount(riders.length);
        loaded.riders = true;
        recover("riders");
        checkAllLoaded();
      },
      failSource("riders", "riders")
    );

    let unsubInventory = () => {};
    try {
      unsubInventory = subscribeInventory((batches) => {
        // Derived from each batch's expiry date, not from the stored `status`
        // that Add Stock stamped once and nothing recomputes. Resolved here,
        // where the snapshot arrives, so no render reads the clock.
        setCriticalCount(countExpiringOrExpiredBatches(batches, manilaToday(Date.now())));
        loaded.inventory = true;
        recover("inventory");
        checkAllLoaded();
      }, failSource("inventory", "inventory"));
    } catch (e) {
      failSource("inventory", "inventory")(e);
    }

    return () => {
      cancelled = true;
      clearTimeout(countTimer);
      unsubDeliveries();
      unsubRecent();
      unsubAlerts();
      unsubRiders();
      unsubInventory();
    };
  }, []);

  // Every canonical status gets a row, zero included: a status with no orders
  // is information too (no failed deliveries, nothing delayed), and hiding it
  // made the panel look like those statuses did not exist.
  const breakdownRows = BREAKDOWN_ORDER;
  const breakdownTotal = BREAKDOWN_ORDER.reduce((sum, k) => sum + (statusBreakdown[k] ?? 0), 0);
  const activeCount = deliveryCount;

  // Cells that can need action come first; routine totals follow (2026-11-14).
  const ledgerCells = [
    { label: "Delivery exceptions", source: "deliveries", value: exceptionCount, note: exceptionCount > 0 ? "Delayed or failed" : "No delayed or failed orders", to: "/admin/deliveries", tone: exceptionCount > 0 ? " is-exception" : "" },
    // Counts batches that are expired or within 30 days of expiring, worked out
    // from each batch's expiry date. It used to count the stored `status`,
    // which Add Stock stamps once at creation and nothing recomputes — so a
    // batch that had since expired still counted as healthy stock. The label
    // says what is measured; quantity and reserved figures are separate
    // concerns and are not folded into it.
    { label: "Expired or within 30 days", source: "inventory", value: criticalCount, note: criticalCount > 0 ? "Within 30 days or past expiry" : "None within 30 days", to: "/admin/inventory", tone: criticalCount > 0 ? " is-attention" : "" },
    { label: "Total orders", source: "deliveries", value: deliveryCount, note: "All deliveries", to: "/admin/deliveries", tone: "" },
    { label: "Registered riders", source: "riders", value: riderCount, note: "On the platform", to: "/admin/riders", tone: "" },
  ].map((c) => (failed[c.source] ? { ...c, value: "—", note: "Unavailable", tone: "" } : c));

  const operationalChecks = [
    !failed.deliveries && exceptionCount > 0 && {
      id: "delivery-exceptions",
      title: `${exceptionCount} delayed or failed ${exceptionCount === 1 ? "delivery" : "deliveries"}`,
      desc: "Review orders that need a delivery follow-up.",
      to: "/admin/deliveries",
      icon: Truck,
      tone: "critical",
    },
    !failed.deliveries && overdueCount > 0 && {
      id: "overdue-dispatch",
      title: `${overdueCount} ${overdueCount === 1 ? "order is" : "orders are"} past the requested date`,
      desc: "Not dispatched yet. Dispatch, or agree a new date with the Med Rep.",
      to: "/admin/delivery-calendar",
      icon: CalendarClock,
      tone: "critical",
    },
    !failed.inventory && criticalCount > 0 && {
      id: "expiring-stock",
      title: `${criticalCount} ${criticalCount === 1 ? "batch" : "batches"} expiring or expired`,
      desc: "Review batch dates and stock disposition.",
      to: "/admin/inventory",
      icon: Package,
      tone: "warning",
    },
  ].filter(Boolean);
  const hasAttention = activeAlerts.length > 0 || operationalChecks.length > 0;
  return (
    <AdminLayout>
      {anyFailed && loadError && (
        <div className="adx-banner" role="alert">
          <AlertTriangle size={16} aria-hidden="true" />
          <div>
            <strong>Could not load some dashboard data</strong>
            <p>{loadError}</p>
          </div>
        </div>
      )}

      {/* Operational status strip — the same real KPI values presented as one
          connected ledger rather than four floating cards. */}
      <section className="adx-ledger" aria-label="Operational status summary">
        {ledgerCells.map((c) => (
          <div className={`adx-ledger-cell${c.tone}`} key={c.label}>
            <button
              type="button"
              className="adx-ledger-target"
              onClick={() => navigate(c.to)}
              aria-label={`${c.label}: ${loading ? "loading" : c.value}. Open ${c.label.toLowerCase()}.`}
            />
            <span className="adx-ledger-label">{c.label} <InfoHint label={`About ${c.label}`}>{c.note}</InfoHint></span>
            <span className="adx-ledger-value tnum">
              {loading ? <Skel w="56px" h={30} /> : <CountUp value={c.value} />}
            </span>
          </div>
        ))}
      </section>

      <section className="adx-grid">
        <div className="adx-card">
          <div className="adx-card-head">
            <div>
              <h2>Delivery status breakdown <InfoHint>Live counts across all orders.</InfoHint></h2>
            </div>
            <button
              type="button"
              className="adx-link"
              onClick={() => navigate("/admin/deliveries")}
            >
              Deliveries
              <ArrowRight size={14} aria-hidden="true" />
            </button>
          </div>

          {loading ? (
            <div className="adx-breakdown" aria-hidden="true">
              {[0, 1, 2, 3].map((i) => (
                <div key={i} className="adx-breakdown-row">
                  <Skel w="120px" h={22} radius={999} />
                  <Skel h={8} radius={999} />
                  <Skel w="24px" h={14} />
                </div>
              ))}
            </div>
          ) : failed.deliveries ? (
            <div className="adx-empty">
              <span className="adx-empty-icon">
                <AlertTriangle size={18} aria-hidden="true" />
              </span>
              <strong>Orders unavailable</strong>
              <p>See the notice above.</p>
            </div>
          ) : breakdownTotal === 0 ? (
            <div className="adx-empty">
              <span className="adx-empty-icon">
                <Package size={18} aria-hidden="true" />
              </span>
              <strong>No orders yet</strong>
              <p>Orders appear here as Med Reps place them.</p>
            </div>
          ) : (
            <div className="adx-breakdown">
              {breakdownRows.map((key) => {
                const count = statusBreakdown[key] ?? 0;
                const pct = activeCount > 0 ? Math.round((count / activeCount) * 100) : 0;
                return (
                  <div key={key} className={`adx-breakdown-row${count === 0 ? " is-zero" : ""}`}>
                    <StatusBadge statusKey={key} />
                    {/* purely decorative: the count is already announced as
                        text in the adjacent cell, so the bar is hidden from AT */}
                    <div className="adx-breakdown-bar" aria-hidden="true">
                      <i className={`tone-${key}`} style={{ width: `${pct}%` }} />
                    </div>
                    <span className="adx-breakdown-count tnum">{count}</span>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        <aside className="adx-card adx-attention-card">
          <div className="adx-card-head">
            <div>
              <h2>Needs attention <InfoHint>Active system alerts and operational checks.</InfoHint></h2>
            </div>
            <button
              type="button"
              className="adx-link"
              onClick={() => navigate("/admin/alerts")}
            >
              Alert center
              <ArrowRight size={14} aria-hidden="true" />
            </button>
          </div>

          {loading ? (
            <div className="adx-alert-list" aria-hidden="true">
              {[0, 1, 2].map((i) => (
                <div key={i} className="adx-alert-row" style={{ cursor: "default" }}>
                  <Skel w="8px" h={8} radius={999} />
                  <div style={{ flex: 1 }}>
                    <Skel w="60%" h={13} />
                    <div style={{ height: 6 }} />
                    <Skel w="85%" h={11} />
                  </div>
                </div>
              ))}
            </div>
          ) : !hasAttention && !failed.alerts && !failed.deliveries && !failed.inventory ? (
            <div className="adx-empty compact">
              <span className="adx-empty-icon success">
                <CheckCircle2 size={18} aria-hidden="true" />
              </span>
              <strong>All clear</strong>
              <p>No active alerts or operational checks right now.</p>
            </div>
          ) : (
            <div className="adx-alert-list">
              {failed.alerts && <p className="adx-attention-unavailable">System alerts are unavailable. See the notice above.</p>}
              {!failed.alerts && activeAlerts.length > 0 && <p className="adx-attention-label">System alerts</p>}
              {!failed.alerts && activeAlerts.slice(0, 3).map((alert) => (
                <button
                  key={alert.id}
                  type="button"
                  className="adx-alert-row"
                  onClick={() => navigate(`/admin/alerts?alert=${encodeURIComponent(alert.id)}`)}
                >
                  <span
                    className="adx-alert-dot"
                    style={{ background: ALERT_DOT[alert.type] || "var(--gray-400)" }}
                  />
                  <div>
                    <strong>{alert.title}</strong>
                    <small>{alert.desc}</small>
                  </div>
                  <span className="adx-alert-time">{alert.time}</span>
                </button>
              ))}
              {operationalChecks.length > 0 && <p className="adx-attention-label">Operational checks</p>}
              {operationalChecks.map((check) => {
                const Icon = check.icon;
                return (
                  <div key={check.id} className="adx-alert-row adx-check-row">
                    <button type="button" className="adx-check-target" aria-label={check.title} onClick={() => navigate(check.to)} />
                    <span className={`adx-check-icon is-${check.tone}`}><Icon size={17} aria-hidden="true" /></span>
                    <div><strong>{check.title}</strong> <InfoHint label={`About ${check.title}`}>{check.desc}</InfoHint></div>
                    <ArrowRight size={15} className="adx-check-arrow" aria-hidden="true" />
                  </div>
                );
              })}
              {(failed.deliveries || failed.inventory) && <p className="adx-attention-unavailable">Some operational checks are unavailable. See the notice above.</p>}
              {!failed.alerts && activeAlerts.length > 3 && (
                <button type="button" className="adx-alert-more" onClick={() => navigate("/admin/alerts")}>
                  View all {activeAlerts.length} active alerts <ArrowRight size={14} aria-hidden="true" />
                </button>
              )}
            </div>
          )}
        </aside>
      </section>

      <section className="adx-card">
        <div className="adx-card-head">
          <div>
            <h2>Recent orders <InfoHint>Latest orders across all clinics.</InfoHint></h2>
          </div>
          <button
            type="button"
            className="adx-link"
            onClick={() => navigate("/admin/deliveries")}
          >
            View all
            <ArrowRight size={14} aria-hidden="true" />
          </button>
        </div>

        {loading ? (
          <div className="adx-skel-rows" aria-hidden="true">
            {[0, 1, 2, 3].map((i) => (
              <div key={i} className="adx-skel-row">
                <Skel w="140px" h={14} />
                <Skel w="30%" h={14} />
                <Skel w="60px" h={14} />
              </div>
            ))}
          </div>
        ) : failed.deliveries ? (
          <div className="adx-empty">
            <span className="adx-empty-icon">
              <AlertTriangle size={18} aria-hidden="true" />
            </span>
            <strong>Orders unavailable</strong>
            <p>See the notice above.</p>
          </div>
        ) : recentOrders.length === 0 ? (
          <div className="adx-empty">
            <span className="adx-empty-icon">
              <Package size={18} aria-hidden="true" />
            </span>
            <strong>No orders yet</strong>
            <p>Orders appear here as Med Reps place them.</p>
          </div>
        ) : (
          <div className="adx-table-wrap">
            <table className="adx-table">
              {/* The last column was headed "Updated" and the caption said
                  "time since the last update", but the value has always been
                  `createdAt` — when the order was placed, not when it last
                  changed. The column is named for the value it carries. */}
              <caption className="adx-sr-only">
                Recent orders across all clinics, with delivery status and how
                long ago each order was placed.
              </caption>
              <thead>
                <tr>
                  <th scope="col">Order</th>
                  <th scope="col">Clinic</th>
                  <th scope="col">Vaccine</th>
                  <th scope="col">Status</th>
                  <th scope="col">Placed</th>
                </tr>
              </thead>
              <tbody>
                {recentOrders.map((o) => (
                  <tr key={o.id} onClick={() => navigate("/admin/deliveries")}>
                    <td>
                      <span className="adx-order-id">{o.orderNumber}</span>
                      <RequestedArrivalNote order={o} />
                    </td>
                    <td>{o.clinicName}</td>
                    <td>{o.vaccineName}</td>
                    <td>
                      <StatusBadge statusKey={o.statusKey} />
                    </td>
                    <td className="adx-td-meta" title={o.placedAt}>{o.time}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </AdminLayout>
  );
}

export default AdminDashboard;
