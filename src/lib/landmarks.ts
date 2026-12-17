import { Landmark } from '../types';
import { LatLng, haversine } from './geo';

export type LandmarkKind = Landmark['category'];

export interface LandmarkHit {
  id: string;
  name: string;
  kind: LandmarkKind;
  /** How a driver would say it, for example "NNPC filling station". */
  label: string;
  side: 'left' | 'right' | '';
  distanceMeters: number;
  lat: number;
  lng: number;
}

export interface OsmElement {
  id: string;
  lat: number;
  lng: number;
  tags: Record<string, string>;
}

interface KindRule {
  kind: LandmarkKind;
  noun: string;
  /** Higher is a better thing to point at. Bus stops and fuel stations are how Lagos gives directions. */
  score: number;
  match: (t: Record<string, string>) => boolean;
}

const RULES: KindRule[] = [
  { kind: 'bus_stop', noun: 'bus stop', score: 6, match: (t) => t.highway === 'bus_stop' || t.amenity === 'bus_station' },
  { kind: 'filling_station', noun: 'filling station', score: 6, match: (t) => t.amenity === 'fuel' },
  { kind: 'bridge', noun: 'bridge', score: 5, match: (t) => t.man_made === 'bridge' },
  { kind: 'bank', noun: 'bank', score: 5, match: (t) => t.amenity === 'bank' },
  { kind: 'church_mosque', noun: '', score: 5, match: (t) => t.amenity === 'place_of_worship' },
  { kind: 'mall', noun: '', score: 5, match: (t) => ['mall', 'supermarket', 'department_store'].includes(t.shop) },
  { kind: 'market', noun: 'market', score: 5, match: (t) => t.amenity === 'marketplace' },
  { kind: 'hospital', noun: 'hospital', score: 4, match: (t) => t.amenity === 'hospital' || t.amenity === 'clinic' },
  { kind: 'hotel', noun: 'hotel', score: 4, match: (t) => t.tourism === 'hotel' || t.tourism === 'guest_house' },
  { kind: 'police', noun: 'police station', score: 4, match: (t) => t.amenity === 'police' },
  { kind: 'school', noun: 'school', score: 3, match: (t) => ['school', 'college', 'university'].includes(t.amenity) },
  { kind: 'eatery', noun: '', score: 2, match: (t) => ['restaurant', 'fast_food'].includes(t.amenity) },
  { kind: 'eatery', noun: 'pharmacy', score: 2, match: (t) => t.amenity === 'pharmacy' },
];

const GENERIC = new Set(['bank', 'church', 'mosque', 'school', 'hospital', 'market', 'hotel', 'filling station', 'fuel', 'bus stop', 'restaurant', 'pharmacy', 'bridge', 'police station', 'police']);

export function classify(tags: Record<string, string>): { kind: LandmarkKind; noun: string; score: number } | null {
  const name = (tags.name || '').trim();
  if (name.length < 3 || GENERIC.has(name.toLowerCase())) return null;
  for (const r of RULES) {
    if (r.match(tags)) {
      let noun = r.noun;
      if (r.kind === 'church_mosque') noun = tags.religion === 'muslim' ? 'mosque' : 'church';
      if (r.kind === 'mall') noun = tags.shop === 'supermarket' ? 'supermarket' : '';
      return { kind: r.kind, noun, score: r.score };
    }
  }
  return null;
}

/** "NNPC" + "filling station" becomes "NNPC filling station"; a name that already says it is left alone. */
export function labelFor(name: string, noun: string): string {
  const n = name.trim();
  if (!noun) return n;
  const words = noun.toLowerCase().split(' ');
  const lower = n.toLowerCase();
  const alreadySays = words.every((w) => lower.includes(w)) || (noun === 'filling station' && /\b(station|filling|petrol|fuel)\b/.test(lower)) || (noun === 'church' && /\b(church|cathedral|chapel|parish|assembly|ministry|ministries)\b/.test(lower)) || (noun === 'mosque' && /\b(mosque|masjid|jamat)\b/.test(lower)) || (noun === 'school' && /\b(school|schools|college|university|academy|institute|centre|center|nursery|primary|secondary|polytechnic|campus)\b/.test(lower)) || (noun === 'hotel' && /\b(hotel|hotels|inn|suites|lodge|resort|guest\s?house)\b/.test(lower)) || (noun === 'hospital' && /\b(hospital|clinic|medical|health|maternity)\b/.test(lower));
  return alreadySays ? n : `${n} ${noun}`;
}

/** Compass bearing in degrees (0 = north, 90 = east) from a to b. */
export function bearingBetween(a: LatLng, b: LatLng): number {
  const rad = (d: number) => (d * Math.PI) / 180;
  const y = Math.sin(rad(b[1] - a[1])) * Math.cos(rad(b[0]));
  const x = Math.cos(rad(a[0])) * Math.sin(rad(b[0])) - Math.sin(rad(a[0])) * Math.cos(rad(b[0])) * Math.cos(rad(b[1] - a[1]));
  return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
}

/**
 * Bearing the driver is travelling in as they arrive at the end of `geometry`.
 * Uses a point at least `minBack` metres back so a tiny last segment does not give a noisy heading.
 */
export function approachBearing(geometry: LatLng[], minBack = 12): number | null {
  if (geometry.length < 2) return null;
  const end = geometry[geometry.length - 1];
  for (let i = geometry.length - 2; i >= 0; i--) {
    if (haversine(geometry[i], end) >= minBack || i === 0) {
      if (geometry[i][0] === end[0] && geometry[i][1] === end[1]) return null;
      return bearingBetween(geometry[i], end);
    }
  }
  return null;
}

/** Which side of the direction of travel a place is on. Empty when it is too close to the line to say. */
export function sideOf(from: LatLng, bearingDeg: number, place: LatLng): 'left' | 'right' | '' {
  const kx = Math.cos((from[0] * Math.PI) / 180);
  const dx = (place[1] - from[1]) * kx; // east
  const dy = place[0] - from[0]; // north
  const hx = Math.sin((bearingDeg * Math.PI) / 180);
  const hy = Math.cos((bearingDeg * Math.PI) / 180);
  const cross = hx * dy - hy * dx; // positive means the place is to the left
  const dist = Math.hypot(dx, dy) * 111320;
  if (dist < 8) return '';
  const lateral = Math.abs(cross) * 111320;
  if (lateral < 6) return '';
  return cross > 0 ? 'left' : 'right';
}

export const MAX_RADIUS_METERS = 70;

const SOURCE_BONUS: Record<string, number> = { community: 1.5, overture: -0.5 };

const isOwnId = (id: string) => id.startsWith('ovt-') || id.startsWith('cmty-');

/**
 * Pick the best landmark for one maneuver from the nearby OSM elements.
 * Score is the kind's value minus distance, so a bank right at the corner beats a
 * filling station 60 m down the road, but a bus stop at the corner beats both.
 */
export function pickBest(point: LatLng, bearing: number | null, elements: OsmElement[]): LandmarkHit | null {
  let best: { hit: LandmarkHit; rank: number } | null = null;
  for (const el of elements) {
    const c = classify(el.tags);
    if (!c) continue;
    const d = haversine(point, [el.lat, el.lng]);
    if (d > MAX_RADIUS_METERS) continue;
    // Drivers' confirmed landmarks beat everything; Overture places are scraped listings, so OSM wins a tie.
    const rank = c.score - d / 20 + (SOURCE_BONUS[el.tags.source] ?? 0);
    if (!best || rank > best.rank) {
      best = {
        rank,
        hit: {
          id: isOwnId(el.id) ? el.id : `osm-${el.id}`,
          name: el.tags.name.trim(),
          kind: c.kind,
          label: labelFor(el.tags.name, c.noun),
          side: bearing === null ? '' : sideOf(point, bearing, [el.lat, el.lng]),
          distanceMeters: Math.round(d),
          lat: el.lat,
          lng: el.lng,
        },
      };
    }
  }
  return best ? best.hit : null;
}

/** Turn a hit into a map-ready Landmark so it shows up as a pin and in the phrase bank. */
export function hitToLandmark(hit: LandmarkHit, tripId: string, pidginCue: string): Landmark {
  return {
    id: hit.id,
    name: hit.label,
    category: hit.kind,
    corridorId: tripId,
    lat: hit.lat,
    lng: hit.lng,
    description: `${hit.label}, from ${hit.id.startsWith('cmty-') ? 'drivers on NaijaNav' : hit.id.startsWith('ovt-') ? 'Overture Maps' : 'OpenStreetMap'}.`,
    localPhraseCue: pidginCue,
  };
}
