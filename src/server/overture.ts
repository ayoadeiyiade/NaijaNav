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

export interface OvertureLookup {
  readonly size: number;
  near(lat: number, lng: number, radiusMeters: number): OsmElement[];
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
