import { LandmarkHit, OsmElement, pickBest } from '../lib/landmarks';
import { LatLng } from '../lib/geo';
import { Fetcher } from './providers';
import { TtlCache } from './guard';
import { OvertureLookup, getOverture } from './overture';
import { getCommunity } from './community';

export interface OverpassConfig {
  urls: string[];
  userAgent: string;
  timeoutMs: number;
  radius: number;
  /** Wait this long for a mirror before also asking the next one. The first good answer wins. */
  hedgeMs: number;
  /** After a mirror fails, skip it for this long. */
  coolOffMs: number;
}

export const OVERPASS_DEFAULTS: OverpassConfig = {
  // Public instances share load. Set OVERPASS_URL to your own or a paid one for real traffic.
  urls: process.env.OVERPASS_URL
    ? [process.env.OVERPASS_URL]
    : [
        'https://overpass-api.de/api/interpreter',
        'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
        'https://overpass.private.coffee/api/interpreter',
        'https://overpass.kumi.systems/api/interpreter',
      ],
  userAgent: 'NaijaNav/1.0 (https://github.com/ayoadeiyiade/naijanav)',
  timeoutMs: 25000,
  radius: 70,
  hedgeMs: 3500,
  coolOffMs: 60_000,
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

const coolUntil = new Map<string, number>();

async function askMirror(url: string, query: string, fetcher: Fetcher, cfg: OverpassConfig, signal: AbortSignal): Promise<OsmElement[]> {
  const res = await (fetcher as any)(url, {
    method: 'POST',
    headers: { 'User-Agent': cfg.userAgent, 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: `data=${encodeURIComponent(query)}`,
    signal: AbortSignal.any([signal, AbortSignal.timeout(cfg.timeoutMs)]),
  });
  if (!res.ok) throw new Error(`overpass ${res.status}`);
  // Public mirrors sometimes answer 200 with an XML error page (database down, out of memory).
  // res.json() throws on that, which counts as a failed mirror.
  const json = await res.json();
  if (!Array.isArray(json?.elements)) throw new Error('overpass gave no elements');
  return parseOverpass(json);
}

/**
 * Ask the mirrors one after another, but do not wait for a slow one: if a mirror has not answered
 * after hedgeMs, ask the next as well. First valid answer wins. Mirrors that just failed are skipped
 * for a minute, unless every mirror is cooling off.
 */
async function runQuery(query: string, fetcher: Fetcher, cfg: OverpassConfig): Promise<OsmElement[]> {
  const now = Date.now();
  let urls = cfg.urls.filter((u) => (coolUntil.get(u) || 0) <= now);
  if (urls.length === 0) urls = cfg.urls;

  return new Promise<OsmElement[]>((resolve, reject) => {
    const ctrl = new AbortController();
    let next = 0;
    let pending = 0;
    let done = false;
    let lastErr: unknown;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const finish = (fn: () => void) => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      ctrl.abort();
      fn();
    };

    const launch = () => {
      if (done || next >= urls.length) return;
      const url = urls[next++];
      pending++;
      askMirror(url, query, fetcher, cfg, ctrl.signal)
        .then((els) => finish(() => resolve(els)))
        .catch((e) => {
          if (done) return;
          lastErr = e;
          coolUntil.set(url, Date.now() + cfg.coolOffMs);
          pending--;
          if (next < urls.length) launch();
          else if (pending === 0) finish(() => reject(lastErr instanceof Error ? lastErr : new Error('overpass unavailable')));
        });
      if (next < urls.length) {
        timer = setTimeout(launch, cfg.hedgeMs);
      }
    };

    launch();
  });
}

export function resetMirrorCoolOff(): void {
  coolUntil.clear();
}

// Landmarks barely change, so remember each point for six hours. The key rounds to about 10 m.
const pointCache = new TtlCache<LandmarkHit | null>(6 * 60 * 60 * 1000, 5000);
/** Forget remembered answers, for when the set of driver landmarks changes. */
export function clearLandmarkCache(): void {
  pointCache.clear();
}
const key = (p: QueryPoint) => `${p.lat.toFixed(4)},${p.lng.toFixed(4)},${p.bearing === null ? 'x' : Math.round(p.bearing / 15)}`;

/** Best landmark for each point, same order as the input. null where OSM has nothing useful. */
export async function findLandmarks(
  points: QueryPoint[],
  fetcher: Fetcher,
  cfg: OverpassConfig = OVERPASS_DEFAULTS,
  cache: TtlCache<LandmarkHit | null> = pointCache,
  overture: OvertureLookup | null = getOverture(),
  community: OvertureLookup | null = getCommunity()
): Promise<(LandmarkHit | null)[]> {
  const results: (LandmarkHit | null)[] = new Array(points.length).fill(null);
  const missing: number[] = [];
  points.forEach((p, i) => {
    const hit = cache.get(key(p));
    if (hit !== undefined) results[i] = hit;
    else missing.push(i);
  });
  if (!missing.length) return results;

  // Overture places are local and instant. OpenStreetMap adds bus stops and anything newer, but its
  // public servers are flaky, so with Overture loaded we wait less for them and carry on without.
  let osm: OsmElement[] = [];
  let osmFailed = false;
  try {
    const wait = overture || community ? { ...cfg, timeoutMs: Math.min(cfg.timeoutMs, 8000) } : cfg;
    osm = await runQuery(buildQuery(missing.map((i) => points[i]), cfg.radius), fetcher, wait);
  } catch (err) {
    if (!overture && !community) throw err;
    osmFailed = true;
  }
  for (const i of missing) {
    const p = points[i];
    const local = [...(overture ? overture.near(p.lat, p.lng, cfg.radius) : []), ...(community ? community.near(p.lat, p.lng, cfg.radius) : [])];
    const hit = pickBest([p.lat, p.lng] as LatLng, p.bearing, [...osm, ...local]);
    results[i] = hit;
    // After an OpenStreetMap failure the answer is partial, so do not remember it.
    if (!osmFailed) cache.set(key(p), hit);
  }
  return results;
}
