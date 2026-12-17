import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import { Place, RouteCorridor, RouteResult } from '../types';
import { routeToCorridor, formatDistance, formatDuration } from '../lib/trip';
import { haversine } from '../lib/geo';
import { ArrowUpDown, LocateFixed, Loader2, Play, Map as MapIcon } from 'lucide-react';

interface TripPlannerProps {
  userLocation: { lat: number; lng: number } | null;
  onUseTrip: (corridor: RouteCorridor, start: boolean) => void;
}

interface PlaceInputProps {
  label: string;
  value: Place | null;
  onChange: (p: Place | null) => void;
  near: { lat: number; lng: number } | null;
  myLocation: Place | null;
  placeholder: string;
}

const PlaceInput: React.FC<PlaceInputProps> = ({ label, value, onChange, near, myLocation, placeholder }) => {
  const uid = useId();
  const listId = `${uid}-list`;
  const [text, setText] = useState(value?.name ?? '');
  const [results, setResults] = useState<Place[]>([]);
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(-1);
  const [status, setStatus] = useState<'idle' | 'loading' | 'empty' | 'error'>('idle');
  const timer = useRef<number | undefined>(undefined);
  const abort = useRef<AbortController | null>(null);

  // Keep the visible text in step when the parent changes the value (swap, My location).
  useEffect(() => {
    setText(value?.name ?? '');
    setResults([]);
    setStatus('idle');
  }, [value]);

  useEffect(() => () => {
    window.clearTimeout(timer.current);
    abort.current?.abort();
  }, []);

  const runSearch = (q: string) => {
    window.clearTimeout(timer.current);
    abort.current?.abort();
    if (q.trim().length < 3) {
      setResults([]);
      setStatus('idle');
      return;
    }
    setStatus('loading');
    timer.current = window.setTimeout(async () => {
      const ctrl = new AbortController();
      abort.current = ctrl;
      try {
        const nearQ = near ? `&near=${near.lat.toFixed(3)},${near.lng.toFixed(3)}` : '';
        const res = await fetch(`/api/search?q=${encodeURIComponent(q.trim())}${nearQ}`, { signal: ctrl.signal });
        const data = await res.json();
        if (!res.ok || !data.success) throw new Error(data.message || 'search failed');
        setResults(data.places);
        setActive(-1);
        setStatus(data.places.length ? 'idle' : 'empty');
      } catch (e) {
        if ((e as Error).name === 'AbortError') return;
        setStatus('error');
      }
    }, 300);
  };

  const choose = (p: Place) => {
    onChange(p);
    setOpen(false);
  };

  const options: Place[] = [...(myLocation && text.trim().length === 0 ? [myLocation] : []), ...results];

  const onKey = (e: React.KeyboardEvent) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setOpen(true);
      setActive((a) => Math.min(options.length - 1, a + 1));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActive((a) => Math.max(0, a - 1));
    } else if (e.key === 'Enter' && open && active >= 0 && options[active]) {
      e.preventDefault();
      choose(options[active]);
    } else if (e.key === 'Escape') {
      setOpen(false);
    }
  };

  return (
    <div className="relative">
      <label htmlFor={`${uid}-in`} className="block text-sm text-parchment-dim mb-1.5">
        {label}
      </label>
      <input
        id={`${uid}-in`}
        role="combobox"
        aria-expanded={open && options.length > 0}
        aria-controls={listId}
        aria-autocomplete="list"
        aria-activedescendant={active >= 0 ? `${uid}-opt-${active}` : undefined}
        autoComplete="off"
        value={text}
        placeholder={placeholder}
        onFocus={() => setOpen(true)}
        onBlur={() => window.setTimeout(() => setOpen(false), 150)}
        onKeyDown={onKey}
        onChange={(e) => {
          setText(e.target.value);
          setOpen(true);
          if (value) onChange(null);
          runSearch(e.target.value);
        }}
        className="w-full min-h-[48px] px-3.5 rounded-md bg-asphalt border border-asphalt-line text-parchment placeholder:text-parchment-dim/70 focus:outline-none focus-visible:border-danfo focus-visible:ring-2 focus-visible:ring-danfo/40"
      />
      <div aria-live="polite" className="min-h-[1.25rem] text-xs text-parchment-dim mt-1">
        {status === 'loading' && 'Searching...'}
        {status === 'empty' && 'No match in Nigeria. Try a nearby junction or area name.'}
        {status === 'error' && 'Search is not available right now. Try again in a moment.'}
      </div>
      {open && options.length > 0 && (
        <ul
          id={listId}
          role="listbox"
          className="absolute z-[900] left-0 right-0 top-[4.75rem] max-h-72 overflow-y-auto rounded-md bg-asphalt-raised border border-asphalt-line shadow-lg"
        >
          {options.map((p, i) => (
            <li
              key={p.id}
              id={`${uid}-opt-${i}`}
              role="option"
              aria-selected={i === active}
              onMouseDown={(e) => {
                e.preventDefault();
                choose(p);
              }}
              className={`px-3.5 py-2.5 cursor-pointer min-h-[48px] flex flex-col justify-center ${i === active ? 'bg-asphalt-line' : 'hover:bg-asphalt-line'}`}
            >
              <span className="text-parchment flex items-center gap-1.5">
                {p.id === 'me' && <LocateFixed className="w-3.5 h-3.5 text-danfo" aria-hidden />}
                {p.name}
              </span>
              {p.detail && <span className="text-xs text-parchment-dim">{p.detail}</span>}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
};

export const TripPlanner: React.FC<TripPlannerProps> = ({ userLocation, onUseTrip }) => {
  const myLocation = useMemo<Place | null>(
    () => (userLocation ? { id: 'me', name: 'My location', detail: '', lat: userLocation.lat, lng: userLocation.lng } : null),
    [userLocation]
  );
  const [from, setFrom] = useState<Place | null>(null);
  const [to, setTo] = useState<Place | null>(null);
  const [route, setRoute] = useState<RouteResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const tripCounter = useRef(0);
  const usedMyLocation = useRef(false);

  // Start from the device location once it arrives, unless the driver already typed a start.
  useEffect(() => {
    if (myLocation && !from && !usedMyLocation.current) {
      usedMyLocation.current = true;
      setFrom(myLocation);
    }
  }, [myLocation, from]);

  useEffect(() => {
    setRoute(null);
    setError('');
    if (!from || !to) return;
    if (haversine([from.lat, from.lng], [to.lat, to.lng]) < 50) {
      setError('Start and destination are the same place.');
      return;
    }
    const ctrl = new AbortController();
    setLoading(true);
    fetch(`/api/route?from=${from.lat},${from.lng}&to=${to.lat},${to.lng}`, { signal: ctrl.signal })
      .then(async (res) => {
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.success) throw new Error(data.message || 'Could not get a route.');
        setRoute(data.route);
      })
      .catch((e: Error) => {
        if (e.name !== 'AbortError') setError(e.message || 'Could not get a route.');
      })
      .finally(() => {
        if (!ctrl.signal.aborted) setLoading(false);
      });
    return () => ctrl.abort();
  }, [from, to]);

  const corridor = useMemo(() => {
    if (!route || !from || !to) return null;
    tripCounter.current += 1;
    return routeToCorridor(route, from, to, `trip-${tripCounter.current}`);
  }, [route, from, to]);

  const swap = () => {
    setFrom(to);
    setTo(from);
  };

  return (
    <div className="grid grid-cols-1 lg:grid-cols-[minmax(0,26rem)_minmax(0,1fr)] gap-6">
      <section className="space-y-4" aria-label="Plan a trip">
        <div className="space-y-1">
          <h2 className="font-display text-3xl text-parchment">Where you dey go?</h2>
          <p className="text-sm text-parchment-dim">Pick a start and a destination anywhere in Nigeria.</p>
        </div>

        <PlaceInput label="From" value={from} onChange={setFrom} near={userLocation} myLocation={myLocation} placeholder="Start, for example Ojuelegba" />

        <div className="flex justify-end -my-1">
          <button
            type="button"
            onClick={swap}
            disabled={!from && !to}
            aria-label="Swap start and destination"
            className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center rounded-md text-parchment-dim hover:text-parchment hover:bg-asphalt-raised disabled:opacity-40 focus-visible:outline-2 focus-visible:outline-danfo"
          >
            <ArrowUpDown className="w-4 h-4" />
          </button>
        </div>

        <PlaceInput label="To" value={to} onChange={setTo} near={userLocation} myLocation={myLocation} placeholder="Destination, for example Ikeja City Mall" />

        <div aria-live="polite" className="min-h-[1.5rem] text-sm">
          {loading && (
            <span className="inline-flex items-center gap-2 text-parchment-dim">
              <Loader2 className="w-4 h-4 animate-spin" aria-hidden /> Finding the road...
            </span>
          )}
          {error && <span className="text-rust">{error}</span>}
        </div>
      </section>

      <section aria-label="Route" className="min-w-0">
        {!corridor && !loading && !error && (
          <div className="rounded-md bg-asphalt-raised p-6 text-parchment-dim text-sm space-y-2">
            <p className="text-parchment">Your route will show here.</p>
            <p>
              Routes follow real roads from OpenStreetMap. Times assume free-flowing roads, so add your own allowance for Lagos traffic.
              Cues use road names for now. Landmark cues for any road are the next update, and the seeded corridors still have them.
            </p>
          </div>
        )}

        {corridor && (
          <div className="rounded-md bg-asphalt-raised overflow-hidden">
            <div className="p-5 sm:p-6 space-y-4">
              <div>
                <p className="font-display text-4xl text-parchment leading-none">
                  {formatDistance(route!.distanceMeters)}
                  <span className="text-parchment-dim text-2xl"> · {formatDuration(route!.durationSeconds)}</span>
                </p>
                <p className="text-sm text-parchment-dim mt-2 break-words">
                  {corridor.startLocation} to {corridor.endLocation}
                </p>
              </div>

              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  onClick={() => onUseTrip(corridor, true)}
                  className="min-h-[48px] px-5 rounded-md bg-danfo text-asphalt font-semibold inline-flex items-center gap-2 hover:bg-danfo-dim focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-parchment"
                >
                  <Play className="w-4 h-4" aria-hidden /> Start trip
                </button>
                <button
                  type="button"
                  onClick={() => onUseTrip(corridor, false)}
                  className="min-h-[48px] px-5 rounded-md bg-asphalt text-parchment inline-flex items-center gap-2 hover:bg-asphalt-line focus-visible:outline-2 focus-visible:outline-danfo"
                >
                  <MapIcon className="w-4 h-4" aria-hidden /> See on map
                </button>
              </div>
            </div>

            <ol className="max-h-[28rem] overflow-y-auto border-t border-asphalt-line divide-y divide-asphalt-line">
              {corridor.waypoints.map((wp) => (
                <li key={wp.id} className="px-5 sm:px-6 py-3">
                  <p className="text-parchment">{wp.pidginInstruction}</p>
                  <p className="text-xs text-parchment-dim mt-0.5">{wp.standardInstruction}</p>
                </li>
              ))}
            </ol>
          </div>
        )}
      </section>
    </div>
  );
};
