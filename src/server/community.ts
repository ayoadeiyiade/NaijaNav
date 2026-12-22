import crypto from 'node:crypto';
import { Pool } from 'pg';
import { haversine } from '../lib/geo';
import { classify } from '../lib/landmarks';
import { inNigeria } from './providers';
import { KIND_TAGS, OvertureIndex, OvertureLookup, OvertureRow } from './overture';

/**
 * Landmarks added by drivers. A driver marks a place where they stand, other drivers who pass it
 * confirm or say it is gone. Only confirmed landmarks reach the voice cues.
 */

export const COMMUNITY_KINDS = Object.keys(KIND_TAGS);
export type Vote = 'confirm' | 'gone';
export type Status = 'pending' | 'confirmed' | 'hidden';

export interface StoredLandmark {
  id: string;
  name: string;
  kind: string;
  lat: number;
  lng: number;
  createdBy: string;
  createdAt: number;
  confirms: number;
  gone: number;
}

export interface CommunityLandmark {
  id: string;
  name: string;
  kind: string;
  lat: number;
  lng: number;
  createdAt: number;
  confirms: number;
  gone: number;
  status: Status;
  mine: boolean;
  myVote: Vote | null;
}

export interface Box {
  minLat: number;
  maxLat: number;
  minLng: number;
  maxLng: number;
}

export interface CommunityStore {
  init(): Promise<void>;
  insert(l: Omit<StoredLandmark, 'confirms' | 'gone'>): Promise<void>;
  get(id: string): Promise<StoredLandmark | null>;
  inBox(box: Box): Promise<StoredLandmark[]>;
  vote(id: string, device: string, vote: Vote): Promise<void>;
  myVotes(device: string): Promise<Record<string, Vote>>;
  /** Everything not hidden, for the engine's cache. */
  all(): Promise<StoredLandmark[]>;
}

export class CommunityError extends Error {
  constructor(public code: string, message: string, public httpStatus = 400) {
    super(message);
  }
}

export const statusOf = (l: { confirms: number; gone: number }): Status => {
  if (l.gone - l.confirms >= 2) return 'hidden';
  if (l.confirms >= 2 && l.confirms - l.gone >= 1) return 'confirmed';
  return 'pending';
};

const MERGE_RADIUS_M = 40;
const VOTE_RADIUS_M = 300;
const MAX_BOX_DEGREES = 0.3;

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');

/** Clean what a driver typed. Returns null when it should be refused. */
export function cleanName(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const name = raw.replace(/[\u0000-\u001f\u007f<>]/g, ' ').replace(/\s+/g, ' ').trim();
  if (name.length < 3 || name.length > 60) return null;
  if (/https?:|www\.|@|\.(com|ng|net|org)\b/i.test(name)) return null;
  if (name.replace(/\D/g, '').length >= 7) return null; // phone numbers
  return name;
}

export class CommunityService {
  constructor(private store: CommunityStore, private opts: { salt?: string; now?: () => number } = {}) {}

  private now() {
    return (this.opts.now || Date.now)();
  }

  /** The server never stores the raw device id the browser makes up. */
  hashDevice(raw: unknown): string {
    if (typeof raw !== 'string' || !/^[A-Za-z0-9_-]{16,64}$/.test(raw)) {
      throw new CommunityError('bad_device', 'Missing or invalid device id.');
    }
    return crypto.createHash('sha256').update(`${this.opts.salt || 'naijanav-community'}:${raw}`).digest('hex').slice(0, 32);
  }

  private view(l: StoredLandmark, device: string | null, votes: Record<string, Vote>): CommunityLandmark {
    return {
      id: l.id,
      name: l.name,
      kind: l.kind,
      lat: l.lat,
      lng: l.lng,
      createdAt: l.createdAt,
      confirms: l.confirms,
      gone: l.gone,
      status: statusOf(l),
      mine: device !== null && l.createdBy === device,
      myVote: votes[l.id] || null,
    };
  }

  async add(input: { deviceId: unknown; name: unknown; kind: unknown; lat: unknown; lng: unknown }): Promise<{ landmark: CommunityLandmark; merged: boolean }> {
    const device = this.hashDevice(input.deviceId);
    const name = cleanName(input.name);
    if (!name) throw new CommunityError('bad_name', 'Give the place name people know it by, 3 to 60 letters, with no links or phone numbers.');
    const kind = String(input.kind);
    if (!COMMUNITY_KINDS.includes(kind)) throw new CommunityError('bad_kind', 'Pick what kind of place it is.');
    const lat = Number(input.lat);
    const lng = Number(input.lng);
    if (!inNigeria(lat, lng)) throw new CommunityError('bad_point', 'The location must be inside Nigeria.');
    // A name like "bank" or "church" alone is no use as a landmark.
    if (!classify({ ...KIND_TAGS[kind], name })) throw new CommunityError('generic_name', 'Use the name people know it by, such as Zenith Bank or Ojuelegba Bus Stop.');

    const span = 0.0006; // about 65 m
    const nearby = await this.store.inBox({ minLat: lat - span, maxLat: lat + span, minLng: lng - span, maxLng: lng + span });
    const twin = nearby.find((n) => {
      if (n.kind !== kind || haversine([n.lat, n.lng], [lat, lng]) > MERGE_RADIUS_M) return false;
      const a = norm(n.name);
      const b = norm(name);
      return a === b || (a.length >= 4 && b.length >= 4 && (a.includes(b) || b.includes(a)));
    });
    if (twin) {
      await this.store.vote(twin.id, device, 'confirm');
      const fresh = (await this.store.get(twin.id)) as StoredLandmark;
      return { landmark: this.view(fresh, device, { [twin.id]: 'confirm' }), merged: true };
    }

    const id = crypto.randomBytes(8).toString('hex');
    await this.store.insert({ id, name, kind, lat, lng, createdBy: device, createdAt: this.now() });
    await this.store.vote(id, device, 'confirm');
    const fresh = (await this.store.get(id)) as StoredLandmark;
    return { landmark: this.view(fresh, device, { [id]: 'confirm' }), merged: false };
  }

  async vote(input: { deviceId: unknown; id: unknown; vote: unknown; lat: unknown; lng: unknown }): Promise<CommunityLandmark> {
    const device = this.hashDevice(input.deviceId);
    if (input.vote !== 'confirm' && input.vote !== 'gone') throw new CommunityError('bad_vote', 'Vote must be confirm or gone.');
    const l = await this.store.get(String(input.id));
    if (!l) throw new CommunityError('not_found', 'That landmark does not exist.', 404);
    const lat = Number(input.lat);
    const lng = Number(input.lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) throw new CommunityError('need_location', 'Your location is needed to vote.');
    if (haversine([l.lat, l.lng], [lat, lng]) > VOTE_RADIUS_M) {
      throw new CommunityError('too_far', 'You need to be within 300 metres of a landmark to confirm it or say it is gone.', 403);
    }
    await this.store.vote(l.id, device, input.vote);
    const fresh = (await this.store.get(l.id)) as StoredLandmark;
    return this.view(fresh, device, { [l.id]: input.vote });
  }

  async list(box: Box, deviceId?: unknown): Promise<CommunityLandmark[]> {
    if (!(box.maxLat > box.minLat) || !(box.maxLng > box.minLng) || box.maxLat - box.minLat > MAX_BOX_DEGREES || box.maxLng - box.minLng > MAX_BOX_DEGREES) {
      throw new CommunityError('bad_box', `Ask for an area no bigger than ${MAX_BOX_DEGREES} degrees on a side.`);
    }
    let device: string | null = null;
    try {
      device = deviceId ? this.hashDevice(deviceId) : null;
    } catch {
      device = null;
    }
    const [rows, votes] = await Promise.all([this.store.inBox(box), device ? this.store.myVotes(device) : Promise.resolve({} as Record<string, Vote>)]);
    return rows
      .map((r) => this.view(r, device, votes))
      // Pending ones stay visible so a second driver passing by can confirm them. Only confirmed ones feed voice cues.
      .filter((l) => l.status !== 'hidden');
  }
}

/** Confirmed landmarks held in memory so a cue lookup never waits on the database. */
export class CommunityCache implements OvertureLookup {
  private index = new OvertureIndex([], { prefix: 'cmty', source: 'community' });
  private signature = '';
  constructor(private store: CommunityStore, private onChange: () => void = () => {}) {}

  get size() {
    return this.index.size;
  }

  async refresh(): Promise<void> {
    try {
      const rows: OvertureRow[] = (await this.store.all()).filter((l) => statusOf(l) === 'confirmed').map((l) => [l.name, l.lat, l.lng, l.kind, 1, l.id]);
      this.index = new OvertureIndex(rows, { prefix: 'cmty', source: 'community' });
      const sig = rows.map((r) => r[5]).sort().join(',');
      if (sig !== this.signature) {
        this.signature = sig;
        this.onChange(); // answers remembered for six hours may now be out of date
      }
    } catch (err) {
      console.error('Community cache refresh failed, keeping the old one:', err);
    }
  }

  near(lat: number, lng: number, radiusMeters: number) {
    return this.index.near(lat, lng, radiusMeters);
  }
}

export class MemoryStore implements CommunityStore {
  private rows = new Map<string, Omit<StoredLandmark, 'confirms' | 'gone'>>();
  private votes = new Map<string, Map<string, Vote>>();

  async init() {}

  private withCounts(id: string): StoredLandmark | null {
    const r = this.rows.get(id);
    if (!r) return null;
    let confirms = 0;
    let gone = 0;
    for (const v of this.votes.get(id)?.values() || []) v === 'confirm' ? confirms++ : gone++;
    return { ...r, confirms, gone };
  }

  async insert(l: Omit<StoredLandmark, 'confirms' | 'gone'>) {
    this.rows.set(l.id, l);
  }
  async get(id: string) {
    return this.withCounts(id);
  }
  async inBox(b: Box) {
    return [...this.rows.keys()]
      .map((id) => this.withCounts(id) as StoredLandmark)
      .filter((l) => l.lat >= b.minLat && l.lat <= b.maxLat && l.lng >= b.minLng && l.lng <= b.maxLng);
  }
  async vote(id: string, device: string, vote: Vote) {
    if (!this.votes.has(id)) this.votes.set(id, new Map());
    this.votes.get(id)!.set(device, vote);
  }
  async myVotes(device: string) {
    const out: Record<string, Vote> = {};
    for (const [id, m] of this.votes) {
      const v = m.get(device);
      if (v) out[id] = v;
    }
    return out;
  }
  async all() {
    return [...this.rows.keys()].map((id) => this.withCounts(id) as StoredLandmark);
  }
}

const SELECT = `SELECT l.id, l.name, l.kind, l.lat, l.lng, l.created_by, l.created_at,
  COALESCE(SUM(CASE WHEN v.vote = 'confirm' THEN 1 ELSE 0 END), 0) AS confirms,
  COALESCE(SUM(CASE WHEN v.vote = 'gone' THEN 1 ELSE 0 END), 0) AS gone
  FROM community_landmarks l LEFT JOIN community_votes v ON v.landmark_id = l.id`;

const toStored = (r: any): StoredLandmark => ({
  id: r.id,
  name: r.name,
  kind: r.kind,
  lat: Number(r.lat),
  lng: Number(r.lng),
  createdBy: r.created_by,
  createdAt: Number(r.created_at),
  confirms: Number(r.confirms),
  gone: Number(r.gone),
});

/** Anything with a pg-style query method, so tests can hand in an in-memory Postgres. */
export interface Queryable {
  query(text: string, params?: any[]): Promise<{ rows: any[] }>;
}

export class PgStore implements CommunityStore {
  constructor(private db: Queryable) {}

  async init() {
    await this.db.query(`CREATE TABLE IF NOT EXISTS community_landmarks (
      id text PRIMARY KEY, name text NOT NULL, kind text NOT NULL,
      lat double precision NOT NULL, lng double precision NOT NULL,
      created_by text NOT NULL, created_at bigint NOT NULL)`);
    await this.db.query('CREATE INDEX IF NOT EXISTS community_landmarks_pos ON community_landmarks (lat, lng)');
    await this.db.query(`CREATE TABLE IF NOT EXISTS community_votes (
      landmark_id text NOT NULL, device text NOT NULL, vote text NOT NULL, created_at bigint NOT NULL,
      PRIMARY KEY (landmark_id, device))`);
  }
  async insert(l: Omit<StoredLandmark, 'confirms' | 'gone'>) {
    await this.db.query('INSERT INTO community_landmarks (id, name, kind, lat, lng, created_by, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7)', [
      l.id, l.name, l.kind, l.lat, l.lng, l.createdBy, l.createdAt,
    ]);
  }
  async get(id: string) {
    const r = await this.db.query(`${SELECT} WHERE l.id = $1 GROUP BY l.id, l.name, l.kind, l.lat, l.lng, l.created_by, l.created_at`, [id]);
    return r.rows[0] ? toStored(r.rows[0]) : null;
  }
  async inBox(b: Box) {
    const r = await this.db.query(
      `${SELECT} WHERE l.lat >= $1 AND l.lat <= $2 AND l.lng >= $3 AND l.lng <= $4 GROUP BY l.id, l.name, l.kind, l.lat, l.lng, l.created_by, l.created_at`,
      [b.minLat, b.maxLat, b.minLng, b.maxLng]
    );
    return r.rows.map(toStored);
  }
  async vote(id: string, device: string, vote: Vote) {
    await this.db.query(
      `INSERT INTO community_votes (landmark_id, device, vote, created_at) VALUES ($1,$2,$3,$4)
       ON CONFLICT (landmark_id, device) DO UPDATE SET vote = EXCLUDED.vote, created_at = EXCLUDED.created_at`,
      [id, device, vote, Date.now()]
    );
  }
  async myVotes(device: string) {
    const r = await this.db.query('SELECT landmark_id, vote FROM community_votes WHERE device = $1', [device]);
    const out: Record<string, Vote> = {};
    for (const row of r.rows) out[row.landmark_id] = row.vote;
    return out;
  }
  async all() {
    const r = await this.db.query(`${SELECT} GROUP BY l.id, l.name, l.kind, l.lat, l.lng, l.created_by, l.created_at`);
    return r.rows.map(toStored);
  }
}

export interface Community {
  backend: 'postgres' | 'memory';
  service: CommunityService;
  cache: CommunityCache;
}

let shared: Community | null = null;

export function getCommunity(): OvertureLookup | null {
  return shared ? shared.cache : null;
}

/**
 * Neon's copy button adds channel_binding=require, which some pg versions reject, and sslmode=require, which pg
 * already treats as verify-full and warns about on every start. Say verify-full outright. Same behaviour, no warning.
 */
export function cleanDatabaseUrl(raw: string): string {
  try {
    const u = new URL(raw);
    u.searchParams.delete('channel_binding');
    if (u.searchParams.get('sslmode') === 'require') u.searchParams.set('sslmode', 'verify-full');
    return u.toString();
  } catch {
    return raw;
  }
}

/** Postgres when DATABASE_URL is set. In development, or with COMMUNITY_MEMORY=1, a throwaway in-memory store. Otherwise off. */
export async function startCommunity(env: NodeJS.ProcessEnv = process.env, onChange: () => void = () => {}): Promise<Community | null> {
  let store: CommunityStore;
  let backend: Community['backend'];
  if (env.DATABASE_URL) {
    const url = cleanDatabaseUrl(env.DATABASE_URL);
    const local = /@(localhost|127\.0\.0\.1)/.test(url);
    const pool = new Pool({
      connectionString: url,
      max: 3,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 15_000,
      ssl: local || /sslmode=/.test(url) ? undefined : { rejectUnauthorized: true },
    });
    pool.on('error', (err) => console.error('Postgres pool error:', err.message));
    store = new PgStore(pool);
    backend = 'postgres';
  } else if (env.NODE_ENV !== 'production' || env.COMMUNITY_MEMORY === '1') {
    store = new MemoryStore();
    backend = 'memory';
  } else {
    return null;
  }
  try {
    await store.init();
  } catch (err) {
    console.error('Community landmarks disabled, could not set up the database:', err instanceof Error ? err.message : err);
    return null;
  }
  const cache = new CommunityCache(store, onChange);
  await cache.refresh();
  const timer = setInterval(() => void cache.refresh(), 60_000);
  timer.unref();
  shared = { backend, service: new CommunityService(store, { salt: env.COMMUNITY_SALT }), cache };
  console.log(`Community landmarks on (${backend}), ${cache.size} confirmed`);
  return shared;
}
