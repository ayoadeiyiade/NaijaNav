import { LandmarkHit, OsmElement, pickBest } from '../lib/landmarks';
import { LatLng } from '../lib/geo';
import { Fetcher } from './providers';
import { TtlCache } from './guard';

export interface OverpassConfig {
  urls: string[];
  userAgent: string;
  timeoutMs: number;
  radius: number;
}

export const OVERPASS_DEFAULTS: OverpassConfig = {
  // Public instances share load. Set OVERPASS_URL to your own or a paid one for real traffic.
  urls: process.env.OVERPASS_URL
    ? [process.env.OVERPASS_URL]
    : ['https://overpass-api.de/api/interpreter', 'https://overpass.kumi.systems/api/interpreter'],
  userAgent: 'NaijaNav/1.0 (https://github.com/ayoadeiyiade/naijanav)',
  timeoutMs: 25000,
  radius: 70,
};

export interface QueryPoint {
  lat: number;
  lng: number;
  /** Direction of travel when arriving at the point, degrees, or null if unknown. */
  bearing: number | null;
}

const AMENITY = 'fuel|bank|place_of_worship|hospital|clinic|school|college|university|marketplace|restaurant|fast_food|pharmacy|police|bus_station';
const SHOP = 'mall|supermarket|department_store';
const TOURISM = 'hotel|guest_house';

/** One Overpass QL query for a batch of points. Named things only. */
export function buildQuery(points: { lat: number; lng: number }[], radius: number): string {
  const clauses = points
    .map((p) => {
      const a = `(around:${radius},${p.lat.toFixed(6)},${p.lng.toFixed(6)})`;
      return [
        `nwr${a}["name"]["amenity"~"^(${AMENITY})$"];`,
        `nwr${a}["name"]["shop"~"^(${SHOP})$"];`,
        `nwr${a}["name"]["tourism"~"^(${TOURISM})$"];`,
        `nwr${a}["name"]["highway"="bus_stop"];`,
        `nwr${a}["name"]["man_made"="bridge"];`,
      ].join('');
    })
    .join('');
  return `[out:json][timeout:25];(${clauses});out center tags 800;`;
}

export function parseOverpass(json: any): OsmElement[] {
  const out: OsmElement[] = [];
  for (const e of Array.isArray(json?.elements) ? json.elements : []) {
    const lat = typeof e.lat === 'number' ? e.lat : e.center?.lat;
    const lng = typeof e.lon === 'number' ? e.lon : e.center?.lon;
    if (typeof lat !== 'number' || typeof lng !== 'number' || !e.tags?.name) continue;
    out.push({ id: `${e.type || 'x'}${e.id}`, lat, lng, tags: e.tags });
  }
  return out;
}

async function runQuery(query: string, fetcher: Fetcher, cfg: OverpassConfig): Promise<OsmElement[]> {
  let lastErr: unknown;
  for (const url of cfg.urls) {
    try {
      const res = await (fetcher as any)(url, {
        method: 'POST',
        headers: { 'User-Agent': cfg.userAgent, 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
        body: `data=${encodeURIComponent(query)}`,
        signal: AbortSignal.timeout(cfg.timeoutMs),
      });
      if (!res.ok) throw new Error(`overpass ${res.status}`);
      return parseOverpass(await res.json());
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error('overpass unavailable');
}

// Landmarks barely change, so remember each point for a day. The key rounds to about 10 m.
const pointCache = new TtlCache<LandmarkHit | null>(24 * 60 * 60 * 1000, 5000);
const key = (p: QueryPoint) => `${p.lat.toFixed(4)},${p.lng.toFixed(4)},${p.bearing === null ? 'x' : Math.round(p.bearing / 15)}`;

/** Best landmark for each point, same order as the input. null where OSM has nothing useful. */
export async function findLandmarks(
  points: QueryPoint[],
  fetcher: Fetcher,
  cfg: OverpassConfig = OVERPASS_DEFAULTS,
  cache: TtlCache<LandmarkHit | null> = pointCache
): Promise<(LandmarkHit | null)[]> {
  const results: (LandmarkHit | null)[] = new Array(points.length).fill(null);
  const missing: number[] = [];
  points.forEach((p, i) => {
    const hit = cache.get(key(p));
    if (hit !== undefined) results[i] = hit;
    else missing.push(i);
  });
  if (!missing.length) return results;

  const elements = await runQuery(buildQuery(missing.map((i) => points[i]), cfg.radius), fetcher, cfg);
  for (const i of missing) {
    const p = points[i];
    const hit = pickBest([p.lat, p.lng] as LatLng, p.bearing, elements);
    results[i] = hit;
    cache.set(key(p), hit);
  }
  return results;
}
