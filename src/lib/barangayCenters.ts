
// Where maps open (default: Cordova town center) and how far they can be moved.

export const DEFAULT_CENTER: [number, number] = [10.2526, 123.9496]
export const BARANGAY_ZOOM = 15
export const MUNICIPAL_ZOOM = 14

// Every map opens on the default view (user decision 2026-11-14). The barangay
// argument is kept so callers do not change; zoom into a barangay by
// clicking its border on the Map page instead.
export function useBarangayView(barangayId?: number | null): { center: [number, number]; zoom: number } {
  void barangayId
  return { center: DEFAULT_CENTER, zoom: MUNICIPAL_ZOOM }
}

// The covered area plus a margin: Cordova and Cebu City (CTU, San Roque) for now. Maps
// cannot be panned or zoomed out past it. Widen it when a new town joins.
export const COVERAGE_BOUNDS: [[number, number], [number, number]] = [[10.15, 123.80], [10.40, 124.05]]
// Viscosity below 1 lets the edge give a little instead of snapping back hard while zooming.
export const COVERAGE_MAP_LIMITS = { maxBounds: COVERAGE_BOUNDS, maxBoundsViscosity: 0.85, minZoom: 13 }

// Rough check used until the exact borders have loaded.
export const inCoverageBox = (lat: number, lng: number) =>
  lat >= COVERAGE_BOUNDS[0][0] && lat <= COVERAGE_BOUNDS[1][0] && lng >= COVERAGE_BOUNDS[0][1] && lng <= COVERAGE_BOUNDS[1][1]
