// Which order Order Tracking shows beside its list. The panel must always match
// the open tab: never a delivered order next to the Active list.

const CLOSED = new Set(["completed", "delivered", "cancelled", "canceled"]);

/** True when the order belongs to the tab: "history" = finished, else still open. */
export function inTrackingTab(order, tab) {
  return CLOSED.has(order.statusKey) === (tab === "history");
}

/**
 * The order to show when `tab` is opened: the one already shown if it is in
 * that tab, else the tab's first order, else none ("").
 */
export function selectionForTab(orders, tab, currentId) {
  const inTab = orders.filter((order) => inTrackingTab(order, tab));
  return (inTab.find((order) => order.id === currentId) ?? inTab[0])?.id ?? "";
}
