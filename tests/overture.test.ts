import test from 'node:test';
import assert from 'node:assert/strict';
import { OvertureIndex, OvertureRow, loadOvertureFile } from '../src/server/overture';
import { findLandmarks, OVERPASS_DEFAULTS, resetMirrorCoolOff } from '../src/server/overpass';
import { TtlCache } from '../src/server/guard';
import { LandmarkHit, hitToLandmark } from '../src/lib/landmarks';

// Around Ojuelegba, Lagos. 0.0003 degrees of latitude is about 33 m.
const ROWS: OvertureRow[] = [
  ['Foundation Faith Harvest Ministry', 6.5113, 3.3623, 'church', 0.6],
  ['Zutare', 6.5110, 3.3625, 'mall', 0.58],
  ['Far Away Pharmacy', 6.55, 3.4, 'pharmacy', 0.9],
  ['Conoil', 6.5108, 3.3626, 'fuel', 0.8],
];
const idx = new OvertureIndex(ROWS);
const cfg = { ...OVERPASS_DEFAULTS, urls: ['https://a.test/i'], hedgeMs: 20 };
const down = async () => { throw new Error('down'); };
const cache = () => new TtlCache<LandmarkHit | null>(1000);

test('index returns only places inside the radius, as OSM-style elements', () => {
  const near = idx.near(6.5108, 3.3623, 70);
  const names = near.map((e) => e.tags.name).sort();
  assert.deepEqual(names, ['Conoil', 'Foundation Faith Harvest Ministry', 'Zutare']);
  const church = near.find((e) => e.tags.name === 'Foundation Faith Harvest Ministry')!;
  assert.equal(church.tags.amenity, 'place_of_worship');
  assert.equal(church.tags.religion, 'christian');
  assert.ok(church.id.startsWith('ovt-'));
  assert.equal(idx.near(7.5, 4.5, 70).length, 0);
});

test('Overture alone gives a landmark with a side when OpenStreetMap is down', async () => {
  resetMirrorCoolOff();
  const out = await findLandmarks([{ lat: 6.5108, lng: 3.3623, bearing: 0 }], down as any, cfg, cache(), idx);
  assert.ok(out[0]);
  assert.equal(out[0]!.name, 'Conoil');
  assert.equal(out[0]!.kind, 'filling_station');
  assert.equal(out[0]!.side, 'right');
  assert.ok(out[0]!.id.startsWith('ovt-'));
});

test('an answer built without OpenStreetMap is not cached', async () => {
  resetMirrorCoolOff();
  const c = cache();
  const pts = [{ lat: 6.5108, lng: 3.3623, bearing: 0 }];
  await findLandmarks(pts, down as any, cfg, c, idx);
  const osm = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ elements: [{ type: 'node', id: 9, lat: 6.51081, lon: 3.36231, tags: { highway: 'bus_stop', name: 'Ojuelegba Bus Stop' } }] }), json: async () => ({ elements: [{ type: 'node', id: 9, lat: 6.51081, lon: 3.36231, tags: { highway: 'bus_stop', name: 'Ojuelegba Bus Stop' } }] }) });
  const out = await findLandmarks(pts, osm as any, cfg, c, idx);
  assert.equal(out[0]!.name, 'Ojuelegba Bus Stop');
});

test('with neither source the lookup still fails loudly', async () => {
  resetMirrorCoolOff();
  await assert.rejects(findLandmarks([{ lat: 6.5, lng: 3.3, bearing: 0 }], down as any, cfg, cache(), null), /down/);
});

test('Overture landmarks are credited to Overture, not OpenStreetMap', () => {
  const hit: LandmarkHit = { id: 'ovt-5', name: 'Zutare', kind: 'mall', label: 'Zutare', side: 'left', distanceMeters: 20, lat: 6.511, lng: 3.3625 };
  assert.match(hitToLandmark(hit, 't1', 'cue').description, /Overture Maps/);
});

test('the shipped data file loads and covers central Lagos', () => {
  const real = loadOvertureFile('data/overture-ng.json.gz');
  assert.ok(real && real.size > 30000);
  const near = real!.near(6.5108, 3.3623, 700);
  assert.ok(near.length > 20, `expected many places near Ojuelegba, got ${near.length}`);
});

test('a missing file is not an error', () => {
  assert.equal(loadOvertureFile('/no/such/file.json.gz'), null);
});
