import test from 'node:test';
import assert from 'node:assert/strict';
import { buildQuery, parseOverpass, findLandmarks, OVERPASS_DEFAULTS } from '../src/server/overpass';
import { TtlCache } from '../src/server/guard';
import { LandmarkHit } from '../src/lib/landmarks';

const OVERPASS_OK = {
  elements: [
    { type: 'node', id: 1, lat: 6.60005, lon: 3.35, tags: { amenity: 'fuel', name: 'Conoil' } },
    { type: 'way', id: 2, center: { lat: 6.7, lon: 3.4 }, tags: { amenity: 'bank', name: 'Zenith Bank' } },
    { type: 'node', id: 3, lat: 6.6, lon: 3.35, tags: { amenity: 'fuel' } },
    { type: 'relation', id: 4, tags: { amenity: 'bank', name: 'No Position' } },
  ],
};

const cfg = { ...OVERPASS_DEFAULTS, urls: ['https://a.test/i', 'https://b.test/i'] };

test('query has one group of clauses per point and a sane header', () => {
  const q = buildQuery([{ lat: 6.6, lng: 3.35 }, { lat: 6.7, lng: 3.4 }], 70);
  assert.ok(q.startsWith('[out:json][timeout:25];('));
  assert.ok(q.endsWith(');out center tags 800;'));
  assert.equal((q.match(/around:70,6\.600000,3\.350000/g) || []).length, 5);
  assert.equal((q.match(/around:70,6\.700000,3\.400000/g) || []).length, 5);
  assert.ok(q.includes('["highway"="bus_stop"]'));
});

test('parseOverpass reads nodes and way centres, drops unnamed or positionless', () => {
  const els = parseOverpass(OVERPASS_OK);
  assert.deepEqual(els.map((e) => e.id), ['node1', 'way2']);
  assert.equal(els[1].lat, 6.7);
  assert.deepEqual(parseOverpass({}), []);
});

test('findLandmarks matches each point to its own best element and aligns results', async () => {
  const f = async () => ({ ok: true, status: 200, json: async () => OVERPASS_OK });
  const out = await findLandmarks([{ lat: 6.6, lng: 3.35, bearing: 0 }, { lat: 6.7, lng: 3.4, bearing: null }, { lat: 9, lng: 7, bearing: null }], f as any, cfg, new TtlCache<LandmarkHit | null>(1000));
  assert.equal(out[0]!.name, 'Conoil');
  assert.equal(out[1]!.name, 'Zenith Bank');
  assert.equal(out[1]!.side, '');
  assert.equal(out[2], null);
});

test('second lookup of the same points comes from the cache, including known misses', async () => {
  let calls = 0;
  const f = async () => { calls++; return { ok: true, status: 200, json: async () => OVERPASS_OK }; };
  const cache = new TtlCache<LandmarkHit | null>(10000);
  const pts = [{ lat: 6.6, lng: 3.35, bearing: 0 }, { lat: 9, lng: 7, bearing: 0 }];
  await findLandmarks(pts, f as any, cfg, cache);
  await findLandmarks(pts, f as any, cfg, cache);
  assert.equal(calls, 1);
});

test('falls over to the mirror when the first server fails, and throws when all fail', async () => {
  const seen: string[] = [];
  const f = async (url: string) => {
    seen.push(url);
    if (url.startsWith('https://a.test')) return { ok: false, status: 429, json: async () => ({}) };
    return { ok: true, status: 200, json: async () => OVERPASS_OK };
  };
  const out = await findLandmarks([{ lat: 6.6, lng: 3.35, bearing: 0 }], f as any, cfg, new TtlCache<LandmarkHit | null>(1000));
  assert.equal(out[0]!.name, 'Conoil');
  assert.deepEqual(seen, ['https://a.test/i', 'https://b.test/i']);
  const dead = async () => { throw new Error('down'); };
  await assert.rejects(findLandmarks([{ lat: 1, lng: 1, bearing: 0 }], dead as any, cfg, new TtlCache<LandmarkHit | null>(1000)), /down/);
});
