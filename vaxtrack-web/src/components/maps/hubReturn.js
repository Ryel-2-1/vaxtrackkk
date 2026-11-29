import { hubReturnField } from "../../services/hubReturnModel.js";
import { formatDistance, formatDuration } from "../../services/routeService.js";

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

/**
 * The line under a map that explains the dashed line, e.g. "Return to
 * Puremart Zapote: 2.9 km · about 11 min (dashed blue line)". Riding time
 * only, no traffic buffer: it is the saved route's own estimate.
 */
export function hubReturnText(r) {
  if (!r) return "";
  const parts = [r.distanceMeters > 0 ? formatDistance(r.distanceMeters) : null,
    r.durationSeconds > 0 ? `about ${formatDuration(r.durationSeconds)}` : null].filter(Boolean);
  return `Return to ${r.hubName}${parts.length ? `: ${parts.join(" · ")}` : ""} (dashed blue line).`;
}

/** The hub pin's markup, shared by the Google and OpenStreetMap maps. */
export const HUB_PIN_HTML = '<span class="route-hub-pin" aria-hidden="true">HUB</span>';
export const HUB_PIN_CLASS = "route-hub-marker";

/**
 * Line style: dashed blue, so it never reads as the (solid green) delivery
 * route. The way back often uses the same roads as the way out, so the dashes
 * sit ON the green line: gray was invisible there (2026-11-29); blue is used
 * by no marker and stays clear on green and on the map tiles.
 */
export const RETURN_LINE_COLOR = "#2563eb";
