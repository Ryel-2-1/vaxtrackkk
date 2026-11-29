import { hubReturnField } from "../../services/hubReturnModel.js";

// The ride back to the hub on the web delivery maps (2026-11-28). Saved with
// the route when it is planned (orderService routeReturn / tripReturn), so a
// map never calls the routing service just to draw it.

/**
 * The return to draw for an order: the trip's when the map shows the trip
 * line, else the order's own route's. Null when none is saved or it is
 * malformed; the map then draws no return.
 *
 * @returns {null | {polyline: string, hubLat: number, hubLng: number, hubName: string,
 *   distanceMeters: number, durationSeconds: number}}
 */
// One result per stored value, so a map's effect sees the same object until
// the saved return itself changes (a fresh object every render would redraw
// and re-frame the map on each one).
const cache = new WeakMap();

export function hubReturnOf(order, showsTrip) {
  const value = showsTrip ? order?.tripReturn : order?.routeReturn;
  if (!value || typeof value !== "object") return null;
  if (!cache.has(value)) cache.set(value, readHubReturn(value));
  return cache.get(value);
}

function readHubReturn(value) {
  const field = hubReturnField(value);
  return field && { ...field, hubName: field.hubName || "Hub" };
}

/** The hub pin's markup, shared by the Google and OpenStreetMap maps. */
export const HUB_PIN_HTML = '<span class="route-hub-pin" aria-hidden="true">HUB</span>';
export const HUB_PIN_CLASS = "route-hub-marker";

/** Line style: dashed and gray, so it never reads as the delivery route. */
export const RETURN_LINE_COLOR = "#4b5563";
