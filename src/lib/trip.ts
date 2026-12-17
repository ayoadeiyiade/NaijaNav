import { RouteCorridor, RouteResult, RouteStep, Waypoint, Place } from '../types';
import { LatLng, decimate, boundsOf } from './geo';

export function formatDistance(meters: number): string {
  if (meters < 1000) return `${Math.max(10, Math.round(meters / 10) * 10)} m`;
  const km = meters / 1000;
  return `${km < 10 ? km.toFixed(1) : Math.round(km)} km`;
}

/** Same distance, spoken the way a driver would say it. */
export function spokenDistance(meters: number): string {
  if (meters < 1000) return `${Math.max(10, Math.round(meters / 10) * 10)} metres`;
  const km = meters / 1000;
  return `${km < 10 ? km.toFixed(1) : Math.round(km)} kilometres`;
}

export function formatDuration(seconds: number): string {
  const mins = Math.max(1, Math.round(seconds / 60));
  if (mins < 60) return `${mins} min`;
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return m === 0 ? `${h} hr` : `${h} hr ${m} min`;
}

const ORDINALS = ['', 'first', 'second', 'third', 'fourth', 'fifth', 'sixth'];

function side(modifier: string): 'left' | 'right' | '' {
  if (modifier.includes('left')) return 'left';
  if (modifier.includes('right')) return 'right';
  return '';
}

function road(step: RouteStep): string {
  return step.name.trim();
}

export interface Cue {
  standard: string;
  pidgin: string;
}

/**
 * Build the instruction for one maneuver. These are spoken when the driver
 * reaches the maneuver point. Distance-ahead warnings need live GPS and come
 * later; the wording here is deliberately plain and checked by tests.
 */
export function buildCue(step: RouteStep, destination: string, isLast: boolean): Cue {
  const name = road(step);
  const onto = name ? ` onto ${name}` : '';
  const enter = name ? ` enter ${name}` : '';
  const dir = side(step.modifier);
  const leg = !isLast && step.distanceMeters >= 50 ? ` Then follow am for ${spokenDistance(step.distanceMeters)}.` : '';
  const legStd = !isLast && step.distanceMeters >= 50 ? ` Continue for ${formatDistance(step.distanceMeters)}.` : '';

  if (step.type === 'arrive' || isLast) {
    const where = dir ? ` on your ${dir}` : '';
    return {
      standard: `You have arrived at ${destination}${where ? `, destination${where}` : ''}.`,
      pidgin: `You don reach ${destination}.${dir ? ` E dey your ${dir}.` : ''}`,
    };
  }

  if (step.type === 'depart') {
    return {
      standard: `Start driving${name ? ` on ${name}` : ''}.${legStd}`,
      pidgin: `We don start. Follow ${name || 'the road'} go front.${leg}`,
    };
  }

  if (step.type === 'roundabout' || step.type === 'rotary' || step.type === 'roundabout turn') {
    const n = step.exit && step.exit >= 1 && step.exit <= 6 ? ORDINALS[step.exit] : '';
    return {
      standard: `At the roundabout, take ${n ? `the ${n}` : 'the'} exit${onto}.${legStd}`,
      pidgin: `Reach the roundabout, take the ${n ? `${n} ` : ''}exit${enter}.${leg}`,
    };
  }

  if (step.type === 'fork') {
    const s = dir || 'straight';
    return {
      standard: `Keep ${s} at the fork${onto}.${legStd}`,
      pidgin: dir ? `Road don split. Keep ${dir}${enter}.${leg}` : `Road don split. Go straight${enter}.${leg}`,
    };
  }

  if (step.type === 'on ramp' || step.type === 'off ramp') {
    return {
      standard: `Take the ramp${onto}.${legStd}`,
      pidgin: `Join the ramp${name ? ` go ${name}` : ''}.${leg}`,
    };
  }

  if (step.type === 'merge') {
    return {
      standard: `Merge${onto}.${legStd}`,
      pidgin: `Join ${name || 'the main road'} make you merge well.${leg}`,
    };
  }

  if (step.type === 'end of road') {
    return {
      standard: `At the end of the road, turn ${dir || 'around'}${onto}.${legStd}`,
      pidgin: `Where the road finish, turn ${dir || 'back'}${enter}.${leg}`,
    };
  }

  if (step.modifier === 'uturn') {
    return { standard: `Make a U-turn${onto}.${legStd}`, pidgin: `Turn back make you face where you come from.${leg}` };
  }

  if (step.type === 'turn' || step.type === 'ramp') {
    if (step.modifier.startsWith('slight') && dir) {
      return {
        standard: `Bear ${dir}${onto}.${legStd}`,
        pidgin: `Bend small to the ${dir}${enter}.${leg}`,
      };
    }
    if (step.modifier.startsWith('sharp') && dir) {
      return {
        standard: `Make a sharp ${dir}${onto}.${legStd}`,
        pidgin: `Turn hard ${dir}${enter}.${leg}`,
      };
    }
    if (dir) {
      return { standard: `Turn ${dir}${onto}.${legStd}`, pidgin: `Turn ${dir}${enter}.${leg}` };
    }
  }

  // "new name", "continue", "notification" and anything we do not know: keep going.
  return {
    standard: `Continue${name ? ` on ${name}` : ' straight'}.${legStd}`,
    pidgin: `Keep going for front${name ? `, ${name}` : ''}.${leg}`,
  };
}

/** Turn a routing result into the corridor shape the HUD, voice and map already understand. */
export function routeToCorridor(route: RouteResult, from: Place, to: Place, id: string): RouteCorridor {
  const geometry: LatLng[] = [];
  route.steps.forEach((s) => {
    s.geometry.forEach((pt, i) => {
      const last = geometry[geometry.length - 1];
      if (i === 0 && last && last[0] === pt[0] && last[1] === pt[1]) return;
      geometry.push(pt);
    });
  });

  const waypoints: Waypoint[] = route.steps.map((s, i) => {
    const isLast = i === route.steps.length - 1;
    const cue = buildCue(s, to.name, isLast);
    return {
      id: `${id}-wp-${i}`,
      lat: s.location[0],
      lng: s.location[1],
      label: cue.standard,
      standardInstruction: cue.standard,
      pidginInstruction: cue.pidgin,
      distanceToNextMeters: isLast ? 0 : Math.round(s.distanceMeters),
      path: s.geometry,
    };
  });

  const b = boundsOf(geometry.length ? geometry : [[from.lat, from.lng]]);
  return {
    id,
    name: `${from.name} to ${to.name}`,
    city: '',
    startLocation: from.name,
    endLocation: to.name,
    distanceKm: Math.round(route.distanceMeters / 100) / 10,
    estMinutes: Math.max(1, Math.round(route.durationSeconds / 60)),
    description: 'Computed from OpenStreetMap roads.',
    waypoints,
    center: { lat: (b.minLat + b.maxLat) / 2, lng: (b.minLng + b.maxLng) / 2 },
    zoom: 12,
    geometry: decimate(geometry, 8),
    isTrip: true,
  };
}
