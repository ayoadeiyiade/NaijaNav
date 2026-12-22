import { useEffect, useRef, useState } from 'react';
import { Waypoint } from '../types';
import { Fix, FollowUpdate, createFollower } from './follow';

export type LiveStatus = 'idle' | 'searching' | 'on' | 'off' | 'arrived' | 'denied' | 'unsupported';

export interface LiveState {
  status: LiveStatus;
  /** The last update from the follower, or null before the first fix. */
  update: FollowUpdate | null;
  /** The last raw fix, for the accuracy circle. */
  fix: Fix | null;
  /** No fix for a while: signal is poor, tunnel, indoors. */
  stale: boolean;
}

interface Options {
  active: boolean;
  waypoints: Waypoint[];
  /** Changes when the route is replaced, so the follower starts over on the new road. */
  routeKey: string;
  onUpdate: (u: FollowUpdate, fix: Fix) => void;
}

const STALE_MS = 20_000;

/**
 * Watch the device position while `active`, feed each fix to the follower, and keep the screen awake.
 * The geolocation watch is the single source of position; nothing here is sent anywhere.
 */
export function useLiveFollow({ active, waypoints, routeKey, onUpdate }: Options): LiveState {
  const [state, setState] = useState<LiveState>({ status: 'idle', update: null, fix: null, stale: false });
  const onUpdateRef = useRef(onUpdate);
  onUpdateRef.current = onUpdate;
  const waypointsRef = useRef(waypoints);
  waypointsRef.current = waypoints;

  useEffect(() => {
    if (!active) {
      setState({ status: 'idle', update: null, fix: null, stale: false });
      return;
    }
    if (!('geolocation' in navigator)) {
      setState({ status: 'unsupported', update: null, fix: null, stale: false });
      return;
    }
    const follower = createFollower(waypointsRef.current);
    let lastFixAt = Date.now();
    setState({ status: 'searching', update: null, fix: null, stale: false });

    const watchId = navigator.geolocation.watchPosition(
      (pos) => {
        const fix: Fix = {
          lat: pos.coords.latitude,
          lng: pos.coords.longitude,
          accuracy: pos.coords.accuracy,
          speed: pos.coords.speed,
          t: pos.timestamp || Date.now(),
        };
        lastFixAt = Date.now();
        const u = follower.update(fix);
        setState({ status: u.status, update: u, fix, stale: false });
        onUpdateRef.current(u, fix);
      },
      (err) => {
        // Denied is final. A timeout or lost signal just means keep waiting for the next fix.
        if (err.code === err.PERMISSION_DENIED) setState({ status: 'denied', update: null, fix: null, stale: false });
      },
      { enableHighAccuracy: true, maximumAge: 1000, timeout: 20000 }
    );

    const staleTimer = window.setInterval(() => {
      if (Date.now() - lastFixAt > STALE_MS) setState((s) => (s.stale ? s : { ...s, stale: true }));
    }, 5000);

    return () => {
      navigator.geolocation.clearWatch(watchId);
      window.clearInterval(staleTimer);
    };
  }, [active, routeKey]);

  // Keep the screen on while navigating. The browser drops the lock when the tab is hidden, so ask again on return.
  useEffect(() => {
    if (!active) return;
    type Sentinel = { release: () => Promise<void> };
    const nav = navigator as Navigator & { wakeLock?: { request: (t: 'screen') => Promise<Sentinel> } };
    if (!nav.wakeLock) return;
    let sentinel: Sentinel | null = null;
    let cancelled = false;
    const request = () => {
      nav.wakeLock!
        .request('screen')
        .then((s) => {
          if (cancelled) void s.release();
          else sentinel = s;
        })
        .catch(() => {
          /* low battery or not allowed: navigation still works, the screen may dim */
        });
    };
    const onVisible = () => {
      if (document.visibilityState === 'visible') request();
    };
    request();
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      cancelled = true;
      document.removeEventListener('visibilitychange', onVisible);
      if (sentinel) void sentinel.release();
    };
  }, [active]);

  return state;
}
