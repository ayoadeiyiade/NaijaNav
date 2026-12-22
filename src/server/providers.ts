import { Place, RouteResult, RouteStep } from '../types';
import { LatLng, decimate, haversine } from '../lib/geo';
import { NamedPlace, nameTokens, nameMatch } from './overture';

export type Fetcher = (url: string, init?: { headers?: Record<string, string>; signal?: AbortSignal }) => Promise<{
  ok: boolean;
  status: number;
  json: () => Promise<any>;
}>;

export interface ProviderConfig {
  photonUrl: string;
  nominatimUrl: string;
  routingUrl: string;
  userAgent: string;
  timeoutMs: number;
}

export const DEFAULT_CONFIG: ProviderConfig = {
  photonUrl: process.env.PHOTON_URL || 'https://photon.komoot.io',
  nominatimUrl: process.env.NOMINATIM_URL || 'https://nominatim.openstreetmap.org',
  // The public OSRM demo server is for light use only. Point ROUTING_URL at your own OSRM
  // (or a paid host speaking the OSRM API) before real traffic.
  routingUrl: process.env.ROUTING_URL || 'https://router.project-osrm.org',
  userAgent: 'NaijaNav/1.0 (https://github.com/ayoadeiyiade/naijanav)',
  timeoutMs: 8000,
};

/** Loose box around Nigeria. Search and routing are limited to it for now. */
export const NIGERIA = { minLat: 4.0, maxLat: 14.0, minLng: 2.6, maxLng: 14.8 };

export function inNigeria(lat: number, lng: number): boolean {
  return Number.isFinite(lat) && Number.isFinite(lng) && lat >= NIGERIA.minLat && lat <= NIGERIA.maxLat && lng >= NIGERIA.minLng && lng <= NIGERIA.maxLng;
}

async function getJson(fetcher: Fetcher, url: string, cfg: ProviderConfig): Promise<any> {
  const res = await fetcher(url, {
    headers: { 'User-Agent': cfg.userAgent, Accept: 'application/json' },
    signal: AbortSignal.timeout(cfg.timeoutMs),
  });
  if (!res.ok) throw new Error(`upstream ${res.status}`);
  return res.json();
}

function uniq(parts: (string | undefined)[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const p of parts) {
    const v = (p || '').trim();
    if (v && !seen.has(v.toLowerCase())) {
      seen.add(v.toLowerCase());
      out.push(v);
    }
  }
  return out;
}

export function parsePhoton(json: any): Place[] {
  const features: any[] = Array.isArray(json?.features) ? json.features : [];
  const places: Place[] = [];
  for (const f of features) {
    const p = f?.properties || {};
    const c = f?.geometry?.coordinates;
    if (!Array.isArray(c) || c.length < 2) continue;
    const [lng, lat] = c;
    if (String(p.countrycode || '').toUpperCase() !== 'NG' || !inNigeria(lat, lng)) continue;
    const name = (p.name || p.street || '').trim();
    if (!name) continue;
    const detail = uniq([p.name ? p.street : undefined, p.district, p.city, p.county, p.state]).filter((d) => d.toLowerCase() !== name.toLowerCase()).slice(0, 3).join(', ');
    places.push({ id: `${p.osm_type || 'x'}${p.osm_id || `${lat},${lng}`}`, name, detail, lat, lng });
  }
  return places;
}

export function parseNominatim(json: any): Place[] {
  const items: any[] = Array.isArray(json) ? json : [];
  const places: Place[] = [];
  for (const it of items) {
    const lat = parseFloat(it?.lat);
    const lng = parseFloat(it?.lon);
    if (!inNigeria(lat, lng)) continue;
    const parts = String(it?.display_name || '').split(',').map((s: string) => s.trim()).filter(Boolean);
    const name = (it?.name || parts[0] || '').trim();
    if (!name) continue;
    const detail = uniq(parts.slice(1)).filter((d) => d.toLowerCase() !== 'nigeria' && d.toLowerCase() !== name.toLowerCase()).slice(0, 3).join(', ');
    places.push({ id: `${it.osm_type || 'x'}${it.osm_id || it.place_id || `${lat},${lng}`}`, name, detail, lat, lng });
  }
  return places;
}

function dedupe(places: Place[]): Place[] {
  const seen = new Set<string>();
  return places.filter((p) => {
    const k = `${p.name.toLowerCase()}|${p.lat.toFixed(3)}|${p.lng.toFixed(3)}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

/** Words for the kind code written by scripts/build-overture.py. */
const KIND_LABEL: Record<string, string> = {
  fuel: 'Filling station',
  bank: 'Bank',
  church: 'Church',
  mosque: 'Mosque',
  hospital: 'Hospital',
  hotel: 'Hotel',
  police: 'Police station',
  school: 'School',
  mall: 'Mall',
  bus: 'Bus stop',
  market: 'Market',
  pharmacy: 'Pharmacy',
  eatery: 'Eatery',
  bridge: 'Bridge',
};

/** Places from our own Overture data whose names match the query. Null when that data is not loaded. */
export type LocalSearch = ((query: string) => NamedPlace[]) | null;

/**
 * Put the most useful places first. A place whose name matches the words typed comes before one that
 * does not, and among equal matches the nearer one wins. That is what stops "Redemption Camp" from
 * resolving to a church of the same name 500 km away when the driver is in Lagos.
 */
export function rankPlaces(places: Place[], q: string, from: LatLng): Place[] {
  const qt = nameTokens(q);
  const scored = places.map((p) => ({ p, rel: nameMatch(qt, p.name), d: haversine(from, [p.lat, p.lng]) }));
  scored.sort((a, b) => b.rel - a.rel || a.d - b.d);
  return scored.map((s) => s.p);
}

/** Drop a place when one of the same name is within 400 m of an earlier one. */
function dedupeNearby(places: Place[]): Place[] {
  const kept: Place[] = [];
  for (const p of places) {
    const name = nameTokens(p.name).filter((t) => t !== 'the').join(' ');
    if (kept.some((k) => nameTokens(k.name).filter((t) => t !== 'the').join(' ') === name && haversine([k.lat, k.lng], [p.lat, p.lng]) < 400)) continue;
    kept.push(p);
  }
  return kept;
}

/**
 * Search Nigerian places. Photon first (better as-you-type), Nominatim if Photon fails or finds nothing.
 * Our own Overture names are searched too, because OpenStreetMap misses many well-known places (Redemption Camp
 * is one). Everything is ranked by how well the name matches, then by distance from the driver.
 */
export async function searchPlaces(
  q: string,
  near: LatLng | null,
  fetcher: Fetcher,
  cfg: ProviderConfig = DEFAULT_CONFIG,
  local: LocalSearch = null
): Promise<Place[]> {
  const haveNear = !!near && inNigeria(near[0], near[1]);
  const bias = haveNear ? near! : ([6.5244, 3.3792] as LatLng); // Lagos
  const photon = `${cfg.photonUrl}/api/?q=${encodeURIComponent(q)}&limit=8&lang=en&lat=${bias[0]}&lon=${bias[1]}&bbox=${NIGERIA.minLng},${NIGERIA.minLat},${NIGERIA.maxLng},${NIGERIA.maxLat}`;

  let remote: Place[] = [];
  try {
    remote = dedupe(parsePhoton(await getJson(fetcher, photon, cfg))).slice(0, 6);
  } catch {
    // fall through to Nominatim
  }
  if (!remote.length) {
    const nominatim = `${cfg.nominatimUrl}/search?format=jsonv2&q=${encodeURIComponent(q)}&countrycodes=ng&limit=6`;
    try {
      remote = dedupe(parseNominatim(await getJson(fetcher, nominatim, cfg))).slice(0, 6);
    } catch (err) {
      // Only fail the search if our own data has nothing either.
      if (!local) throw err;
    }
  }

  let ours: Place[] = [];
  if (local) {
    ours = local(q).map((h) => ({ id: h.id, name: h.name, detail: KIND_LABEL[h.kind] || '', lat: h.lat, lng: h.lng }));
  }

  // The nearest few local matches only, so a long list of same-named churches cannot push real results out.
  const ranked = rankPlaces(dedupeNearby([...remote, ...ours]), q, bias).slice(0, 7);

  // Say how far away each is when the driver's position is known, so two places with one name can be told apart.
  if (haveNear) {
    return ranked.map((p) => {
      const km = haversine(bias, [p.lat, p.lng]) / 1000;
      if (km < 2) return p;
      const away = `${km < 10 ? km.toFixed(1) : Math.round(km)} km away`;
      return { ...p, detail: p.detail ? `${p.detail}, ${away}` : away };
    });
  }
  return ranked;
}

export class NoRouteError extends Error {}

/** Convert an OSRM route response into our compact RouteResult. */
export function parseOsrm(json: any): RouteResult {
  if (json?.code === 'NoRoute' || json?.code === 'NoSegment') throw new NoRouteError('No driving route between those two places.');
  const route = json?.routes?.[0];
  if (json?.code !== 'Ok' || !route) throw new Error('bad routing response');
  const steps: RouteStep[] = [];
  for (const leg of route.legs || []) {
    for (const s of leg.steps || []) {
      const coords: any[] = s.geometry?.coordinates || [];
      const geometry = decimate(coords.map((c) => [c[1], c[0]] as LatLng), 10);
      const m = s.maneuver || {};
      const loc = m.location || coords[0];
      if (!loc) continue;
      steps.push({
        type: String(m.type || 'continue'),
        modifier: String(m.modifier || ''),
        name: String(s.name || s.ref || ''),
        distanceMeters: Number(s.distance) || 0,
        durationSeconds: Number(s.duration) || 0,
        location: [loc[1], loc[0]],
        exit: typeof m.exit === 'number' ? m.exit : undefined,
        geometry,
      });
    }
  }
  if (steps.length < 2) throw new NoRouteError('Those two places are too close together to route.');
  return { distanceMeters: Number(route.distance) || 0, durationSeconds: Number(route.duration) || 0, steps };
}

export async function fetchRoute(from: LatLng, to: LatLng, fetcher: Fetcher, cfg: ProviderConfig = DEFAULT_CONFIG): Promise<RouteResult> {
  const url = `${cfg.routingUrl}/route/v1/driving/${from[1]},${from[0]};${to[1]},${to[0]}?overview=false&geometries=geojson&steps=true&alternatives=false`;
  const res = await fetcher(url, {
    headers: { 'User-Agent': cfg.userAgent, Accept: 'application/json' },
    signal: AbortSignal.timeout(15000),
  });
  let json: any = null;
  try {
    json = await res.json();
  } catch {
    json = null;
  }
  // OSRM answers a "no route" with HTTP 400 and a JSON body, so read the body before judging the status.
  if (!res.ok && json?.code !== 'NoRoute' && json?.code !== 'NoSegment') throw new Error(`routing upstream ${res.status}`);
  return parseOsrm(json);
}
