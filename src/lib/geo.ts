export type LatLng = [number, number]; // [lat, lng]

const R = 6371000;
const rad = (d: number) => (d * Math.PI) / 180;

/** Great-circle distance in metres. */
export function haversine(a: LatLng, b: LatLng): number {
  const dLat = rad(b[0] - a[0]);
  const dLng = rad(b[1] - a[1]);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a[0])) * Math.cos(rad(b[0])) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** Total length of a polyline in metres. */
export function pathLength(path: LatLng[]): number {
  let total = 0;
  for (let i = 1; i < path.length; i++) total += haversine(path[i - 1], path[i]);
  return total;
}

/** Drop points closer than minMeters to the last kept point. Always keeps the first and last. */
export function decimate(path: LatLng[], minMeters: number): LatLng[] {
  if (path.length <= 2) return path.slice();
  const out: LatLng[] = [path[0]];
  for (let i = 1; i < path.length - 1; i++) {
    if (haversine(out[out.length - 1], path[i]) >= minMeters) out.push(path[i]);
  }
  out.push(path[path.length - 1]);
  return out;
}

/** The point a fraction t (0 to 1) of the way along a polyline, by length. */
export function pointAlong(path: LatLng[], t: number): LatLng {
  if (path.length === 0) return [0, 0];
  if (path.length === 1 || t <= 0) return path[0];
  if (t >= 1) return path[path.length - 1];
  const total = pathLength(path);
  if (total === 0) return path[0];
  let target = total * t;
  for (let i = 1; i < path.length; i++) {
    const seg = haversine(path[i - 1], path[i]);
    if (target <= seg) {
      const f = seg === 0 ? 0 : target / seg;
      return [path[i - 1][0] + (path[i][0] - path[i - 1][0]) * f, path[i - 1][1] + (path[i][1] - path[i - 1][1]) * f];
    }
    target -= seg;
  }
  return path[path.length - 1];
}

/** Shortest distance in metres from a point to a polyline (local flat-earth projection, fine at city scale). */
export function distanceToPolyline(p: LatLng, path: LatLng[]): number {
  if (path.length === 0) return Infinity;
  if (path.length === 1) return haversine(p, path[0]);
  const kx = Math.cos(rad(p[0])) * 111320;
  const ky = 110540;
  let best = Infinity;
  for (let i = 1; i < path.length; i++) {
    const ax = (path[i - 1][1] - p[1]) * kx;
    const ay = (path[i - 1][0] - p[0]) * ky;
    const bx = (path[i][1] - p[1]) * kx;
    const by = (path[i][0] - p[0]) * ky;
    const dx = bx - ax;
    const dy = by - ay;
    const len2 = dx * dx + dy * dy;
    const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, -(ax * dx + ay * dy) / len2));
    const d = Math.hypot(ax + dx * t, ay + dy * t);
    if (d < best) best = d;
  }
  return best;
}

export function boundsOf(path: LatLng[]): { minLat: number; maxLat: number; minLng: number; maxLng: number } {
  let minLat = Infinity, maxLat = -Infinity, minLng = Infinity, maxLng = -Infinity;
  for (const [lat, lng] of path) {
    if (lat < minLat) minLat = lat;
    if (lat > maxLat) maxLat = lat;
    if (lng < minLng) minLng = lng;
    if (lng > maxLng) maxLng = lng;
  }
  return { minLat, maxLat, minLng, maxLng };
}

/** Items within `meters` of the polyline. Cheap bounding-box prefilter first. */
export function nearPolyline<T extends { lat: number; lng: number }>(items: T[], path: LatLng[], meters: number): T[] {
  if (path.length === 0) return [];
  const b = boundsOf(path);
  const padLat = meters / 110540;
  const padLng = meters / (111320 * Math.cos(rad((b.minLat + b.maxLat) / 2)));
  return items.filter((it) => {
    if (it.lat < b.minLat - padLat || it.lat > b.maxLat + padLat) return false;
    if (it.lng < b.minLng - padLng || it.lng > b.maxLng + padLng) return false;
    return distanceToPolyline([it.lat, it.lng], path) <= meters;
  });
}
