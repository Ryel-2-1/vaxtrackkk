import { useEffect, useMemo, useRef } from "react";
import L from "leaflet";
import "leaflet/dist/leaflet.css";
import { MapPin } from "lucide-react";
import { savedRouteDescription } from "../services/routeMetadata.js";
import {
  decodePolyline,
  formatDistance,
  formatDuration,
  savedOrderRouteEta,
} from "../services/routeService";
import { dispatchArrivalTime } from "../services/deliveryTiming";
import {
  MARKER_LABELS,
  deviationDisplayState,
  deviationTextForFreshness,
  formatAge,
  locationFreshness,
  isTrackedStatus,
  locationLatLng,
  locationTimeMs,
  riderMarkerState,
} from "../services/riderTracking";
import { arrivalGeofence, geofenceStatus } from "../services/destinationFreshness.js";
import { useNow, useRiderLiveLocation } from "./useRiderLiveLocation";
import "./LiveDeliveryMap.css";
import GoogleRouteMap from "./maps/GoogleRouteMap";
import useMapProvider from "./maps/useMapProvider";
import { hubReturnOf, hubReturnText } from "./maps/hubReturn";
import { syncLeafletHubReturn } from "./maps/leafletHubReturn";

/**
 * Read-only live delivery map, shared by Admin (Deliveries drawer) and Sales Rep
 * (Order Tracking). It shows the rider's last reported position (read from
 * riderLocations/{assignedRiderId} while the order is active, labelled
 * Fresh / Stale / Offline), and — when the
 * order carries clinic coordinates — the destination marker, the order's own
 * arrival geofence circle (300 m default), and the dispatcher-generated route. It NEVER writes: no route
 * generation, no status changes. Route generation stays a Dispatcher action; the
 * other roles only view what has been saved.
 *
 * This is a deliberate, self-contained sibling of the Dispatcher Geofence map
 * rather than a shared extraction of it: the Dispatcher map is behaviour-verified
 * and its sizing lives in a dispatcher-only stylesheet, so this component carries
 * its own Leaflet lifecycle and its own CSS and never depends on Dispatcher.css.
 */

// Stable empty stops list — a fresh `[]` each render would re-run the map effect
// (its deps include `stops`) on every render.
const NO_STOPS = Object.freeze([]);

// DOM markers (no image assets — Leaflet's default icon PNGs break under
// bundlers). "ldm-" classes are private to this component.
const riderIcon = L.divIcon({
  className: "ldm-rider-marker",
  html: '<span class="ldm-rider-dot"></span>',
  iconSize: [18, 18],
  iconAnchor: [9, 9],
});
const clinicIcon = L.divIcon({
  className: "ldm-clinic-marker",
  html: '<span class="ldm-clinic-dot"></span>',
  iconSize: [18, 18],
  iconAnchor: [9, 9],
});

// Numbered destination marker — shows this stop's place in a multi-stop trip.
function numberedClinicIcon(n) {
  return L.divIcon({
    className: "ldm-clinic-marker",
    html: `<span class="ldm-stop-dot">${n}</span>`,
    iconSize: [22, 22],
    iconAnchor: [11, 11],
  });
}

function getClinicLatLng(order) {
  const lat = order?.clinicLat;
  const lng = order?.clinicLng;
  if (typeof lat !== "number" || typeof lng !== "number") return null;
  return [lat, lng];
}

// Great-circle distance in metres (Haversine) — no external API.
function distanceMeters([lat1, lng1], [lat2, lng2]) {
  const R = 6371000;
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

// The Leaflet canvas. Rider marker always; clinic marker + geofence circle when
// coordinates exist; route polyline when a saved route exists. Mirrors the
// Dispatcher map's lifecycle (fit, delayed invalidateSize, resize observer,
// unmount teardown) so it renders correctly inside a drawer/panel that lays out
// after mount.
// Same marker markup as the OpenStreetMap icons above, for Google Maps.
const RIDER_MARKER = Object.freeze({ className: "ldm-rider-marker", html: '<span class="ldm-rider-dot"></span>' });
const CLINIC_MARKER = Object.freeze({ className: "ldm-clinic-marker", html: '<span class="ldm-clinic-dot"></span>' });
const numberedMarker = (n) => ({ className: "ldm-clinic-marker", html: `<span class="ldm-stop-dot">${n}</span>` });

// Google Maps is the web map (2026-11-15); the OpenStreetMap canvas below is
// only the safety net if Google cannot load.
function MapCanvas(props) {
  const [useGoogle, onUnavailable] = useMapProvider();
  const { stops = NO_STOPS, stopLabel } = props;
  const googleStops = useMemo(
    () => stops.map((s) => ({ lat: s.lat, lng: s.lng, ...numberedMarker(s.label) })),
    [stops]
  );
  if (!useGoogle) return <OsmMapCanvas {...props} />;
  const hasStops = stops.length > 0;
  return (
    <GoogleRouteMap
      className="ldm-map"
      lat={props.lat}
      lng={props.lng}
      // Like the OpenStreetMap canvas: the full stop set replaces the single
      // clinic marker; the circle still tracks this order's own clinic.
      clinicLat={hasStops ? undefined : props.clinicLat}
      clinicLng={hasStops ? undefined : props.clinicLng}
      circleLat={props.clinicLat}
      circleLng={props.clinicLng}
      geofenceRadiusM={props.geofenceRadiusM}
      routePolyline={props.routePolyline}
      stops={googleStops}
      riderMarker={RIDER_MARKER}
      clinicMarker={Number.isFinite(stopLabel) ? numberedMarker(stopLabel) : CLINIC_MARKER}
      returnRoute={props.returnRoute}
      onUnavailable={onUnavailable}
    />
  );
}

function OsmMapCanvas({ lat, lng, clinicLat, clinicLng, geofenceRadiusM, routePolyline, stopLabel, stops = [], returnRoute = null }) {
  const containerRef = useRef(null);
  const mapRef = useRef(null);
  const markerRef = useRef(null);
  const clinicMarkerRef = useRef(null);
  const circleRef = useRef(null);
  const routeLineRef = useRef(null);
  const returnRefs = useRef({ line: null, pin: null });
  const stopMarkersRef = useRef([]);

  const hasClinic = Number.isFinite(clinicLat) && Number.isFinite(clinicLng);
  // When the full stop set is supplied (admin overview) it replaces the single
  // clinic marker; the geofence circle still tracks this order's own clinic.
  const hasStops = stops.length > 0;

  useEffect(() => {
    if (!containerRef.current) return;
    // In a trip, this stop's clinic marker shows its visiting-order number.
    const destinationIcon = Number.isFinite(stopLabel)
      ? numberedClinicIcon(stopLabel)
      : clinicIcon;

    if (!mapRef.current) {
      mapRef.current = L.map(containerRef.current);
      L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
        maxZoom: 19,
        attribution:
          '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
      }).addTo(mapRef.current);
    }
    const map = mapRef.current;

    if (!markerRef.current) {
      markerRef.current = L.marker([lat, lng], { icon: riderIcon }).addTo(map);
    } else {
      markerRef.current.setLatLng([lat, lng]);
    }

    // Single clinic marker — only when the full stop set is NOT supplied, so the
    // numbered stops below don't double up on this order's clinic.
    if (hasClinic && !hasStops) {
      if (!clinicMarkerRef.current) {
        clinicMarkerRef.current = L.marker([clinicLat, clinicLng], {
          icon: destinationIcon,
        }).addTo(map);
      } else {
        clinicMarkerRef.current.setLatLng([clinicLat, clinicLng]);
        clinicMarkerRef.current.setIcon(destinationIcon);
      }
    } else if (clinicMarkerRef.current) {
      clinicMarkerRef.current.remove();
      clinicMarkerRef.current = null;
    }

    // Numbered markers for every stop (admin overview). Rebuilt on change.
    stopMarkersRef.current.forEach((m) => m.remove());
    stopMarkersRef.current = [];
    for (const s of stops) {
      stopMarkersRef.current.push(
        L.marker([s.lat, s.lng], { icon: numberedClinicIcon(s.label) }).addTo(map)
      );
    }

    // Geofence circle — always tracks THIS order's clinic when it has coords.
    if (hasClinic) {
      if (!circleRef.current) {
        circleRef.current = L.circle([clinicLat, clinicLng], {
          radius: geofenceRadiusM,
          color: "#b45309",
          weight: 2,
          fillColor: "#f59e0b",
          fillOpacity: 0.12,
        }).addTo(map);
      } else {
        circleRef.current.setLatLng([clinicLat, clinicLng]);
        circleRef.current.setRadius(geofenceRadiusM);
      }
    } else {
      if (clinicMarkerRef.current) {
        clinicMarkerRef.current.remove();
        clinicMarkerRef.current = null;
      }
      if (circleRef.current) {
        circleRef.current.remove();
        circleRef.current = null;
      }
    }

    const routePoints = routePolyline ? decodePolyline(routePolyline) : [];
    const hasRoute = routePoints.length > 1;
    if (hasRoute) {
      if (!routeLineRef.current) {
        routeLineRef.current = L.polyline(routePoints, {
          color: "#047857",
          weight: 4,
          opacity: 0.85,
        }).addTo(map);
      } else {
        routeLineRef.current.setLatLngs(routePoints);
      }
    } else if (routeLineRef.current) {
      routeLineRef.current.remove();
      routeLineRef.current = null;
    }
    const returnPoints = syncLeafletHubReturn(map, returnRefs.current, returnRoute);

    const fit = () => {
      if (hasRoute) {
        map.fitBounds(L.latLngBounds([...routePoints, ...returnPoints]).pad(0.2), { animate: false });
      } else if (hasStops) {
        map.fitBounds(
          L.latLngBounds([[lat, lng], ...stops.map((s) => [s.lat, s.lng])]).pad(0.3),
          { animate: false }
        );
      } else if (hasClinic) {
        map.fitBounds(
          L.latLngBounds([[lat, lng], [clinicLat, clinicLng]]).pad(0.35),
          { animate: false }
        );
      } else {
        map.setView([lat, lng], 15, { animate: false });
      }
    };
    fit();

    const timer = setTimeout(() => {
      map.invalidateSize();
      fit();
    }, 50);
    return () => clearTimeout(timer);
  }, [lat, lng, clinicLat, clinicLng, geofenceRadiusM, hasClinic, routePolyline, stopLabel, hasStops, stops, returnRoute]);

  useEffect(() => {
    const onResize = () => mapRef.current && mapRef.current.invalidateSize();
    window.addEventListener("resize", onResize);
    let ro;
    if (containerRef.current && typeof ResizeObserver !== "undefined") {
      ro = new ResizeObserver(onResize);
      ro.observe(containerRef.current);
    }
    return () => {
      window.removeEventListener("resize", onResize);
      if (ro) ro.disconnect();
    };
  }, []);

  useEffect(() => {
    return () => {
      if (mapRef.current) {
        mapRef.current.remove();
        mapRef.current = null;
        markerRef.current = null;
        clinicMarkerRef.current = null;
        circleRef.current = null;
        routeLineRef.current = null;
        // The return line and hub pin belonged to the removed map: forget
        // them, or a re-created map would update them instead of drawing.
        returnRefs.current = { line: null, pin: null };
        stopMarkersRef.current = [];
      }
    };
  }, []);

  return <div ref={containerRef} className="ldm-map" />;
}

/**
 * @param {object} props
 * @param {object} props.order  a delivery/order with statusKey, assignedRiderId,
 *   optional clinicLat/clinicLng, and optional saved route/trip fields.
 * @param {{lat:number,lng:number,label:number}[]} [props.tripStops]  every stop
 *   in the trip, numbered by visiting order — for callers that can read the
 *   whole group (Admin). Omitted for Sales Rep, who only sees their own stop.
 * @param {boolean} [props.showDeviation]  also read the server's route-deviation
 *   state (Admin/Dispatcher only — a Med Rep is never sent it).
 */
function LiveDeliveryMap({ order, tripStops = NO_STOPS, showDeviation = false }) {
  // The rider's position is read from riderLocations/{assignedRiderId}, and
  // only while the order is still being delivered.
  const tracked = isTrackedStatus(order?.statusKey ?? order?.rawStatus ?? order?.status);
  const live = useRiderLiveLocation(order?.assignedRiderId, { enabled: tracked, withDeviation: showDeviation });
  const nowMs = useNow();
  const riderLL = locationLatLng(live.location);
  const clinicLL = getClinicLatLng(order);

  // No position — an honest state, never a fake marker.
  if (!riderLL) {
    let title = "No live location yet";
    let detail = `Waiting for the rider app to share its position${clinicLL ? "." : ", and this clinic has no coordinates yet."}`;
    if (!order?.assignedRiderId) {
      title = "No rider assigned yet";
      detail = "The rider's location appears here once a rider is delivering this order.";
    } else if (!tracked) {
      title = "Location unavailable";
      detail = "Live location is shown only while the delivery is active.";
    } else if (live.status === "loading") {
      title = "Loading rider location…";
      detail = "";
    } else if (live.status === "denied") {
      title = "Location unavailable";
      detail = "The rider's location is visible only while they are delivering this order.";
    } else if (live.status === "error") {
      title = "Location unavailable";
      detail = "The rider's location could not be loaded. Check your connection and reopen this order.";
    } else if (live.location?.trackingState === "ended") {
      title = "Rider offline";
      detail = "The rider is not sharing location right now.";
    }
    return (
      <div className="ldm-fallback" role="status">
        <MapPin size={20} />
        <strong>{title}</strong>
        {detail && <p>{detail}</p>}
      </div>
    );
  }

  const markerState = riderMarkerState({ location: live.location, deviation: live.deviation, nowMs });
  const deviation = deviationDisplayState(live.deviation);
  const coords = `${riderLL[0].toFixed(5)}, ${riderLL[1].toFixed(5)}`;
  const rel = formatAge(locationTimeMs(live.location), nowMs);
  const accuracy = Number.isFinite(live.location?.accuracyMeters) ? Math.round(live.location.accuracyMeters) : null;

  // The order's own arrival pin + radius (what the server checks); a stale
  // position is labelled as where the rider was, never as current.
  const freshness = locationFreshness(live.location, nowMs);
  const arrival = arrivalGeofence(order);
  const destLL = arrival?.latLng ?? clinicLL;
  let geofence = null;
  if (arrival) {
    const dist = Math.round(distanceMeters(riderLL, arrival.latLng));
    geofence = { ...geofenceStatus({ distanceM: dist, radiusM: arrival.radiusM, stale: freshness !== "fresh" }), dist, radiusM: arrival.radiusM, defaultRadius: arrival.defaultRadius };
  }

  // A multi-stop trip (optimized by the dispatcher) is drawn in preference to
  // the single-order route: the whole-trip polyline + this stop's numbered
  // marker. The order self-contains everything needed, so no sibling orders are
  // read — which also means a Sales Rep sees the trip path without needing read
  // access to other reps' stops.
  const hasTrip =
    typeof order?.tripPolyline === "string" && order.tripPolyline.length > 0;

  const hasRoute =
    typeof order?.routePolyline === "string" && order.routePolyline.length > 0;
  // The saved ride back to the hub; only orders that carry it (Admin) draw it.
  const returnRoute = hubReturnOf(order, hasTrip);
  const dispatchEta = dispatchArrivalTime(order);
  const savedEta = (hasTrip ? order.stopEtaText : savedOrderRouteEta(order)) || "—";

  return (
    <div className="ldm">
      <MapCanvas
        lat={riderLL[0]}
        lng={riderLL[1]}
        clinicLat={destLL ? destLL[0] : undefined}
        clinicLng={destLL ? destLL[1] : undefined}
        geofenceRadiusM={arrival?.radiusM}
        routePolyline={hasTrip ? order.tripPolyline : order?.routePolyline}
        stopLabel={hasTrip ? order.stopSequence : undefined}
        stops={hasTrip ? tripStops : NO_STOPS}
        returnRoute={returnRoute}
      />

      <div className="ldm-info">
        <div className="ldm-row">
          <span className={`ldm-state ldm-state-${markerState}`}>{MARKER_LABELS[markerState]}</span>
          <span className="ldm-coords tnum">{coords}</span>
          {accuracy !== null && <span className="ldm-muted tnum">±{accuracy} m</span>}
          {rel && <span className="ldm-muted">Updated {rel}</span>}
        </div>

        {showDeviation && deviation !== "not_navigating" && (
          <div className={`ldm-deviation ldm-deviation-${deviation}`}>
            Route monitoring: {deviationTextForFreshness(live.deviation, freshness)}
          </div>
        )}

        {geofence && (
          <div className={`ldm-geofence ${geofence.tone}`}>
            {geofence.label} — rider {geofence.tone === "stale" ? "was" : "is"}{" "}
            {geofence.dist.toLocaleString()} m from the destination (radius{" "}
            {geofence.radiusM} m{geofence.defaultRadius ? ", default" : ""})
          </div>
        )}

        {(hasTrip || hasRoute) && <p className="ldm-muted">{savedRouteDescription(order, hasTrip)}</p>}
        {returnRoute && <p className="ldm-muted tnum">{hubReturnText(returnRoute)}</p>}
        {hasTrip ? (
          <div className="ldm-route">
            <span>
              Stop <strong className="tnum">{order.stopSequence}</strong> of{" "}
              <strong className="tnum">{order.tripStopCount}</strong>
            </span>
            <span>
              Trip distance{" "}
              <strong className="tnum">{formatDistance(order.tripDistanceMeters)}</strong>
            </span>
            <span>
              Trip duration{" "}
              <strong className="tnum">{formatDuration(order.tripDurationSeconds)}</strong>
            </span>
            <span>
              {dispatchEta ? "ETA at dispatch" : "Saved ETA"} <strong className="tnum">{dispatchEta || savedEta}</strong>
            </span>
          </div>
        ) : hasRoute ? (
          <div className="ldm-route">
            <span>
              Distance <strong className="tnum">{formatDistance(order.routeDistanceMeters)}</strong>
            </span>
            <span>
              Est. duration{" "}
              <strong className="tnum">{formatDuration(order.routeDurationSeconds)}</strong>
            </span>
            <span>
              {dispatchEta ? "ETA at dispatch" : "Saved ETA"} <strong className="tnum">{dispatchEta || savedEta}</strong>
            </span>
          </div>
        ) : null}
        {(hasTrip || hasRoute) && dispatchEta && savedEta !== "—" && savedEta !== dispatchEta && (
          <p className="ldm-muted">Saved ETA {savedEta}</p>
        )}
      </div>

      <p className="ldm-caption">
        Rider position only.{" "}
        {hasTrip
          ? "Numbered marker is this stop; the line is the rider's full optimized trip."
          : clinicLL
          ? "Destination marker and geofence shown."
          : "Destination marker and geofence require clinic coordinates."}
      </p>
    </div>
  );
}

export default LiveDeliveryMap;
