import test from 'node:test';
import assert from 'node:assert/strict';
import { classify, labelFor, bearingBetween, approachBearing, sideOf, pickBest, OsmElement } from '../src/lib/landmarks';
import { buildCue, routeToCorridor } from '../src/lib/trip';
import { parseOsrm } from '../src/server/providers';
import { OSRM_OK } from './fixtures';
import { Place, RouteStep } from '../src/types';

const el = (id: string, lat: number, lng: number, tags: Record<string, string>): OsmElement => ({ id, lat, lng, tags });
const turnLeft: RouteStep = { type: 'turn', modifier: 'left', name: 'Allen Avenue', distanceMeters: 600, durationSeconds: 60, location: [6.6, 3.35], geometry: [] };

test('classify keeps named, useful places and drops generic or unnamed ones', () => {
  assert.equal(classify({ amenity: 'fuel', name: 'NNPC' })?.kind, 'filling_station');
  assert.equal(classify({ highway: 'bus_stop', name: 'Ojota Bus Stop' })?.kind, 'bus_stop');
  assert.equal(classify({ amenity: 'bank', name: 'GTBank' })?.kind, 'bank');
  assert.equal(classify({ amenity: 'place_of_worship', religion: 'muslim', name: 'Central Mosque' })?.noun, 'mosque');
  assert.equal(classify({ amenity: 'place_of_worship', religion: 'christian', name: 'Living Faith' })?.noun, 'church');
  assert.equal(classify({ amenity: 'fuel' }), null);
  assert.equal(classify({ amenity: 'bank', name: 'Bank' }), null);
  assert.equal(classify({ amenity: 'bank', name: 'AB' }), null);
  assert.equal(classify({ shop: 'hairdresser', name: 'Cuts' }), null);
});

test('labels do not say the type twice', () => {
  assert.equal(labelFor('NNPC', 'filling station'), 'NNPC filling station');
  assert.equal(labelFor('Total Filling Station', 'filling station'), 'Total Filling Station');
  assert.equal(labelFor('Oando Petrol Station', 'filling station'), 'Oando Petrol Station');
  assert.equal(labelFor('GTBank', 'bank'), 'GTBank');
  assert.equal(labelFor('Zenith Bank', 'bank'), 'Zenith Bank');
  assert.equal(labelFor('Redeemed Christian Church', 'church'), 'Redeemed Christian Church');
  assert.equal(labelFor('Winners Chapel', 'church'), 'Winners Chapel');
  assert.equal(labelFor('Ojota', 'bus stop'), 'Ojota bus stop');
  assert.equal(labelFor('Palms', ''), 'Palms');
});

test('bearing and side of travel', () => {
  const o: [number, number] = [6.5, 3.3];
  assert.ok(Math.abs(bearingBetween(o, [6.6, 3.3]) - 0) < 0.5);
  assert.ok(Math.abs(bearingBetween(o, [6.5, 3.4]) - 90) < 0.5);
  // Driving north: east is on the right, west on the left.
  assert.equal(sideOf(o, 0, [6.5, 3.3003]), 'right');
  assert.equal(sideOf(o, 0, [6.5, 3.2997]), 'left');
  // Driving east: north is on the left.
  assert.equal(sideOf(o, 90, [6.5003, 3.3]), 'left');
  // Straight ahead, or right on top of us, has no side.
  assert.equal(sideOf(o, 0, [6.5003, 3.3]), '');
  assert.equal(sideOf(o, 0, [6.50001, 3.30001]), '');
});

test('approachBearing ignores tiny last segments and handles empty paths', () => {
  const g: [number, number][] = [[6.5, 3.3], [6.5, 3.3002], [6.50001, 3.30021]];
  const b = approachBearing(g)!;
  assert.ok(Math.abs(b - 90) < 5, `got ${b}`);
  assert.equal(approachBearing([[6.5, 3.3]]), null);
  assert.equal(approachBearing([]), null);
  assert.equal(approachBearing([[6.5, 3.3], [6.5, 3.3]]), null);
});

test('pickBest prefers a close, well-known place and respects the radius', () => {
  const pt: [number, number] = [6.6, 3.35];
  const hit = pickBest(pt, 0, [
    el('1', 6.6001, 3.3503, { amenity: 'restaurant', name: 'Mama Put' }),
    el('2', 6.6002, 3.35, { amenity: 'fuel', name: 'Conoil' }),
    el('3', 6.605, 3.35, { amenity: 'bank', name: 'Far Bank' }),
    el('4', 6.6, 3.3503, { amenity: 'fuel' }),
  ])!;
  assert.equal(hit.name, 'Conoil');
  assert.equal(hit.label, 'Conoil filling station');
  assert.equal(hit.id, 'osm-2');
  assert.equal(pickBest(pt, 0, [el('3', 6.605, 3.35, { amenity: 'bank', name: 'Far Bank' })]), null);
  assert.equal(pickBest(pt, 0, []), null);
  // A bus stop on the corner beats a bank 50 m away.
  const stop = pickBest(pt, 0, [el('5', 6.60045, 3.35, { amenity: 'bank', name: 'Access' }), el('6', 6.60005, 3.35, { highway: 'bus_stop', name: 'Ikeja Under Bridge' })])!;
  assert.equal(stop.kind, 'bus_stop');
});

test('landmark cues read naturally and still carry the turn', () => {
  const hit = { id: 'osm-9', name: 'Conoil', kind: 'filling_station' as const, label: 'Conoil filling station', side: 'right' as const, distanceMeters: 12, lat: 0, lng: 0 };
  const c = buildCue(turnLeft, 'Home', false, hit);
  assert.equal(c.pidgin, 'You see Conoil filling station for your right? Turn left there enter Allen Avenue. Then follow am for 600 metres.');
  assert.equal(c.standard, 'Turn left onto Allen Avenue at Conoil filling station, on your right. Continue for 600 m.');
  const noSide = buildCue(turnLeft, 'Home', false, { ...hit, side: '' });
  assert.match(noSide.pidgin, /^You see Conoil filling station\? Turn left there/);
  const slight = buildCue({ ...turnLeft, modifier: 'slight right' }, 'Home', false, hit);
  assert.match(slight.pidgin, /Bend small right there/);
  const round = buildCue({ ...turnLeft, type: 'roundabout', modifier: 'right', exit: 2 }, 'Home', false, hit);
  assert.match(round.pidgin, /second exit/);
  // Straight-on instructions ignore the landmark rather than inventing a turn.
  const cont = buildCue({ ...turnLeft, type: 'new name', modifier: 'straight' }, 'Home', false, hit);
  assert.ok(!cont.pidgin.includes('Conoil'));
});

test('landmark cues never contain dashes, undefined or double spaces', () => {
  const hit = { id: 'osm-9', name: 'Conoil', kind: 'filling_station' as const, label: 'Conoil filling station', side: 'left' as const, distanceMeters: 12, lat: 0, lng: 0 };
  for (const type of ['turn', 'end of road', 'fork', 'on ramp', 'off ramp', 'roundabout', 'rotary', 'merge', 'depart', 'continue'])
    for (const modifier of ['', 'left', 'right', 'slight left', 'sharp right', 'uturn', 'straight'])
      for (const name of ['', 'Ozumba Mbadiwe Avenue']) {
        const c = buildCue({ ...turnLeft, type, modifier, name }, 'Home', false, hit);
        for (const t of [c.standard, c.pidgin]) assert.ok(!/[\u2013\u2014]|undefined|null|\s{2,}|\.\./.test(t), `${type}/${modifier}/${name}: ${t}`);
      }
});

test('routeToCorridor uses hits, links landmark ids and lists the pins it used', () => {
  const from: Place = { id: 'a', name: 'Fadeyi', detail: '', lat: 6.523, lng: 3.3685 };
  const to: Place = { id: 'b', name: 'Allen Avenue', detail: '', lat: 6.553, lng: 3.395 };
  const route = parseOsrm(OSRM_OK);
  const hit = { id: 'osm-9', name: 'Conoil', kind: 'filling_station' as const, label: 'Conoil filling station', side: 'right' as const, distanceMeters: 12, lat: 6.5305, lng: 3.371 };
  const c = routeToCorridor(route, from, to, 'trip-1', [null, hit, null, null]);
  assert.match(c.waypoints[1].pidginInstruction, /Conoil filling station/);
  assert.equal(c.waypoints[1].landmarkId, 'osm-9');
  assert.equal(c.waypoints[0].landmarkId, undefined);
  assert.equal(c.tripLandmarks!.length, 1);
  assert.equal(c.tripLandmarks![0].category, 'filling_station');
  // A hit given to a step that cannot use it (depart) is not shown as a pin.
  const unused = routeToCorridor(route, from, to, 'trip-2', [hit, null, null, null]);
  assert.equal(unused.tripLandmarks!.length, 0);
});

test('labels do not repeat what the name already says', async () => {
  const { labelFor } = await import('../src/lib/landmarks');
  assert.equal(labelFor('Super star Tutorial center', 'school'), 'Super star Tutorial center');
  assert.equal(labelFor('Lagos Mainland Hospital', 'hospital'), 'Lagos Mainland Hospital');
  assert.equal(labelFor('Sunrise Suites', 'hotel'), 'Sunrise Suites');
  assert.equal(labelFor('Government College', 'school'), 'Government College');
  assert.equal(labelFor('Ojota Heights', 'school'), 'Ojota Heights school');
});
