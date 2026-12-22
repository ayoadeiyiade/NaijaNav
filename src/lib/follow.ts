import { Waypoint } from '../types';
import { LatLng, haversine } from './geo';

/**
 * Live following: turn raw GPS fixes into "which leg of the route am I on, and how far along".
 *
 * A route is a list of waypoints. Waypoint i is a maneuver, and its `path` is the road from that
 * maneuver to the next one. So the car is "on waypoint i" while it drives that path. Everything
 * here is pure so it can be tested with a recorded track and no phone.
 */

export interface Leg {
  path: LatLng[];
  /** Length in metres, summed with the same haversine the map uses to place the car. */
  length: number;
  /** Cumulative length at each path point. */
  cum: number[];
}

export interface Fix {
  lat: number;
  lng: number;
  /** Horizontal accuracy in metres, when the device says. */
  accuracy?: number;
  /** Speed in metres per second, when the device says. */
  speed?: number | null;
  /** Milliseconds since epoch. */
  t: number;
}

export interface Snap {
  index: number;
  /** 0 to 1 along the leg, by length. */
  progress: number;
  /** Metres from the start of the leg. */
  along: number;
  legLength: number;
  /** Straight-line metres from the fix to the road. */
  offRoute: number;
  point: LatLng;
}

export function buildLegs(waypoints: Waypoint[]): Leg[] {
  return waypoints.map((wp, i) => {
    let path: LatLng[];
    if (wp.path && wp.path.length > 1) path = wp.path as LatLng[];
    else {
      const next = waypoints[i + 1];
      path = next ? [[wp.lat, wp.lng], [next.lat, next.lng]] : [[wp.lat, wp.lng]];
    }
    const cum = [0];
    for (let k = 1; k < path.length; k++) cum.push(cum[k - 1] + haversine(path[k - 1], path[k]));
    return { path, length: cum[cum.length - 1], cum };
  });
}

interface Projection {
  dist: number;
  along: number;
  point: LatLng;
}

/** Closest point on a leg to p. Flat-earth maths per segment, fine at road scale. */
export function projectOnLeg(p: LatLng, leg: Leg): Projection {
  const path = leg.path;
  if (path.length === 1) return { dist: haversine(p, path[0]), along: 0, point: path[0] };
  const kx = Math.cos((p[0] * Math.PI) / 180) * 111320;
  const ky = 110540;
  let best: Projection = { dist: Infinity, along: 0, point: path[0] };
  for (let i = 1; i < path.length; i++) {
    const ax = (path[i - 1][1] - p[1]) * kx;
    const ay = (path[i - 1][0] - p[0]) * ky;
    const bx = (path[i][1] - p[1]) * kx;
    const by = (path[i][0] - p[0]) * ky;
    const dx = bx - ax;
    const dy = by - ay;
    const len2 = dx * dx + dy * dy;
    const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, -(ax * dx + ay * dy) / len2));
    const d = Math.hypot(ax + dx * t, ay + dy * t);
    if (d < best.dist) {
      const seg = leg.cum[i] - leg.cum[i - 1];
      best = {
        dist: d,
        along: leg.cum[i - 1] + seg * t,
        point: [path[i - 1][0] + (path[i][0] - path[i - 1][0]) * t, path[i - 1][1] + (path[i][1] - path[i - 1][1]) * t],
      };
    }
  }
  return best;
}

/** How many legs ahead of the current one a fix may jump in one update without a global search. */
const WINDOW_AHEAD = 4;

/**
 * Find the leg and position for a fix. Looks near the last known leg first so a road that doubles
 * back past itself cannot pull the car to the wrong half. If nothing nearby is close, searches the
 * whole route, which is how a driver who rejoins further along gets picked up again.
 */
export function snapFix(legs: Leg[], p: LatLng, hint: number, nearM = 60): Snap {
  const make = (i: number, pr: Projection): Snap => ({
    index: i,
    progress: legs[i].length === 0 ? 0 : Math.min(1, pr.along / legs[i].length),
    along: pr.along,
    legLength: legs[i].length,
    offRoute: pr.dist,
    point: pr.point,
  });

  const lo = Math.max(0, hint - 1);
  const hi = Math.min(legs.length - 1, hint + WINDOW_AHEAD);
  let best: { i: number; pr: Projection } | null = null;
  for (let i = lo; i <= hi; i++) {
    const pr = projectOnLeg(p, legs[i]);
    // Prefer the current leg on near ties, so the car does not flicker between two legs at a junction.
    const bias = i === hint ? -8 : 0;
    if (!best || pr.dist + bias < best.pr.dist + (best.i === hint ? -8 : 0)) best = { i, pr };
  }
  if (best && best.pr.dist <= nearM) return make(best.i, best.pr);

  let global: { i: number; pr: Projection } | null = null;
  for (let i = 0; i < legs.length; i++) {
    const pr = projectOnLeg(p, legs[i]);
    if (!global || pr.dist < global.pr.dist) global = { i, pr };
  }
  // Only jump if the global match is clearly better than staying put.
  if (global && (!best || global.pr.dist + 25 < best.pr.dist)) return make(global.i, global.pr);
  return make(best!.i, best!.pr);
}

export type FollowStatus = 'on' | 'off' | 'arrived';

export interface FollowUpdate {
  status: FollowStatus;
  index: number;
  progress: number;
  /** Metres left on the current leg, before the next maneuver. */
  toNextM: number;
  /** Metres left on the whole route. */
  toEndM: number;
  offRouteM: number;
  speedKmh: number | null;
  /** A waypoint whose cue should be spoken now, once. */
  announce: number | null;
  /** True once, when the driver has been off the road long enough to need a new route. */
  reroute: boolean;
  /** The fix was too poor to trust, and was ignored. */
  ignored: boolean;
  point: LatLng;
}

export interface FollowOptions {
  /** Fixes worse than this many metres are ignored. */
  maxAccuracyM?: number;
  /** Off the road by more than this many metres counts as off. The accuracy of the fix widens it. */
  offRouteM?: number;
  /** Consecutive off-road fixes and seconds needed before a reroute is requested. */
  offFixes?: number;
  offSeconds?: number;
  /** Within this many metres of the last point counts as arrived. */
  arriveM?: number;
}

export interface Follower {
  update(fix: Fix): FollowUpdate;
  /** Forget the route position, e.g. after a new route replaces this one. */
  reset(): void;
}

/** Metres ahead of a maneuver to say its cue. Faster means earlier, because the driver covers ground while listening. */
export function announceDistance(speedMps: number | null): number {
  if (speedMps == null || speedMps < 1) return 150;
  return Math.max(100, Math.min(450, speedMps * 10));
}

export function createFollower(waypoints: Waypoint[], opts: FollowOptions = {}): Follower {
  const maxAcc = opts.maxAccuracyM ?? 100;
  const offBase = opts.offRouteM ?? 50;
  const offFixes = opts.offFixes ?? 3;
  const offSeconds = opts.offSeconds ?? 8;
  const arriveM = opts.arriveM ?? 30;

  const legs = buildLegs(waypoints);
  const last = waypoints.length - 1;
  const end: LatLng = [waypoints[last].lat, waypoints[last].lng];

  let index = 0;
  let along = 0;
  let announced = new Set<number>();
  let offCount = 0;
  let offSince = 0;
  let rerouteSent = false;
  let speed: number | null = null;
  let prev: Fix | null = null;
  let lastUpdate: FollowUpdate | null = null;

  const reset = () => {
    index = 0;
    along = 0;
    announced = new Set();
    offCount = 0;
    offSince = 0;
    rerouteSent = false;
    speed = null;
    prev = null;
    lastUpdate = null;
  };

  const update = (fix: Fix): FollowUpdate => {
    const p: LatLng = [fix.lat, fix.lng];
    const remaining = (idx: number, al: number) => Math.max(0, legs[idx].length - al);
    const toEnd = (idx: number, al: number) => remaining(idx, al) + legs.slice(idx + 1).reduce((s, l) => s + l.length, 0);

    if (fix.accuracy != null && fix.accuracy > maxAcc && lastUpdate) {
      return { ...lastUpdate, announce: null, reroute: false, ignored: true };
    }

    // Speed: trust the device when it reports one, otherwise estimate from the last two fixes.
    if (fix.speed != null && fix.speed >= 0) speed = fix.speed;
    else if (prev && fix.t > prev.t) {
      const v = haversine([prev.lat, prev.lng], p) / ((fix.t - prev.t) / 1000);
      if (v < 70) speed = speed == null ? v : speed * 0.6 + v * 0.4;
    }
    prev = fix;

    const accSlack = (fix.accuracy ?? 0) / 2;
    const distToEnd = haversine(p, end);
    const nearEnd = distToEnd <= arriveM + accSlack;

    // Arrival is sticky: once there, drifting around the car park does not reopen the route.
    if (index === last) {
      let announce: number | null = null;
      if (!announced.has(last)) {
        announced.add(last);
        announce = last;
      }
      const upd: FollowUpdate = { status: 'arrived', index: last, progress: 0, toNextM: 0, toEndM: 0, offRouteM: 0, speedKmh: speed == null ? null : Math.round(speed * 3.6), announce, reroute: false, ignored: false, point: end };
      lastUpdate = upd;
      return upd;
    }

    const snap = snapFix(legs, p, index);
    const limit = Math.max(offBase, (fix.accuracy ?? 0) * 1.5);
    const isOff = snap.offRoute > limit;

    let status: FollowStatus = 'on';
    let reroute = false;
    if (isOff) {
      if (offCount === 0) offSince = fix.t;
      offCount += 1;
      status = 'off';
      if (!rerouteSent && offCount >= offFixes && fix.t - offSince >= offSeconds * 1000) {
        reroute = true;
        rerouteSent = true;
      }
    } else {
      offCount = 0;
      rerouteSent = false;
      if (snap.index > index) {
        index = snap.index;
        along = snap.along;
      } else if (snap.index === index) {
        // Forward only within a leg, so GPS jitter cannot drag the car backwards.
        along = Math.max(along, snap.along);
      } else if (snap.index < index - 1) {
        // A real jump back (a U-turn, or rejoining earlier): trust the global match.
        index = snap.index;
        along = snap.along;
      }
      if (nearEnd && index >= last - 1) {
        index = last;
        along = 0;
        status = 'arrived';
      }
    }

    const leftOnLeg = index === last ? 0 : remaining(index, along);

    // Say the next maneuver's cue once, when the driver is close enough to need it.
    let announce: number | null = null;
    if (status === 'on' && index < last) {
      const nextIdx = index + 1;
      // The arrival cue is spoken on arrival, not as a warning, so the last waypoint is skipped here.
      if (nextIdx !== last && !announced.has(nextIdx) && leftOnLeg <= announceDistance(speed)) {
        announced.add(nextIdx);
        announce = nextIdx;
      }
    }
    if (status === 'arrived' && !announced.has(last)) {
      announced.add(last);
      announce = last;
    }

    const upd: FollowUpdate = {
      status,
      index,
      progress: legs[index].length === 0 ? 0 : Math.min(1, along / legs[index].length),
      toNextM: leftOnLeg,
      toEndM: status === 'arrived' ? 0 : toEnd(index, along),
      offRouteM: snap.offRoute,
      speedKmh: speed == null ? null : Math.round(speed * 3.6),
      announce,
      reroute,
      ignored: false,
      point: isOff ? p : snap.point,
    };
    lastUpdate = upd;
    return upd;
  };

  return { update, reset };
}
