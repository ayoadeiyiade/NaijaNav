import test from 'node:test';
import assert from 'node:assert/strict';
import { parseOsrm, parsePhoton, parseNominatim, searchPlaces, fetchRoute, NoRouteError, inNigeria } from '../src/server/providers';
import { buildCue, routeToCorridor, formatDistance, formatDuration } from '../src/lib/trip';
import { pointAlong, distanceToPolyline, nearPolyline, decimate, pathLength } from '../src/lib/geo';
import { TtlCache, RateLimiter } from '../src/server/guard';
import { OSRM_OK, PHOTON_OK, NOMINATIM_OK } from './fixtures';
import { Place } from '../src/types';

const from: Place = { id: 'a', name: 'Fadeyi', detail: '', lat: 6.523, lng: 3.3685 };
const to: Place = { id: 'b', name: 'Allen Avenue', detail: '', lat: 6.553, lng: 3.395 };

const fakeFetch = (body: unknown, ok = true, status = 200) => async () => ({ ok, status, json: async () => body });

test('parseOsrm flips lng/lat to lat/lng and keeps the maneuvers', () => {
  const r = parseOsrm(OSRM_OK);
  assert.equal(r.steps.length, 4);
  assert.deepEqual(r.steps[0].location, [6.523, 3.3685]);
  assert.equal(r.steps[1].modifier, 'left');
  assert.equal(r.steps[2].exit, 2);
  assert.equal(r.distanceMeters, 3200);
});

test('parseOsrm reports no route and too-short routes distinctly', () => {
  assert.throws(() => parseOsrm({ code: 'NoRoute' }), NoRouteError);
  assert.throws(() => parseOsrm({ code: 'Ok', routes: [{ legs: [{ steps: [OSRM_OK.routes[0].legs[0].steps[0]] }] }] }), NoRouteError);
  assert.throws(() => parseOsrm({ code: 'InvalidQuery' }), /bad routing/);
});

test('fetchRoute reads the NoRoute body OSRM sends with a 400', async () => {
  await assert.rejects(fetchRoute([6.5, 3.3], [6.6, 3.4], fakeFetch({ code: 'NoRoute' }, false, 400) as any), NoRouteError);
  await assert.rejects(fetchRoute([6.5, 3.3], [6.6, 3.4], fakeFetch({}, false, 502) as any), /routing upstream 502/);
  const ok = await fetchRoute([6.5, 3.3], [6.6, 3.4], fakeFetch(OSRM_OK) as any);
  assert.equal(ok.steps.length, 4);
});

test('Photon results keep only Nigerian places and drop duplicates', async () => {
  assert.equal(parsePhoton(PHOTON_OK).length, 2);
  const out = await searchPlaces('ikeja city', null, fakeFetch(PHOTON_OK) as any);
  assert.equal(out.length, 1);
  assert.equal(out[0].name, 'Ikeja City Mall');
  assert.match(out[0].detail, /Ikeja/);
});

test('search falls back to Nominatim when Photon fails or is empty', async () => {
  let calls: string[] = [];
  const f = async (url: string) => {
    calls.push(url);
    if (url.includes('photon')) throw new Error('down');
    return { ok: true, status: 200, json: async () => NOMINATIM_OK };
  };
  const out = await searchPlaces('victoria island', [6.5, 3.4], f as any);
  assert.equal(out.length, 1);
  assert.equal(out[0].name, 'Victoria Island');
  assert.ok(!out[0].detail.includes('Nigeria'));
  assert.equal(calls.length, 2);
  assert.equal(parseNominatim(NOMINATIM_OK).length, 1);
});

test('Nigeria box accepts Lagos and Abuja, rejects London and garbage', () => {
  assert.ok(inNigeria(6.52, 3.38));
  assert.ok(inNigeria(9.07, 7.4));
  assert.ok(!inNigeria(51.5, -0.1));
  assert.ok(!inNigeria(NaN, 3));
});

test('cues read correctly for each maneuver', () => {
  const r = parseOsrm(OSRM_OK);
  const depart = buildCue(r.steps[0], 'Allen Avenue', false);
  assert.match(depart.pidgin, /^We don start\. Follow Ikorodu Road go front\./);
  assert.match(depart.pidgin, /Then follow am for 900 metres\./);
  const left = buildCue(r.steps[1], 'Allen Avenue', false);
  assert.equal(left.standard, 'Turn left onto Mobolaji Bank Anthony Way. Continue for 1.5 km.');
  assert.match(left.pidgin, /^Turn left enter Mobolaji Bank Anthony Way\./);
  const round = buildCue(r.steps[2], 'Allen Avenue', false);
  assert.match(round.pidgin, /Reach the roundabout, take the second exit\./);
  const arrive = buildCue(r.steps[3], 'Allen Avenue', true);
  assert.equal(arrive.pidgin, 'You don reach Allen Avenue. E dey your right.');
});

test('cues never contain em or en dashes, undefined or double spaces', () => {
  const types = ['depart', 'turn', 'new name', 'continue', 'merge', 'on ramp', 'off ramp', 'fork', 'end of road', 'roundabout', 'rotary', 'notification', 'weird'];
  const mods = ['', 'left', 'right', 'slight left', 'sharp right', 'straight', 'uturn'];
  for (const type of types) for (const modifier of mods) for (const name of ['', 'Ozumba Mbadiwe Avenue']) {
    const c = buildCue({ type, modifier, name, distanceMeters: 1234, durationSeconds: 60, location: [6, 3], geometry: [] }, 'Home', false);
    for (const t of [c.standard, c.pidgin]) {
      assert.ok(t.length > 5, `${type}/${modifier}`);
      assert.ok(!/[\u2013\u2014]|undefined|null|\s{2,}|\.\./.test(t), `${type}/${modifier}: ${t}`);
    }
  }
});

test('routeToCorridor builds a corridor the existing HUD can play', () => {
  const c = routeToCorridor(parseOsrm(OSRM_OK), from, to, 'trip-1');
  assert.equal(c.isTrip, true);
  assert.equal(c.waypoints.length, 4);
  assert.equal(c.name, 'Fadeyi to Allen Avenue');
  assert.equal(c.distanceKm, 3.2);
  assert.equal(c.estMinutes, 8);
  assert.equal(c.waypoints[3].distanceToNextMeters, 0);
  assert.ok(c.geometry && c.geometry.length >= 4);
  assert.ok(c.waypoints.every((w) => w.path && w.path.length >= 1));
  assert.ok(c.waypoints.every((w) => w.pidginInstruction && w.standardInstruction));
});

test('pointAlong walks the polyline by length and clamps', () => {
  const path: [number, number][] = [[6.5, 3.3], [6.5, 3.31], [6.51, 3.31]];
  assert.deepEqual(pointAlong(path, 0), path[0]);
  assert.deepEqual(pointAlong(path, 1), path[2]);
  const mid = pointAlong(path, 0.5);
  assert.ok(mid[0] >= 6.5 && mid[1] >= 3.3);
  assert.deepEqual(pointAlong([], 0.5), [0, 0]);
});

test('distance to a polyline and near-route filtering', () => {
  const line: [number, number][] = [[6.5, 3.3], [6.5, 3.4]];
  assert.ok(distanceToPolyline([6.5, 3.35], line) < 1);
  const d = distanceToPolyline([6.5045, 3.35], line);
  assert.ok(d > 450 && d < 550, `got ${d}`);
  const items = [{ lat: 6.5005, lng: 3.35, id: 'near' }, { lat: 6.6, lng: 3.35, id: 'far' }];
  assert.deepEqual(nearPolyline(items, line, 300).map((i) => i.id), ['near']);
  assert.equal(pathLength([[6.5, 3.3]]), 0);
  assert.equal(decimate([[6.5, 3.3], [6.5, 3.30001], [6.5, 3.4]], 50).length, 2);
});

test('formatters', () => {
  assert.equal(formatDistance(40), '40 m');
  assert.equal(formatDistance(2300), '2.3 km');
  assert.equal(formatDistance(24500), '25 km');
  assert.equal(formatDuration(20), '1 min');
  assert.equal(formatDuration(3600), '1 hr');
  assert.equal(formatDuration(5400), '1 hr 30 min');
});

test('rate limiter blocks the 3rd call in a window then recovers; cache expires', () => {
  const rl = new RateLimiter(2, 1000);
  assert.ok(rl.allow('ip', 0));
  assert.ok(rl.allow('ip', 10));
  assert.ok(!rl.allow('ip', 20));
  assert.ok(rl.allow('other', 20));
  assert.ok(rl.allow('ip', 1001));
  const cache = new TtlCache<number>(5, 2);
  cache.set('a', 1);
  cache.set('b', 2);
  cache.set('c', 3);
  assert.equal(cache.get('a'), undefined);
  assert.equal(cache.get('c'), 3);
});

test('search ranks a nearby name match above a faraway one, using our own place names too', async () => {
  const abuja = { features: [{ geometry: { coordinates: [7.69, 8.93] }, properties: { name: 'Redemption Camp (RCCG)', street: 'Abuja-Keffi Expressway', city: 'Karu', countrycode: 'NG', osm_type: 'N', osm_id: 7 } }] };
  const local = () => [
    { id: 'ovt-s1', name: 'The Redemption Camp', kind: 'church', lat: 6.8197, lng: 3.4567 },
    { id: 'ovt-s2', name: 'Redemption Ministries', kind: 'church', lat: 6.6086, lng: 3.3548 },
  ];
  const out = await searchPlaces('redemption camp', [6.5244, 3.3792], fakeFetch(abuja) as any, undefined, local);
  assert.equal(out[0].id, 'ovt-s1', 'the camp near Lagos comes first');
  assert.match(out[0].detail, /Church/);
  assert.match(out[0].detail, /km away/);
  const abujaIdx = out.findIndex((p) => p.name.includes('(RCCG)'));
  assert.ok(abujaIdx > 0, 'the Abuja one is still offered, further down');
  assert.match(out[abujaIdx].detail, /km away/);
  // "Redemption Ministries" does not contain "camp", so it must not outrank the real matches.
  assert.ok(out.findIndex((p) => p.id === 'ovt-s2') > abujaIdx);
});

test('search without a location does not claim distances', async () => {
  const none = await searchPlaces('mowe', null, fakeFetch({ features: [] }) as any, undefined, () => [{ id: 'ovt-s9', name: 'Mowe Market', kind: 'market', lat: 6.81, lng: 3.43 }]);
  assert.equal(none[0].detail, 'Market');
});

test('place search survives Photon and Nominatim being down when our own data answers', async () => {
  const down = async () => ({ ok: false, status: 503, json: async () => ({}) });
  const out = await searchPlaces('mowe', [6.52, 3.38], down as any, undefined, () => [{ id: 'ovt-s9', name: 'Mowe Market', kind: 'market', lat: 6.81, lng: 3.43 }]);
  assert.equal(out.length, 1);
  await assert.rejects(searchPlaces('mowe', [6.52, 3.38], down as any), /upstream/);
});
