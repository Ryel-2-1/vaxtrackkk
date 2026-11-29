import L from "leaflet";
import { decodePolyline } from "../../services/routeService";
import { HUB_PIN_CLASS, HUB_PIN_HTML, RETURN_LINE_COLOR } from "./hubReturn";

const hubIcon = L.divIcon({ className: HUB_PIN_CLASS, html: HUB_PIN_HTML, iconSize: [44, 24], iconAnchor: [22, 12] });

/**
 * Draw (or remove) the ride back to the hub on an OpenStreetMap canvas, the
 * fallback twin of GoogleRouteMap's return line. `refs` is one useRef value
 * the canvas keeps ({line, pin}). Returns the return path's points, so the
 * canvas can frame them with its route (empty when nothing is drawn).
 */
export function syncLeafletHubReturn(map, refs, returnRoute) {
  const points = returnRoute?.polyline ? decodePolyline(returnRoute.polyline) : [];
  const ok = points.length > 1 && Number.isFinite(returnRoute?.hubLat) && Number.isFinite(returnRoute?.hubLng);
  if (!ok) {
    refs.line?.remove();
    refs.pin?.remove();
    refs.line = null;
    refs.pin = null;
    return [];
  }
  if (!refs.line) {
    refs.line = L.polyline(points, { color: RETURN_LINE_COLOR, weight: 3, opacity: 0.9, dashArray: "8 8" }).addTo(map);
  } else {
    refs.line.setLatLngs(points);
  }
  const hub = [returnRoute.hubLat, returnRoute.hubLng];
  const title = `${returnRoute.hubName || "Hub"} (rider returns here)`;
  if (!refs.pin) {
    // Below the rider and stop markers: a rider waiting at the hub must stay visible.
    refs.pin = L.marker(hub, { icon: hubIcon, title, zIndexOffset: -500 }).addTo(map);
  } else {
    refs.pin.setLatLng(hub);
  }
  return points;
}
