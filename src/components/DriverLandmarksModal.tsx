import React, { useCallback, useEffect, useRef, useState } from 'react';
import { X, MapPin, Check, RefreshCw } from 'lucide-react';
import { CommunityLandmark, KIND_OPTIONS, addLandmark, kindLabel, listNear, voteLandmark } from '../lib/community';
import { haversine } from '../lib/geo';

interface Fix {
  lat: number;
  lng: number;
  accuracy: number;
}

interface Props {
  isOpen: boolean;
  onClose: () => void;
  /** Called with everything the driver can see nearby, so the map can draw it. */
  onLandmarks: (list: CommunityLandmark[]) => void;
}

const NEAR_METERS = 400;
const MAX_ACCURACY = 150;

export const DriverLandmarksModal: React.FC<Props> = ({ isOpen, onClose, onLandmarks }) => {
  const [fix, setFix] = useState<Fix | null>(null);
  const [fixError, setFixError] = useState('');
  const [locating, setLocating] = useState(false);
  const [name, setName] = useState('');
  const [kind, setKind] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null);
  const [nearby, setNearby] = useState<CommunityLandmark[]>([]);
  const [loadingList, setLoadingList] = useState(false);
  const nameRef = useRef<HTMLInputElement>(null);
  // The parent passes new function objects on every render. Keep the latest in refs so opening the
  // dialog finds the location once, not once per render.
  const onCloseRef = useRef(onClose);
  const onLandmarksRef = useRef(onLandmarks);
  onCloseRef.current = onClose;
  onLandmarksRef.current = onLandmarks;

  const loadNearby = useCallback(
    async (at: { lat: number; lng: number }) => {
      setLoadingList(true);
      try {
        const list = await listNear(at.lat, at.lng);
        setNearby(list);
        onLandmarksRef.current(list);
      } catch (err) {
        setNotice({ tone: 'error', text: err instanceof Error ? err.message : 'Could not load landmarks.' });
      } finally {
        setLoadingList(false);
      }
    },
    []
  );

  const locate = useCallback(() => {
    setFixError('');
    if (!('geolocation' in navigator)) {
      setFixError('This browser cannot share your location, so you cannot mark landmarks here.');
      return;
    }
    setLocating(true);
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        const f = { lat: pos.coords.latitude, lng: pos.coords.longitude, accuracy: pos.coords.accuracy };
        setFix(f);
        setLocating(false);
        void loadNearby(f);
      },
      () => {
        setLocating(false);
        setFixError('Could not get your location. Allow location for this site in your browser, then try again.');
      },
      { enableHighAccuracy: true, timeout: 15000, maximumAge: 0 }
    );
  }, [loadNearby]);

  useEffect(() => {
    if (!isOpen) return;
    setNotice(null);
    locate();
    const t = setTimeout(() => nameRef.current?.focus(), 50);
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onCloseRef.current();
    document.addEventListener('keydown', onKey);
    return () => {
      clearTimeout(t);
      document.removeEventListener('keydown', onKey);
    };
  }, [isOpen, locate]);

  if (!isOpen) return null;

  const accurate = fix !== null && fix.accuracy <= MAX_ACCURACY;
  const canAdd = accurate && name.trim().length >= 3 && kind !== '' && !busy;

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!fix || !canAdd) return;
    setBusy(true);
    setNotice(null);
    try {
      const { merged } = await addLandmark({ name: name.trim(), kind, lat: fix.lat, lng: fix.lng });
      setNotice({
        tone: 'ok',
        text: merged
          ? 'Someone already marked this place, so your mark counts as a confirmation.'
          : 'Added. It starts speaking in directions once another driver confirms it.',
      });
      setName('');
      setKind('');
      await loadNearby(fix);
    } catch (err) {
      setNotice({ tone: 'error', text: err instanceof Error ? err.message : 'Could not add it.' });
    } finally {
      setBusy(false);
    }
  };

  const vote = async (l: CommunityLandmark, v: 'confirm' | 'gone') => {
    if (!fix) return;
    setNotice(null);
    try {
      const updated = await voteLandmark(l.id, v, fix.lat, fix.lng);
      const next = nearby.map((n) => (n.id === l.id ? updated : n)).filter((n) => n.status !== 'hidden');
      setNearby(next);
      onLandmarksRef.current(next);
      setNotice({ tone: 'ok', text: v === 'confirm' ? 'Thanks, confirmed.' : 'Thanks, noted as gone.' });
    } catch (err) {
      setNotice({ tone: 'error', text: err instanceof Error ? err.message : 'Could not save your vote.' });
    }
  };

  const close = fix
    ? nearby
        .map((l) => ({ l, d: Math.round(haversine([fix.lat, fix.lng], [l.lat, l.lng])) }))
        .filter((x) => x.d <= NEAR_METERS)
        .sort((a, b) => a.d - b.d)
    : [];

  return (
    <div className="fixed inset-0 z-50 bg-black/70 flex items-center justify-center p-4 overflow-y-auto" onClick={onClose}>
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="landmarks-title"
        className="bg-asphalt-raised rounded-md max-w-lg w-full p-6 space-y-5"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-start justify-between gap-3">
          <div>
            <h3 id="landmarks-title" className="font-display text-lg text-parchment">Landmarks from drivers</h3>
            <p className="text-sm text-parchment-dim mt-1">Mark a place you can see so other drivers hear it in their directions, or confirm one near you.</p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            className="min-h-[44px] min-w-[44px] flex items-center justify-center text-parchment-dim hover:text-parchment rounded-md hover:bg-asphalt focus-visible:outline focus-visible:outline-2 focus-visible:outline-danfo"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className="flex items-start gap-2 text-sm text-parchment-dim bg-asphalt rounded-md px-3 py-2" aria-live="polite">
          <MapPin className="w-4 h-4 text-danfo flex-shrink-0 mt-0.5" />
          <span className="flex-1">
            {locating && 'Finding your location...'}
            {!locating && fixError}
            {!locating && !fixError && fix && (accurate ? `Location found, accurate to about ${Math.round(fix.accuracy)} m.` : `Your location is only accurate to ${Math.round(fix.accuracy)} m. Wait a moment and refresh before marking a place.`)}
          </span>
          <button
            type="button"
            onClick={locate}
            className="min-h-[44px] -my-2 px-2 flex items-center gap-1 text-danfo hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-danfo rounded-md"
          >
            <RefreshCw className="w-3.5 h-3.5" />
            Refresh
          </button>
        </div>

        <form onSubmit={submit} className="space-y-3">
          <div>
            <label htmlFor="lm-name" className="text-sm text-parchment-dim block mb-1">Name people know it by</label>
            <input
              id="lm-name"
              ref={nameRef}
              value={name}
              onChange={(e) => setName(e.target.value)}
              maxLength={60}
              autoComplete="off"
              placeholder="Conoil or Ojuelegba Bus Stop"
              className="w-full min-h-[44px] rounded-md bg-asphalt border border-asphalt-line px-3 text-parchment placeholder:text-parchment-dim/60 focus-visible:outline focus-visible:outline-2 focus-visible:outline-danfo"
            />
          </div>

          <fieldset>
            <legend className="text-sm text-parchment-dim mb-1">What is it</legend>
            <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
              {KIND_OPTIONS.map((k) => (
                <button
                  key={k.id}
                  type="button"
                  aria-pressed={kind === k.id}
                  onClick={() => setKind(k.id)}
                  className={`min-h-[44px] px-3 rounded-md text-sm text-left transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-danfo ${
                    kind === k.id ? 'bg-danfo text-asphalt font-semibold' : 'bg-asphalt text-parchment-dim hover:text-parchment'
                  }`}
                >
                  {k.label}
                </button>
              ))}
            </div>
          </fieldset>

          <button
            type="submit"
            disabled={!canAdd}
            className="w-full min-h-[44px] rounded-md bg-danfo hover:bg-danfo-dim text-asphalt font-semibold text-sm flex items-center justify-center gap-1.5 transition-colors disabled:opacity-50 disabled:cursor-not-allowed focus-visible:outline focus-visible:outline-2 focus-visible:outline-parchment"
          >
            <Check className="w-4 h-4" />
            {busy ? 'Adding...' : 'Mark this spot'}
          </button>
        </form>

        {notice && (
          <p role="status" className={`text-sm rounded-md px-3 py-2 ${notice.tone === 'ok' ? 'bg-asphalt text-leaf' : 'bg-asphalt text-rust'}`}>
            {notice.text}
          </p>
        )}

        <div className="space-y-2">
          <h4 className="font-display text-base text-parchment">Near you</h4>
          {loadingList && <p className="text-sm text-parchment-dim">Looking...</p>}
          {!loadingList && fix && close.length === 0 && <p className="text-sm text-parchment-dim">No driver landmarks within {NEAR_METERS} m yet. Be the first to mark one.</p>}
          <ul className="space-y-2">
            {close.map(({ l, d }) => (
              <li key={l.id} className="bg-asphalt rounded-md p-3 space-y-2">
                <div>
                  <p className="text-parchment font-medium">{l.name}</p>
                  <p className="text-sm text-parchment-dim">
                    {kindLabel(l.kind)}, {d} m away. {l.status === 'confirmed' ? `Confirmed by ${l.confirms} drivers.` : 'Needs one more driver to confirm.'}
                  </p>
                </div>
                <div className="flex gap-2">
                  <button
                    type="button"
                    onClick={() => vote(l, 'confirm')}
                    aria-pressed={l.myVote === 'confirm'}
                    className={`flex-1 min-h-[44px] rounded-md text-sm font-medium focus-visible:outline focus-visible:outline-2 focus-visible:outline-danfo ${l.myVote === 'confirm' ? 'bg-leaf text-asphalt' : 'bg-asphalt-raised text-parchment hover:bg-asphalt-line'}`}
                  >
                    Still here
                  </button>
                  <button
                    type="button"
                    onClick={() => vote(l, 'gone')}
                    aria-pressed={l.myVote === 'gone'}
                    className={`flex-1 min-h-[44px] rounded-md text-sm font-medium focus-visible:outline focus-visible:outline-2 focus-visible:outline-danfo ${l.myVote === 'gone' ? 'bg-rust text-parchment' : 'bg-asphalt-raised text-parchment hover:bg-asphalt-line'}`}
                  >
                    Gone
                  </button>
                </div>
              </li>
            ))}
          </ul>
        </div>
      </div>
    </div>
  );
};
