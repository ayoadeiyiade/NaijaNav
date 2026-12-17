import { Landmark } from '../types';

/** Client side of the driver landmarks feature. */

export type Vote = 'confirm' | 'gone';

export interface CommunityLandmark {
  id: string;
  name: string;
  kind: string;
  lat: number;
  lng: number;
  createdAt: number;
  confirms: number;
  gone: number;
  status: 'pending' | 'confirmed' | 'hidden';
  mine: boolean;
  myVote: Vote | null;
}

export const KIND_OPTIONS: { id: string; label: string }[] = [
  { id: 'bus', label: 'Bus stop' },
  { id: 'fuel', label: 'Filling station' },
  { id: 'bank', label: 'Bank' },
  { id: 'church', label: 'Church' },
  { id: 'mosque', label: 'Mosque' },
  { id: 'market', label: 'Market' },
  { id: 'mall', label: 'Mall or supermarket' },
  { id: 'hospital', label: 'Hospital or clinic' },
  { id: 'school', label: 'School' },
  { id: 'hotel', label: 'Hotel' },
  { id: 'police', label: 'Police station' },
  { id: 'pharmacy', label: 'Pharmacy' },
  { id: 'eatery', label: 'Eatery' },
  { id: 'bridge', label: 'Bridge' },
];

export const kindLabel = (id: string) => KIND_OPTIONS.find((k) => k.id === id)?.label || 'Landmark';

const CATEGORY: Record<string, Landmark['category']> = {
  bus: 'bus_stop', fuel: 'filling_station', bank: 'bank', church: 'church_mosque', mosque: 'church_mosque',
  market: 'market', mall: 'mall', hospital: 'hospital', school: 'school', hotel: 'hotel', police: 'police',
  pharmacy: 'eatery', eatery: 'eatery', bridge: 'bridge',
};

/** Make a driver landmark look like any other landmark so the map can draw it. */
export function toMapLandmark(l: CommunityLandmark): Landmark {
  return {
    id: `cmty-${l.id}`,
    name: l.name,
    category: CATEGORY[l.kind] || 'church_mosque',
    corridorId: 'community',
    lat: l.lat,
    lng: l.lng,
    description: l.status === 'confirmed' ? `${l.name}, marked by drivers.` : `${l.name}, marked by a driver and waiting for a second to confirm.`,
    localPhraseCue: '',
  };
}

const KEY = 'naijanav-device';
let memoryId: string | null = null;
const randomId = () => {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
};

/** A random id kept in this browser so votes count once per driver. It is not tied to a name or number. */
export function deviceId(): string {
  try {
    let v = localStorage.getItem(KEY);
    if (!v || !/^[A-Za-z0-9_-]{16,64}$/.test(v)) {
      v = randomId();
      localStorage.setItem(KEY, v);
    }
    return v;
  } catch {
    return (memoryId ||= randomId());
  }
}

async function call<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, { ...init, headers: { 'content-type': 'application/json', 'x-device-id': deviceId(), ...(init?.headers || {}) } });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.success === false) throw new Error(data.message || 'Something went wrong. Try again.');
  return data as T;
}

export async function communityEnabled(): Promise<boolean> {
  try {
    const res = await fetch('/api/community/status');
    return res.ok && Boolean((await res.json()).enabled);
  } catch {
    return false;
  }
}

export async function listNear(lat: number, lng: number, halfSpan = 0.006): Promise<CommunityLandmark[]> {
  const q = new URLSearchParams({ minLat: String(lat - halfSpan), maxLat: String(lat + halfSpan), minLng: String(lng - halfSpan), maxLng: String(lng + halfSpan) });
  return (await call<{ landmarks: CommunityLandmark[] }>(`/api/community/landmarks?${q}`)).landmarks;
}

export async function addLandmark(input: { name: string; kind: string; lat: number; lng: number }): Promise<{ landmark: CommunityLandmark; merged: boolean }> {
  return call('/api/community/landmarks', { method: 'POST', body: JSON.stringify(input) });
}

export async function voteLandmark(id: string, vote: Vote, lat: number, lng: number): Promise<CommunityLandmark> {
  return (await call<{ landmark: CommunityLandmark }>(`/api/community/landmarks/${id}/vote`, { method: 'POST', body: JSON.stringify({ vote, lat, lng }) })).landmark;
}
