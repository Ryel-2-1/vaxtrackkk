// The ride from the last stop back to the hub, saved on an order as
// `routeReturn` (single route) or `tripReturn` (multi-stop trip) since
// 2026-11-28. Pure: no Firebase, so the save path and the maps share it and
// it is unit-tested directly.

/**
 * The stored shape of a return, or null when there is none or it is
 * malformed. Only these keys are kept.
 *
 * @returns {null | {polyline: string, distanceMeters: number, durationSeconds: number,
 *   hubLat: number, hubLng: number, hubName: string}}
 */
export function hubReturnField(value) {
  if (!value || typeof value !== "object" || typeof value.polyline !== "string" || !value.polyline) return null;
  const { hubLat, hubLng } = value;
  if (![hubLat, hubLng].every(Number.isFinite) || Math.abs(hubLat) > 90 || Math.abs(hubLng) > 180) return null;
  return {
    polyline: value.polyline,
    distanceMeters: Math.max(0, Math.round(Number(value.distanceMeters) || 0)),
    durationSeconds: Math.max(0, Math.round(Number(value.durationSeconds) || 0)),
    hubLat,
    hubLng,
    hubName: typeof value.hubName === "string" ? value.hubName.trim().slice(0, 120) : "",
  };
}
