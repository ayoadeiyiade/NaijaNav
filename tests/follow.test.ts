import test from 'node:test';
import assert from 'node:assert/strict';
import { parseOsrm } from '../src/server/providers';
import { routeToCorridor } from '../src/lib/trip';
import { buildLegs, snapFix, createFollower, announceDistance, Fix, FollowUpdate } from '../src/lib/follow';
import { pointAlong, pathLength, haversine, LatLng } from '../src/lib/geo';
import { OSRM_OK } from './fixtures';
import { Place } from '../src/types';

const from: Place = { id: 'a', name: 'Fadeyi', detail: '', lat: 6.523, lng: 3.3685 };
const to: Place = { id: 'b', name: 'Allen Avenue', detail: '', lat: 6.553, lng: 3.395 };
const corridor = routeToCorridor(parseOsrm(OSRM_OK), from, to, 'trip-test');
const line = corridor.geometry as LatLng[];
const total = pathLength(line);

// A small deterministic noise source so the tests do not flake.
function rng(seed: number) {
  let s = seed;
  return () => {
    s = (s * 1664525 + 1013904223) % 4294967296;
    return s / 4294967296;
  };
}

/** One fix per second along the road at the given speed, with GPS-like noise. */
function drive(speedMps: number, noiseM: number, seed = 1, startM = 0, endM = total): Fix[] {
  const r = rng(seed);
  const out: Fix[] = [];
  let t = 1_700_000_000_000;
  for (let d = startM; d <= endM; d += speedMps) {
    const [lat, lng] = pointAlong(line, d / total);
    const dLat = ((r() - 0.5) * 2 * noiseM) / 110540;
    const dLng = ((r() - 0.5) * 2 * noiseM) / (111320 * Math.cos((lat * Math.PI) / 180));
    out.push({ lat: lat + dLat, lng: lng + dLng, accuracy: noiseM + 3, speed: speedMps, t });
    t += 1000;
  }
  return out;
}

test('a clean drive advances through every waypoint in order and arrives', () => {
  const f = createFollower(corridor.waypoints);
  let prev = 0;
  let last: FollowUpdate | null = null;
  const spoken: number[] = [];
  for (const fix of drive(12, 0)) {
    const u = f.update(fix);
    assert.ok(u.index >= prev, 'index never goes backwards');
    prev = u.index;
    if (u.announce != null) spoken.push(u.announce);
    last = u;
  }
  assert.equal(last!.status, 'arrived');
  assert.equal(last!.index, corridor.waypoints.length - 1);
  assert.deepEqual(spoken, [1, 2, 3]);
});

test('a noisy drive (8 m of jitter) still never moves backwards and never goes off route', () => {
  const f = createFollower(corridor.waypoints);
  let prev = 0;
  let prevAlong = -1;
  let offs = 0;
  let reroutes = 0;
  for (const fix of drive(10, 8, 7)) {
    const u = f.update(fix);
    if (u.status === 'off') offs += 1;
    if (u.reroute) reroutes += 1;
    assert.ok(u.index >= prev);
    if (u.index === prev && u.status === 'on') {
      const absolute = u.progress;
      if (prevAlong >= 0) assert.ok(absolute >= prevAlong - 1e-9, 'progress is monotone within a leg');
      prevAlong = absolute;
    } else {
      prevAlong = -1;
    }
    prev = u.index;
  }
  assert.equal(offs, 0);
  assert.equal(reroutes, 0);
});

test('each cue is announced once, ahead of the turn, not at it', () => {
  const f = createFollower(corridor.waypoints);
  const legs = buildLegs(corridor.waypoints);
  const heard: { idx: number; left: number }[] = [];
  for (const fix of drive(12, 0)) {
    const u = f.update(fix);
    if (u.announce != null && u.announce < corridor.waypoints.length - 1) heard.push({ idx: u.announce, left: u.toNextM });
  }
  assert.deepEqual(heard.map((h) => h.idx), [1, 2]);
  for (const h of heard) {
    assert.ok(h.left <= announceDistance(12) + 1, `cue ${h.idx} said with ${h.left} m left`);
    assert.ok(h.left > 20, 'and not at the very turn');
  }
  assert.ok(legs.length === corridor.waypoints.length);
});

test('announce distance grows with speed and stays in a sane range', () => {
  assert.equal(announceDistance(null), 150);
  assert.equal(announceDistance(0.2), 150);
  assert.ok(announceDistance(8) < announceDistance(20));
  assert.equal(announceDistance(100), 450);
  assert.ok(announceDistance(3) >= 100);
});

test('leaving the road asks for a reroute once, only after a few fixes and some seconds', () => {
  const f = createFollower(corridor.waypoints);
  const base = drive(10, 0, 3, 0, 600);
  base.forEach((fix) => f.update(fix));
  const start = base[base.length - 1];
  const events: FollowUpdate[] = [];
  // Drive 200 m east of the road for 12 seconds.
  for (let i = 1; i <= 12; i++) {
    events.push(f.update({ lat: start.lat, lng: start.lng + (200 + i) / 111320, accuracy: 5, speed: 10, t: start.t + i * 1000 }));
  }
  assert.ok(events.every((e) => e.status === 'off'));
  const reroutes = events.map((e, i) => (e.reroute ? i + 1 : 0)).filter(Boolean);
  assert.equal(reroutes.length, 1);
  assert.ok(reroutes[0] >= 3, `asked after ${reroutes[0]} fixes`);
  assert.ok(events[reroutes[0] - 1].offRouteM > 150);
});

test('a brief stray (two bad fixes) does not trigger a reroute, and rejoining clears off-route', () => {
  const f = createFollower(corridor.waypoints);
  const pts = drive(10, 0, 5, 0, 500);
  pts.forEach((p) => f.update(p));
  const s = pts[pts.length - 1];
  const a = f.update({ lat: s.lat, lng: s.lng + 150 / 111320, accuracy: 5, speed: 10, t: s.t + 1000 });
  const b = f.update({ lat: s.lat, lng: s.lng + 160 / 111320, accuracy: 5, speed: 10, t: s.t + 2000 });
  assert.equal(a.status, 'off');
  assert.equal(b.reroute, false);
  const back = f.update({ lat: s.lat, lng: s.lng, accuracy: 5, speed: 10, t: s.t + 3000 });
  assert.equal(back.status, 'on');
});

test('very poor fixes are ignored and keep the last good position', () => {
  const f = createFollower(corridor.waypoints);
  const pts = drive(10, 0, 2, 0, 300);
  let good: FollowUpdate | null = null;
  pts.forEach((p) => (good = f.update(p)));
  const s = pts[pts.length - 1];
  const bad = f.update({ lat: s.lat + 0.01, lng: s.lng + 0.01, accuracy: 900, t: s.t + 1000 });
  assert.equal(bad.ignored, true);
  assert.equal(bad.index, good!.index);
  assert.equal(bad.announce, null);
  assert.equal(bad.reroute, false);
});

test('starting part-way along the route snaps to the right leg', () => {
  const f = createFollower(corridor.waypoints);
  const p = pointAlong(line, 0.6);
  const u = f.update({ lat: p[0], lng: p[1], accuracy: 6, speed: 0, t: 1 });
  assert.equal(u.status, 'on');
  assert.ok(u.index >= 1, `landed on leg ${u.index}`);
  assert.ok(u.toEndM < total * 0.5);
});

test('arrival is sticky and speaks once', () => {
  const f = createFollower(corridor.waypoints);
  let arrivedCues = 0;
  for (const fix of drive(15, 0)) {
    const u = f.update(fix);
    if (u.announce === corridor.waypoints.length - 1) arrivedCues += 1;
  }
  const end = line[line.length - 1];
  const after = f.update({ lat: end[0] + 0.001, lng: end[1] + 0.001, accuracy: 5, speed: 3, t: 9e12 });
  assert.equal(after.status, 'arrived');
  assert.equal(after.announce, null);
  assert.equal(arrivedCues, 1);
});

test('snapFix prefers the current leg near a junction where two legs meet', () => {
  const legs = buildLegs(corridor.waypoints);
  const junction: LatLng = [corridor.waypoints[1].lat, corridor.waypoints[1].lng];
  assert.equal(snapFix(legs, junction, 0).index <= 1, true);
  assert.equal(snapFix(legs, junction, 1).index, 1);
});

test('snapFix finds the road again from far away only when it is clearly better', () => {
  const legs = buildLegs(corridor.waypoints);
  const p = pointAlong(line, 0.9);
  const s = snapFix(legs, p, 0);
  assert.ok(s.offRoute < 5);
  assert.ok(s.index >= 2);
  assert.ok(haversine(s.point, p) < 5);
});

test('reset forgets progress', () => {
  const f = createFollower(corridor.waypoints);
  drive(12, 0).forEach((p) => f.update(p));
  f.reset();
  const p = line[0];
  const u = f.update({ lat: p[0], lng: p[1], accuracy: 5, speed: 0, t: 1 });
  assert.equal(u.index, 0);
  assert.equal(u.status, 'on');
});
