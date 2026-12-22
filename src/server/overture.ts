import { readFileSync, existsSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import path from 'node:path';
import { OsmElement } from '../lib/landmarks';

/** One place: [name, lat, lng, kind, confidence], plus an optional id of its own (driver-added landmarks). */
export type OvertureRow = [string, number, number, string, number, string?];

export interface IndexOptions {
  /** Prefix of element ids, so a hit can be traced to its source. */
  prefix: string;
  /** Written to tags.source, which the ranking and credits read. */
  source: string;
}

/** Kind codes written by scripts/build-overture.py, as the OSM-style tags the landmark classifier reads. */
export const KIND_TAGS: Record<string, Record<string, string>> = {
  fuel: { amenity: 'fuel' },
  bank: { amenity: 'bank' },
  church: { amenity: 'place_of_worship', religion: 'christian' },
  mosque: { amenity: 'place_of_worship', religion: 'muslim' },
  hospital: { amenity: 'hospital' },
  hotel: { tourism: 'hotel' },
  police: { amenity: 'police' },
  school: { amenity: 'school' },
  mall: { shop: 'mall' },
  bus: { amenity: 'bus_station' },
  market: { amenity: 'marketplace' },
  pharmacy: { amenity: 'pharmacy' },
  eatery: { amenity: 'restaurant' },
  bridge: { man_made: 'bridge' },
};

const CELL = 0.005; // degrees, about 550 m

/** A place found by name, for the trip planner's search box. */
export interface NamedPlace {
  id: string;
  name: string;
  kind: string;
  lat: number;
  lng: number;
}

export interface OvertureLookup {
  readonly size: number;
  near(lat: number, lng: number, radiusMeters: number): OsmElement[];
  /** Places whose name matches every word of the query (each word as the start of a name word). Optional so test doubles can omit it. */
  searchByName?(query: string, limit?: number): NamedPlace[];
}

const STOP_WORDS = new Set(['the', 'of', 'and']);

/** Lowercase words with accents and punctuation removed, so "St. Mary's" and "st marys" match. */
export function nameTokens(text: string): string[] {
  return text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(' ')
    .filter(Boolean);
}

/** How well a place name answers a query: 3 same words, 2 every query word is a word of the name, 1 only as the start of longer words, 0 no match. */
export function nameMatch(queryTokens: string[], name: string): number {
  if (!queryTokens.length) return 0;
  const nt = nameTokens(name);
  const ok = queryTokens.every((q) => nt.some((t) => t.startsWith(q)));
  if (!ok) return 0;
  const core = (a: string[]) => a.filter((t) => !STOP_WORDS.has(t));
  const a = core(nt);
  const b = core(queryTokens);
  if (a.length === b.length && a.every((t, i) => t === b[i])) return 3;
  return queryTokens.every((q) => nt.includes(q)) ? 2 : 1;
}

/** In-memory grid over the Overture places. Building it from 44k rows takes a few milliseconds. */
export class OvertureIndex implements OvertureLookup {
  private cells = new Map<string, number[]>();
  constructor(private rows: OvertureRow[], private opts: IndexOptions = { prefix: 'ovt', source: 'overture' }) {
    rows.forEach((r, i) => {
      const k = this.key(r[1], r[2]);
      const list = this.cells.get(k);
      if (list) list.push(i);
      else this.cells.set(k, [i]);
    });
  }

  get size(): number {
    return this.rows.length;
  }

  private key(lat: number, lng: number): string {
    return `${Math.floor(lat / CELL)}:${Math.floor(lng / CELL)}`;
  }

  searchByName(query: string, limit = 40): NamedPlace[] {
    const q = nameTokens(query).filter((t) => !STOP_WORDS.has(t));
    if (!q.length || q.join('').length < 3) return [];
    const hits: (NamedPlace & { score: number; conf: number })[] = [];
    this.rows.forEach((r, idx) => {
      const score = nameMatch(q, r[0]);
      if (!score) return;
      hits.push({ id: `${this.opts.prefix}-s${r[5] ?? idx}`, name: r[0], kind: r[3], lat: r[1], lng: r[2], score, conf: r[4] });
    });
    // Sorting by distance happens in the caller, which knows where the driver is. Keep the best name matches.
    hits.sort((a, b) => b.score - a.score || b.conf - a.conf);
    return hits.slice(0, limit).map(({ score: _s, conf: _c, ...rest }) => rest);
  }

  near(lat: number, lng: number, radiusMeters: number): OsmElement[] {
    const out: OsmElement[] = [];
    const ci = Math.floor(lat / CELL);
    const cj = Math.floor(lng / CELL);
    const kx = Math.cos((lat * Math.PI) / 180);
    for (let i = ci - 1; i <= ci + 1; i++) {
      for (let j = cj - 1; j <= cj + 1; j++) {
        for (const idx of this.cells.get(`${i}:${j}`) || []) {
          const [name, rlat, rlng, kind, conf, own] = this.rows[idx];
          const dy = (rlat - lat) * 111320;
          const dx = (rlng - lng) * 111320 * kx;
          if (Math.hypot(dx, dy) > radiusMeters) continue;
          const tags = KIND_TAGS[kind];
          if (!tags) continue;
          out.push({ id: `${this.opts.prefix}-${own ?? idx}`, lat: rlat, lng: rlng, tags: { ...tags, name, source: this.opts.source, confidence: String(conf) } });
        }
      }
    }
    return out;
  }
}

export function loadOvertureFile(file: string): OvertureIndex | null {
  try {
    if (!existsSync(file)) return null;
    const json = JSON.parse(gunzipSync(readFileSync(file)).toString('utf8'));
    if (!Array.isArray(json.rows)) return null;
    return new OvertureIndex(json.rows as OvertureRow[]);
  } catch (err) {
    console.error('Could not load Overture places:', err);
    return null;
  }
}

let shared: OvertureIndex | null | undefined;

/** The shared index, loaded on first use. Null when the data file is missing, and the engine then runs on OpenStreetMap alone. */
export function getOverture(): OvertureLookup | null {
  if (shared === undefined) {
    shared = loadOvertureFile(process.env.OVERTURE_FILE || path.join(process.cwd(), 'data', 'overture-ng.json.gz'));
    console.log(shared ? `Overture places loaded: ${shared.size}` : 'Overture places not loaded, using OpenStreetMap only');
  }
  return shared;
}
