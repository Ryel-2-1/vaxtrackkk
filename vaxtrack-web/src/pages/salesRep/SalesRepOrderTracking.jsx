import MiniBar from "../../components/ui/MiniBar";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  CalendarDays,
  ClipboardCheck,
  Loader2,
  MapPin,
  Search,
  Truck,
} from "lucide-react";
import { subscribeSalesRepOrders } from "../../services/orderService";
import {
  normalizeStatusKey,
  getOrderStatusValue,
} from "../../services/deliveryService";
import { auth } from "../../firebase";
import { originalRequestNote, scheduleLabel } from "../../services/deliverySchedule";
import { isTimedArrival, requestedArrivalLabel, requestedArrivalOf } from "../../services/requestedArrival";
import { isRunningLate, lateNotice, PAST_REQUESTED_LABEL } from "../../services/deliveryTiming";
import RequestedArrivalNote from "../../components/schedule/RequestedArrivalNote";
import {
  reviewOrderDestinationChange,
  subscribeDestinationCorrections,
} from "../../services/destinationCorrectionService";
import StatusBadge from "../../components/ui/StatusBadge";
import TimingIndicator from "../../components/ui/TimingIndicator";
import ConfirmDialog from "../../components/ui/ConfirmDialog";
import { ToastRegion } from "../../components/ui/Feedback";
import { useToast } from "../../components/ui/useToast";
import { liveErrorMessage, logSafeError } from "../../services/liveDataErrors";
import LiveDeliveryMap from "../../components/LiveDeliveryMap";
import AllocationSummary from "../../components/ui/AllocationSummary";
import { describeAllocation } from "../../services/backorder";
import { inTrackingTab, selectionForTab } from "../../services/orderTrackingSelection";
import OrderCancellationAction from "../../components/orders/OrderCancellationAction";
import MedRepRescheduleAction from "../../components/orders/MedRepRescheduleAction";
import DialogLayer from "../../components/ui/DialogLayer";
import PageNav, { PAGE_SIZE } from "../../components/ui/PageNav";

function mapTrackingLabel(statusKey) {
  switch (statusKey) {
    case "processing":
    case "requested":
    case "approved":
    case "pending":
    case "pending_dispatch":
      return "Pending Dispatch";
    case "assigned":
      return "Assigned";
    case "loading":
    case "ready_for_dispatch":
      return "Loading";
    case "in_transit":
    case "out_for_delivery":
      return "In Transit";
    case "delayed":
      return "Delayed";
    // Without this a failed order fell through to "Processing" and read to the
    // sales rep as though it were still quietly on its way.
    case "delivery_failed":
      return "Delivery Failed";
    case "delivered":
    case "completed":
      return "Delivered";
    case "cancelled":
    case "canceled":
      return "Cancelled";
    // Was "Processing", which read to the rep as an order quietly under way.
    // This branch is reached only by a status the system does not define, and
    // it is passed straight to StatusBadge as a label override — so a
    // real-sounding word here would have survived the badge's own Unknown
    // fallback and contradicted its neutral tone. No filter option maps to this
    // value, so nothing selectable changes.
    default:
      return "Unknown";
  }
}

const clampPct = (n) => Math.max(0, Math.min(100, Math.round(Number(n) || 0)));

// Progress is derived from the normalized lifecycle status — the single source
// of truth — never a timer, animation, or fabricated value. Orders carry no
// trustworthy numeric progress field, so each stage maps to one explicit
// percentage; bar width and label read from the same returned value.
//
// Every KNOWN status is listed explicitly; `default` is a safety net for truly
// unknown values only, and does not silently cover any known status. The
// shared `normalizeStatusKey` (deliveryService) only trims/lowercases and turns
// dashes+spaces into underscores, so we alias the raw wording variants here
// (e.g. `out_for_delivery` ≡ `in_transit`, `ready_for_dispatch` ≡ `loading`,
// `processing`/`requested`/`approved` ≡ `pending`).
// Returns { progress, indeterminate }.
function deriveProgress(raw, statusKey) {
  switch (statusKey) {
    case "processing":
    case "requested":
    case "approved":
    case "pending":
    case "pending_dispatch":
      return { progress: 15, indeterminate: false };
    case "assigned":
      return { progress: 30, indeterminate: false };
    case "loading":
    case "ready_for_dispatch":
      return { progress: 50, indeterminate: false };
    case "in_transit":
    case "out_for_delivery":
      return { progress: 75, indeterminate: false };
    case "delivered":
    case "completed":
      return { progress: 100, indeterminate: false };
    // Stopped, not early: a percentage would read like an order on its way.
    case "delivery_failed":
      return { progress: 0, indeterminate: false, text: "Failed" };
    case "cancelled":
    case "canceled":
      return { progress: 0, indeterminate: false, text: "Cancelled" };
    case "delayed": {
      // A delayed order keeps its LAST legitimate stage — recovered from the
      // audit fields the dispatch/cargo/rider flow writes — rather than an
      // invented percentage. If no stage signal exists it is indeterminate
      // (paused), never a made-up number.
      if (raw.startedAt || raw.dispatchedAt || raw.loadingFinalizedAt)
        return { progress: 75, indeterminate: false };
      if (raw.loadedAt || raw.isLoaded)
        return { progress: 50, indeterminate: false };
      if (raw.assignedRiderId || raw.assignedAt)
        return { progress: 30, indeterminate: false };
      return { progress: 0, indeterminate: true };
    }
    default:
      // Truly unknown status only. Show the earliest stage without pretending
      // any known lifecycle progress has occurred.
      return { progress: 15, indeterminate: false };
  }
}

function formatDate(ts) {
  if (!ts) return "—";
  const date = ts.toDate ? ts.toDate() : new Date(ts);
  if (isNaN(date.getTime())) return "—";
  return date.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
}

function normalizeOrder(raw) {
  const rawStatus = getOrderStatusValue(raw);
  const statusKey = normalizeStatusKey(rawStatus);
  const label = mapTrackingLabel(statusKey);
  const { progress: rawProgress, indeterminate: progressIndeterminate, text: progressWord } =
    deriveProgress(raw, statusKey);
  const progress = clampPct(rawProgress);

  const items = Array.isArray(raw.items)
    ? raw.items.map((item) => ({
        name: item.name || "Unknown",
        // Shown as "Batch:", so the batch comes first; the SKU is only a
        // fallback for old orders saved without one (2026-11-30).
        batch: item.batchId || item.sku || "—",
        qty: `${Number(item.quantity || 0).toLocaleString()} ${
          Number(item.quantity || 0) === 1 ? "vial" : "vials"
        }`,
      }))
    : [];

  return {
    id: raw.id,
    cancellationOrder: raw,
    orderNumber: raw.orderNumber || raw.id,
    destination: raw.clinicName || "Unknown Clinic",
    city: raw.clinicAddress || "—",
    changeRequest: raw.destinationChangeRequest ?? null,
    date: formatDate(raw.createdAt),
    status: label,
    statusKey,
    progress,
    progressIndeterminate,
    progressText: progressWord ?? (progressIndeterminate ? "Delayed" : `${progress}%`),
    driver: raw.assignedRiderId || "Pending",
    driverName: raw.assignedRiderName || "Awaiting rider assignment",
    vaccineName: raw.vaccineName || "—",
    quantity: Number(raw.quantity || 0),
    priority: raw.priority || "Standard",
    instructions: raw.deliveryInstructions || "",
    requestedDeliveryDate: raw.requestedDeliveryDate || null,
    // When the delivery was requested to ARRIVE at the destination on that
    // date (absent on older orders: any time that day).
    requestedArrival: requestedArrivalOf(raw),
    // Server-evaluated delivery timing, secondary to the lifecycle status.
    timingStatus: raw.timingStatus ?? null,
    expectedArrivalAt: raw.expectedArrivalAt ?? null,
    automaticDelayedAt: raw.automaticDelayedAt ?? null,
    requestedArrivalMissedAt: raw.requestedArrivalMissedAt ?? null,
    requestedArrivalDeadlineAt: raw.requestedArrivalDeadlineAt ?? null,
    // Current schedule (an Admin may have moved it) and the original request.
    scheduledDeliveryTime: raw.scheduledDeliveryTime || null,
    originalRequestedDeliveryDate: raw.originalRequestedDeliveryDate || null,
    // The rider whose live location the map may read — rules allow it only
    // while that rider carries an active order this Med Rep owns — then the
    // saved-route fields for the read-only tracking map.
    assignedRiderId: raw.assignedRiderId || "",
    clinicLat: raw.clinicLat,
    clinicLng: raw.clinicLng,
    clinicGeofenceRadiusM: raw.clinicGeofenceRadiusM,
    // The order's own arrival point and radius, what the server checks. Without
    // these the map fell back to the 300 m default and disagreed with Dispatch.
    destinationLat: raw.destinationLat,
    destinationLng: raw.destinationLng,
    destinationGeofenceRadiusM: raw.destinationGeofenceRadiusM,
    routePolyline: raw.routePolyline || "",
    routeProvider: raw.routeProvider ?? null,
    routeProfile: raw.routeProfile ?? null,
    tripRouteProvider: raw.tripRouteProvider ?? null,
    tripRouteProfile: raw.tripRouteProfile ?? null,
    routeDistanceMeters: raw.routeDistanceMeters,
    routeDurationSeconds: raw.routeDurationSeconds,
    routeEtaText: raw.routeEtaText || "",
    routeGeneratedAt: raw.routeGeneratedAt || null,
    // Multi-stop trip fields — the map shows the whole-trip route + this order's
    // stop. A Sales Rep sees only their own order, so no sibling stops here.
    tripId: raw.tripId || "",
    tripPolyline: raw.tripPolyline || "",
    tripStopCount: raw.tripStopCount,
    tripDistanceMeters: raw.tripDistanceMeters,
    tripDurationSeconds: raw.tripDurationSeconds,
    stopSequence: raw.stopSequence,
    stopEtaText: raw.stopEtaText || "",
    items,
    // Requested / reserved / backordered as the server wrote them. Only an
    // order still waiting to be dispatched has anything to explain.
    allocation: statusKey === "pending_dispatch" ? describeAllocation(raw) : null,
  };
}

function SalesRepOrderTracking() {
  const [orders, setOrders] = useState([]);
  // The signed-out case is decided during the first render rather than in a
  // mount effect that immediately called setState (which
  // `react-hooks/set-state-in-effect` reports, and which rendered a spinner for
  // one frame before correcting itself). `auth.currentUser` is synchronous, so
  // the initial value is the same one the effect used to write.
  const [loading, setLoading] = useState(() => auth.currentUser != null);
  const [error, setError] = useState(() =>
    auth.currentUser ? "" : "You must be logged in to view orders."
  );

  const [activeTab, setActiveTab] = useState("active");
  const [page, setPage] = useState(1);
  const [statusFilter, setStatusFilter] = useState("all");
  const [searchTerm, setSearchTerm] = useState("");
  // null = nothing chosen yet; "" = the user closed the panel.
  const [selectedOrderId, setSelectedOrderId] = useState(null);
  const listRef = useRef(null);
  const detailsRef = useRef(null);
  const { toast, showToast, dismissToast } = useToast();
  // The destination decision awaiting confirmation: "approve" | "reject" | null.
  const [pendingDecision, setPendingDecision] = useState(null);
  const [reviewing, setReviewing] = useState(false);
  const reviewingRef = useRef(false);
  const [corrections, setCorrections] = useState([]);
  const [correctionsError, setCorrectionsError] = useState("");

  useEffect(() => {
    const user = auth.currentUser;
    // The signed-out message is already the initial state; nothing to do here.
    if (!user) return undefined;

    const unsubscribe = subscribeSalesRepOrders(
      user.uid,
      (raw) => {
        const normalized = raw.map(normalizeOrder);
        setOrders(normalized);
        setLoading(false);
        setError("");

        // Pre-select the Active list's first order, once. The functional update
        // reads the current selection, so a live update never moves the panel.
        setSelectedOrderId((current) => current ?? (selectionForTab(normalized, "active") || null));
      },
      (err) => {
        setError(liveErrorMessage(err, "your orders"));
        setLoading(false);
      }
    );

    return unsubscribe;
  }, []);

  const selectedOrder = orders.find((o) => o.id === selectedOrderId) || null;

  useEffect(() => {
    if (!selectedOrderId || !auth.currentUser) return undefined;
    return subscribeDestinationCorrections(
      selectedOrderId,
      (entries) => { setCorrections(entries); setCorrectionsError(""); },
      () => setCorrectionsError("Could not load destination change history.")
    );
  }, [selectedOrderId]);

  // Runs from the confirmation dialog. One request at a time; success only
  // after the server confirms; on failure it rethrows so the dialog stays
  // open with the reason (the server's own sentence for a domain refusal,
  // otherwise a safe mapped message).
  const handleDestinationDecision = async () => {
    const decision = pendingDecision;
    const requestId = selectedOrder?.changeRequest?.id;
    if (!requestId || !decision || reviewingRef.current) return;
    reviewingRef.current = true;
    setReviewing(true);
    try {
      await reviewOrderDestinationChange(selectedOrder.id, requestId, decision);
      setPendingDecision(null);
      showToast(
        decision === "approve"
          ? "Destination approved. The order now uses the new address."
          : "Destination request rejected. The original address remains in place.",
        "success"
      );
    } catch (failure) {
      logSafeError("Review destination change", failure);
      throw failure;
    } finally {
      reviewingRef.current = false;
      setReviewing(false);
    }
  };

  const filteredOrders = useMemo(() => {
    const query = searchTerm.trim().toLowerCase();

    return orders.filter((order) => {
      const matchesTab = inTrackingTab(order, activeTab);
      const matchesStatus =
        statusFilter === "all" ||
        order.status.toLowerCase().replaceAll(" ", "-") === statusFilter;
      const matchesSearch =
        order.orderNumber.toLowerCase().includes(query) ||
        order.destination.toLowerCase().includes(query) ||
        order.city.toLowerCase().includes(query) ||
        order.status.toLowerCase().includes(query) ||
        order.vaccineName.toLowerCase().includes(query);

      return matchesTab && matchesStatus && matchesSearch;
    });
  }, [activeTab, orders, searchTerm, statusFilter]);
  const currentPage = Math.min(page, Math.max(1, Math.ceil(filteredOrders.length / PAGE_SIZE)));
  const pageOrders = filteredOrders.slice((currentPage - 1) * PAGE_SIZE, currentPage * PAGE_SIZE);

  const handleTabChange = (tab) => {
    setActiveTab(tab);
    setPage(1);
    setStatusFilter("all");
    setSearchTerm("");
    dismissToast();
    const nextId = selectionForTab(orders, tab, selectedOrderId);
    if (nextId !== selectedOrderId) {
      setCorrections([]);
      setCorrectionsError("");
      setPendingDecision(null);
      setSelectedOrderId(nextId);
    }
  };

  const selectOrder = (id) => {
    setCorrections([]);
    setCorrectionsError("");
    setPendingDecision(null);
    setSelectedOrderId(id);
    // On a phone the details sit below the list, so go to them, and back on close.
    if (window.matchMedia("(max-width: 768px)").matches) {
      setTimeout(() => (id ? detailsRef : listRef).current?.scrollIntoView({ behavior: "smooth", block: "start" }), 60);
    }
  };

  if (loading) {
    return (
      <>
        <div className="inventory-loading-state">
          <Loader2 size={32} className="spin" />
          <p>Loading your orders...</p>
        </div>
      </>
    );
  }

  if (error) {
    return (
      <>
        <div className="inventory-loading-state" role="alert">
          <AlertTriangle size={32} aria-hidden="true" />
          <p>{error}</p>
        </div>
      </>
    );
  }

  return (
    <>
      <section className="tracking-v2-page">
        <ToastRegion toast={toast} onDismiss={dismissToast} />

        <div className="tracking-toolbar tracking-v2-toolbar" role="group" aria-label="Order tracking filters">
          <div className="tracking-v2-tabs">
            <button
              type="button"
              className={activeTab === "active" ? "active" : ""}
              onClick={() => handleTabChange("active")}
            >
              Active
            </button>

            <button
              type="button"
              className={activeTab === "history" ? "active" : ""}
              onClick={() => handleTabChange("history")}
            >
              History
            </button>
          </div>

          <div className="tracking-v2-search">
            <Search size={15} />
            <input
              value={searchTerm}
              onChange={(event) => { setSearchTerm(event.target.value); setPage(1); }}
              placeholder="Search order ID, clinic, vaccine, or status..."
            />
          </div>

          <label className="tracking-v2-status-filter">
            <span className="m-visually-hidden">Filter by status</span>
            <select
              value={statusFilter}
              onChange={(event) => { setStatusFilter(event.target.value); setPage(1); }}
            >
              <option value="all">All Status</option>
              <option value="pending-dispatch">Pending Dispatch</option>
              <option value="assigned">Assigned</option>
              <option value="loading">Loading</option>
              <option value="in-transit">In Transit</option>
              <option value="delivery-failed">Delivery Failed</option>
              <option value="delayed">Delayed</option>
              <option value="delivered">Delivered</option>
              <option value="cancelled">Cancelled</option>
            </select>
          </label>
        </div>

        <section className="tracking-layout tracking-v2-layout">
          <div className="tracking-left">
            <div className="tracking-v2-table-wrap">
              <div className="tracking-v2-table-scroll" ref={listRef}>
                <table className="tracking-table tracking-v2-table m-phone-cards">
                <thead>
                  <tr>
                    <th>Order ID</th>
                    <th>Destination</th>
                    <th>Status</th>
                    <th>Progress</th>
                  </tr>
                </thead>

                <tbody>
                  {filteredOrders.length > 0 ? (
                    pageOrders.map((order) => (
                      <TrackingRow
                        key={order.id}
                        order={order}
                        selected={selectedOrder?.id === order.id}
                        onSelect={() => selectOrder(order.id)}
                      />
                    ))
                  ) : (
                    <tr>
                      <td colSpan="4">
                        <div className="tracking-v2-empty">
                          {orders.length === 0
                            ? "You haven't placed any orders yet."
                            : "No matching orders found."}
                        </div>
                      </td>
                    </tr>
                  )}
                </tbody>
                </table>
              </div>
              <PageNav page={currentPage} total={filteredOrders.length} onPageChange={setPage} label="Order tracking pages" />
            </div>
          </div>

          <aside className="tracking-side tracking-v2-side" key={selectedOrder?.id ?? "none"} ref={detailsRef}>
            {selectedOrder ? (
              <>
                <div className="tracking-side-title">
                  <div>
                    <span>Selected order</span>
                    <h2>{selectedOrder.orderNumber}</h2>
                  </div>
                  <button type="button" onClick={() => selectOrder("")}>
                    ×
                  </button>
                </div>

                <p>
                  {selectedOrder.priority === "Urgent" ? "Urgent" : "Standard"} · {selectedOrder.date}
                </p>

                <h3>Delivery status</h3>
                <div className="tracking-v2-status-strip">
                  <StatusBadge statusKey={selectedOrder.statusKey} label={selectedOrder.status} />
                  <span>Rider: {selectedOrder.driverName}</span>
                </div>
                <TimingIndicator order={selectedOrder} />
                <OrderCancellationAction key={selectedOrder.id} order={selectedOrder.cancellationOrder} scope="salesrep-page" />

                {selectedOrder.changeRequest && (
                  <section className="tracking-destination-request" aria-label="Destination change request">
                    <h3>Destination change requested</h3>
                    <p>
                      {selectedOrder.changeRequest.refresh
                        ? "Same address, corrected point: the clinic's pin or entrance details were corrected after this order was placed. Approving moves this order to the corrected point the rider must reach."
                        : "The Dispatcher requested a change for this order. Review it before the address changes."}
                    </p>
                    <dl>
                      <dt>Current destination</dt>
                      <dd>{selectedOrder.destination} — {selectedOrder.city}</dd>
                      <dt>{selectedOrder.changeRequest.refresh ? "Proposed (corrected point)" : "Proposed destination"}</dt>
                      <dd>{selectedOrder.changeRequest.proposed?.displayName || "Unknown"} — {selectedOrder.changeRequest.proposed?.address || "Unknown"}</dd>
                      <dt>Reason</dt>
                      <dd>{selectedOrder.changeRequest.reason}</dd>
                    </dl>
                    {!(["pending_dispatch", "assigned", "loading", "delivery_failed"].includes(selectedOrder.statusKey)) &&
                      <p>This delivery has moved past the approval window. Reject this request and contact Dispatcher.</p>}
                    <div className="tracking-destination-actions">
                      <button type="button" className="approve" disabled={reviewing ||
                        !["pending_dispatch", "assigned", "loading", "delivery_failed"].includes(selectedOrder.statusKey)}
                        onClick={() => setPendingDecision("approve")}>
                        {reviewing ? "Reviewing..." : "Approve new destination"}
                      </button>
                      <button type="button" className="reject" disabled={reviewing}
                        onClick={() => setPendingDecision("reject")}>Reject request</button>
                    </div>
                  </section>
                )}

                {/* Portaled: inside the Med Rep's animated content area a modal
                    opened below the visible screen (DialogLayer.jsx). */}
                {pendingDecision && selectedOrder.changeRequest && (
                  <DialogLayer scope="salesrep-page salesrep-main">
                  <ConfirmDialog
                    title={pendingDecision === "approve" ? "Approve the new destination?" : "Reject the destination request?"}
                    target={`Order ${selectedOrder.orderNumber} · ${
                      pendingDecision === "approve"
                        ? `new: ${selectedOrder.changeRequest.proposed?.displayName || "Unknown"} — ${
                            selectedOrder.changeRequest.proposed?.address || "Unknown"
                          }`
                        : `keeps: ${selectedOrder.destination} — ${selectedOrder.city}`
                    }`}
                    consequence={
                      pendingDecision === "approve"
                        ? "The order will be delivered to the new address. The Dispatcher and rider see the change right away."
                        : "The order keeps its current address and the Dispatcher's request is closed."
                    }
                    confirmLabel={pendingDecision === "approve" ? "Approve destination" : "Reject request"}
                    busyLabel="Saving…"
                    tone={pendingDecision === "approve" ? "primary" : "danger"}
                    failureMessage="The destination request could not be reviewed. Nothing was changed — please try again."
                    onConfirm={handleDestinationDecision}
                    onCancel={() => setPendingDecision(null)}
                  />
                  </DialogLayer>
                )}

                <div className="tracking-v2-info-box">
                  <MapPin size={15} />
                  <div>
                    <strong>{selectedOrder.destination}</strong>
                    <p>{selectedOrder.city}</p>
                  </div>
                </div>

                {/* The current schedule — the Requested delivery date, or the
                    date and time an Admin has since set — and, when it was
                    moved, what was originally requested. No date: Unscheduled. */}
                <div className="tracking-v2-info-box">
                  <CalendarDays size={15} />
                  <div>
                    <strong>
                      {originalRequestNote(selectedOrder) ? "Delivery schedule" : "Requested delivery date"}
                    </strong>
                    <p className="tnum">{scheduleLabel(selectedOrder)}</p>
                    {isTimedArrival(selectedOrder.requestedArrival) && (
                      <p>Requested arrival: {requestedArrivalLabel(selectedOrder.requestedArrival)}</p>
                    )}
                    {originalRequestNote(selectedOrder) && <p>{originalRequestNote(selectedOrder)}</p>}
                    {/* Until the rider leaves (2026-11-13): e.g. the doctor wants it sooner. */}
                    <MedRepRescheduleAction
                      order={selectedOrder}
                      onDone={(date) => showToast(`Delivery date changed to ${date}.`, "success")}
                    />
                  </div>
                </div>

                {selectedOrder.allocation?.tracked && (
                  <>
                    <h3>Stock reservation</h3>
                    <AllocationSummary
                      summary={selectedOrder.allocation}
                      lines={selectedOrder.allocation.lines}
                    />
                  </>
                )}

                <h3>Live location</h3>
                <LiveDeliveryMap order={selectedOrder} />

                {correctionsError && <p role="alert">{correctionsError}</p>}
                {corrections.length > 0 && (
                  <section className="tracking-destination-history" aria-label="Destination change history">
                    <h3>Destination change history</h3>
                    <ul>{corrections.map((entry) => <li key={entry.id}>
                      <strong>{entry.previous?.clinicName || "Previous address"}</strong>
                      {" → "}<strong>{entry.current?.clinicName || "New address"}</strong>
                      <small>{entry.reason} · {formatDate(entry.correctedAt)}</small>
                    </li>)}</ul>
                  </section>
                )}

                {selectedOrder.instructions && (
                  <div className="tracking-v2-info-box">
                    <ClipboardCheck size={15} />
                    <div>
                      <strong>Instructions</strong>
                      <p>{selectedOrder.instructions}</p>
                    </div>
                  </div>
                )}

                <h3>Order contents</h3>

                {selectedOrder.items.length > 0 ? (
                  selectedOrder.items.map((item, i) => (
                    <OrderContent
                      key={`${selectedOrder.id}-${i}`}
                      name={item.name}
                      batch={item.batch}
                      qty={item.qty}
                    />
                  ))
                ) : (
                  <OrderContent
                    name={selectedOrder.vaccineName}
                    qty={`${selectedOrder.quantity.toLocaleString()} ${selectedOrder.quantity === 1 ? "vial" : "vials"}`}
                  />
                )}

                <div className="tracking-total">
                  <p>
                    Total quantity
                    <strong>{selectedOrder.quantity.toLocaleString()} {selectedOrder.quantity === 1 ? "vial" : "vials"}</strong>
                  </p>
                </div>
              </>
            ) : (
              <div className="tracking-v2-no-selected">
                <Truck size={34} />
                <strong>No order selected</strong>
                <p>Select an order from the table to view tracking details.</p>
              </div>
            )}
          </aside>
        </section>
      </section>
    </>
  );
}

function TrackingRow({ selected, order, onSelect }) {
  const notice = lateNotice(order);
  const timingNote = notice === "running_late" ? "Running late"
    : notice === "past_requested" ? PAST_REQUESTED_LABEL : null;
  const isLate = isRunningLate(order) || notice === "past_requested";

  return (
    <tr
      className={selected ? "selected" : ""}
      onClick={onSelect}
      role="button"
      tabIndex={0}
      onKeyDown={(event) => {
        if (event.key === "Enter") onSelect();
      }}
    >
      {/* The order date sits under its number: a separate Date column took
          the width the destination needs. */}
      <td>
        <strong>{order.orderNumber}</strong>
        <small className="tnum">{order.date}</small>
      </td>

      <td data-label="Destination">
        <strong>{order.destination}</strong>
        <small>{order.vaccineName}</small>
        <RequestedArrivalNote order={order} />
        {order.allocation?.tracked && !order.allocation.fullyReserved && (
          <MiniBar
            value={order.allocation.reserved}
            max={order.allocation.requested}
            tone="warning"
            title={`Waiting for stock: ${order.allocation.reserved.toLocaleString()} of ${order.allocation.requested.toLocaleString()} vials reserved`}
          />
        )}
        {order.changeRequest && <small>Destination change awaiting your approval</small>}
      </td>


      <td data-label="Status">
        <StatusBadge statusKey={order.statusKey} label={order.status} />
        {timingNote && <small className="track-timing-note">{timingNote}</small>}
      </td>

      <td data-label="Progress">
        <div
          className={`track-progress${isLate ? " is-delayed" : ""}${
            order.progressIndeterminate ? " is-indeterminate" : ""
          }`}
          role="progressbar"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={order.progressIndeterminate ? undefined : order.progress}
          aria-label={[order.status, timingNote, order.progressText].filter(Boolean).join(" — ")}
        >
          <span
            style={{
              width: order.progressIndeterminate ? "100%" : `${order.progress}%`,
            }}
          ></span>
        </div>
        <small>{order.progressText}</small>
      </td>
    </tr>
  );
}

function OrderContent({ name, batch, qty }) {
  return (
    <div className="order-content">
      <div>
        <strong>{name}</strong>
        {batch && <p>Batch: {batch}</p>}
      </div>
      <span className="order-content-quantity">{qty}</span>
    </div>
  );
}

export default SalesRepOrderTracking;
