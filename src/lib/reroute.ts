import { Place, RouteCorridor, RouteResult } from '../types';
import { LandmarkHit } from './landmarks';
import { maneuverPoints, routeToCorridor } from './trip';

/**
 * A new route from where the driver is now to the same destination.
 * The road comes back first so the driver is not left waiting; landmark cues are filled in after, in
 * the same batches the trip planner uses, and each improved corridor is handed to `onCorridor`.
 */
export async function rerouteFrom(
  from: Place,
  to: Place,
  id: string,
  onCorridor: (c: RouteCorridor) => void,
  signal?: AbortSignal
): Promise<RouteCorridor> {
  const res = await fetch(`/api/route?from=${from.lat},${from.lng}&to=${to.lat},${to.lng}`, { signal });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.success) throw new Error(data.message || 'Could not get a new route.');
  const route: RouteResult = data.route;
  const first = routeToCorridor(route, from, to, id);
  onCorridor(first);

  // Landmarks are a bonus. Failing here leaves the plain road cues in place.
  void (async () => {
    const points = maneuverPoints(route);
    if (!points.length) return;
    const merged: (LandmarkHit | null)[] = new Array(route.steps.length).fill(null);
    try {
      for (let i = 0; i < points.length; i += 30) {
        const batch = points.slice(i, i + 30);
        const r = await fetch('/api/route-landmarks', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ points: batch.map((p) => ({ lat: p.lat, lng: p.lng, bearing: p.bearing })) }),
          signal,
        });
        const body = await r.json().catch(() => ({}));
        if (!r.ok || !body.success) return;
        batch.forEach((p, k) => {
          merged[p.stepIndex] = body.landmarks[k] || null;
        });
        onCorridor(routeToCorridor(route, from, to, id, merged.slice()));
      }
    } catch {
      /* aborted or offline: keep what we have */
    }
  })();

  return first;
}
