import React, { useMemo, useState, useEffect } from 'react';
import { MapContainer as LeafletMap, TileLayer, Marker, Popup, Polyline, ZoomControl, Circle, useMap, useMapEvents } from 'react-leaflet';
import L from 'leaflet';
import { RouteCorridor, Landmark, RoadHazard, UserReport } from '../types';
import { MapPin, Compass, Sparkles, LocateFixed } from 'lucide-react';
import { pointAlong } from '../lib/geo';

interface MapContainerProps {
  corridor: RouteCorridor;
  landmarks: Landmark[];
  hazards: RoadHazard[];
  currentWaypointIndex: number;
  simulationProgress: number; // 0 to 1
  isSimulating: boolean;
  onSelectLandmark: (landmark: Landmark) => void;
  onSelectHazard: (hazard: RoadHazard) => void;
  reports: UserReport[];
  onVerifyReport: (reportId: string) => void;
  /** Real device position while following live, for the accuracy circle. */
  liveFix?: { lat: number; lng: number; accuracy: number } | null;
  /** Where to draw the car during live driving: on the road when on route, at the raw fix when off it. */
  liveVehicle?: [number, number] | null;
}

/** Keeps the car in view while driving. Dragging the map hands control back to the driver. */
function FollowCamera({ target, follow, onUserPan }: { target: [number, number]; follow: boolean; onUserPan: () => void }) {
  const map = useMap();
  useMapEvents({ dragstart: onUserPan });
  useEffect(() => {
    if (!follow) return;
    map.setView(target, Math.max(map.getZoom(), 16), { animate: true, duration: 0.6 });
  }, [target[0], target[1], follow]);
  return null;
}

function timeAgo(iso: string): string {
  const mins = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 60000));
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins} min ago`;
  const hrs = Math.round(mins / 60);
  if (hrs < 24) return `${hrs} hr ago`;
  return `${Math.round(hrs / 24)} d ago`;
}

/**
 * Small DOM-based marker icons instead of Leaflet's default image markers.
 * Leaflet's default marker images don't resolve correctly under Vite's
 * bundling without extra asset-path config, and a plain colored div is
 * simpler and matches the app's black/white visual style anyway.
 */
function dotIcon(bg: string, size: number, glyph?: string) {
  return L.divIcon({
    className: '',
    html: `<div style="
      width:${size}px;height:${size}px;border-radius:9999px;background:${bg};
      border:2px solid white;box-shadow:0 1px 4px rgba(0,0,0,0.4);
      display:flex;align-items:center;justify-content:center;
      font-size:${Math.floor(size * 0.55)}px;line-height:1;
    ">${glyph || ''}</div>`,
    iconSize: [size, size],
    iconAnchor: [size / 2, size / 2],
  });
}

export const MapContainer: React.FC<MapContainerProps> = ({
  corridor,
  landmarks,
  hazards,
  currentWaypointIndex,
  simulationProgress,
  onSelectLandmark,
  onSelectHazard,
  reports,
  onVerifyReport,
  liveFix = null,
  liveVehicle = null,
}) => {
  const [follow, setFollow] = useState(true);
  // Each time live driving starts, the camera follows the car again.
  useEffect(() => {
    if (liveVehicle) return;
    setFollow(true);
  }, [liveVehicle === null]);

  const waypoints = corridor.waypoints;
  const currentWp = waypoints[currentWaypointIndex] || waypoints[0];
  const nextWp = waypoints[Math.min(currentWaypointIndex + 1, waypoints.length - 1)];

  // Simulated vehicle position: straight-line interpolation between waypoint
  // coordinates, not snapped to actual roads. Fine for a scripted demo of a
  // seeded corridor; would need real routing (e.g. an OSRM route polyline)
  // before this represents live, road-following driving.
  // Computed trips carry the real road line for each leg, so the car follows the road.
  // Seeded corridors have no road geometry and still interpolate in a straight line.
  const [vehicleLat, vehicleLng] =
    currentWp.path && currentWp.path.length > 1
      ? pointAlong(currentWp.path, simulationProgress)
      : [
          currentWp.lat + (nextWp.lat - currentWp.lat) * simulationProgress,
          currentWp.lng + (nextWp.lng - currentWp.lng) * simulationProgress,
        ];

  const [mapLat, mapLng]: [number, number] = liveVehicle || [vehicleLat, vehicleLng];

  const routeLine = useMemo<[number, number][]>(
    () => corridor.geometry || waypoints.map((wp) => [wp.lat, wp.lng] as [number, number]),
    [corridor.geometry, waypoints]
  );
  const destination = corridor.isTrip ? routeLine[routeLine.length - 1] : null;
  const destinationIcon = useMemo(() => dotIcon('#2fa866', 28, '🏁'), []);

  const vehicleIcon = useMemo(() => dotIcon('#000000', 34, '🚗'), []);
  const landmarkIcon = useMemo(() => dotIcon('#171717', 26, '📍'), []);
  // Driver reports get a rust-red dot with a "!" so they read differently
  // from seeded hazards (amber or red with a warning sign).
  const reportIcon = useMemo(() => dotIcon('#e2512b', 24, '<b>!</b>'), []);
  const hazardIcon = (severity: string) => dotIcon(severity === 'critical' ? '#dc2626' : '#d97706', 26, '⚠️');

  return (
    <div className="relative w-full h-[calc(100vh-10rem)] min-h-[480px] rounded-md overflow-hidden bg-asphalt-raised flex flex-col">
      <div className="absolute top-4 left-4 z-[500] flex flex-wrap items-center gap-2 pointer-events-none">
        <div className="bg-asphalt/90 backdrop-blur-sm px-3.5 py-2 rounded-md flex items-center space-x-2 pointer-events-auto">
          <Compass className="w-4 h-4 text-danfo" />
          <span className="text-sm font-medium text-parchment">{corridor.name}</span>
          <span className="text-xs text-parchment-dim">({corridor.distanceKm} km)</span>
        </div>
        <div className="bg-danfo text-asphalt px-3 py-1.5 rounded-md text-xs font-semibold flex items-center space-x-1.5 pointer-events-auto">
          <Sparkles className="w-3.5 h-3.5" />
          <span>{corridor.isTrip ? `${landmarks.length} ${landmarks.length === 1 ? 'landmark' : 'landmarks'} near this road` : `${landmarks.length} landmarks seeded`}</span>
        </div>
        <div className="bg-rust text-parchment px-3 py-1.5 rounded-md text-xs font-semibold pointer-events-auto">
          {reports.length} driver {reports.length === 1 ? 'report' : 'reports'}
        </div>
      </div>

      <div className="flex-1 relative">
        <LeafletMap
          key={corridor.id}
          bounds={routeLine}
          boundsOptions={{ padding: [70, 70] }}
          zoomControl={false}
          style={{ width: '100%', height: '100%' }}
          scrollWheelZoom
        >
          {/* Standard OpenStreetMap tiles: no key or account needed. The dark
              look comes from a CSS filter on .leaflet-tile-pane (see
              index.css), not from a different tile provider. */}
          <TileLayer
            attribution='&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors'
            url="https://tile.openstreetmap.org/{z}/{x}/{y}.png"
            maxZoom={19}
          />
          <ZoomControl position="bottomright" />

          <Polyline positions={routeLine} pathOptions={{ color: '#FFC233', weight: 4, opacity: 0.9 }} />

          {destination && (
            <Marker position={destination} icon={destinationIcon}>
              <Popup>{corridor.endLocation}</Popup>
            </Marker>
          )}

          {liveFix && liveFix.accuracy > 0 && (
            <Circle center={[liveFix.lat, liveFix.lng]} radius={Math.min(liveFix.accuracy, 200)} pathOptions={{ color: '#2fa866', weight: 1, fillOpacity: 0.12 }} />
          )}
          {liveVehicle && <FollowCamera target={liveVehicle} follow={follow} onUserPan={() => setFollow(false)} />}

          <Marker position={[mapLat, mapLng]} icon={vehicleIcon}>
            <Popup>Current vehicle position</Popup>
          </Marker>

          {landmarks.map((lm) => (
            <Marker
              key={lm.id}
              position={[lm.lat, lm.lng]}
              icon={landmarkIcon}
              eventHandlers={{ click: () => onSelectLandmark(lm) }}
            >
              <Popup>
                <strong>{lm.name}</strong>
                <br />
                {lm.description}
              </Popup>
            </Marker>
          ))}

          {hazards.map((hz) => (
            <Marker
              key={hz.id}
              position={[hz.lat, hz.lng]}
              icon={hazardIcon(hz.severity)}
              eventHandlers={{ click: () => onSelectHazard(hz) }}
            >
              <Popup>
                <strong>{hz.title}</strong>
                <br />
                {hz.description}
              </Popup>
            </Marker>
          ))}

          {reports.map((rep) => (
            <Marker key={rep.id} position={[rep.lat, rep.lng]} icon={reportIcon}>
              <Popup>
                <div className="space-y-1" style={{ minWidth: 200 }}>
                  <div style={{ color: '#e2512b', fontSize: 12 }}>
                    Driver report, {timeAgo(rep.timestamp)}
                  </div>
                  <strong>{rep.title}</strong>
                  {rep.pidginTranscription && <div>{rep.pidginTranscription}</div>}
                  <div style={{ fontSize: 12, opacity: 0.8 }}>
                    {rep.reporterAlias}, {rep.verifiedCount} verified
                  </div>
                  <button
                    onClick={() => onVerifyReport(rep.id)}
                    style={{
                      marginTop: 4,
                      padding: '4px 10px',
                      borderRadius: 4,
                      background: '#ffc233',
                      color: '#15130f',
                      fontWeight: 600,
                      fontSize: 12,
                      cursor: 'pointer',
                    }}
                  >
                    Verify
                  </button>
                </div>
              </Popup>
            </Marker>
          ))}
        </LeafletMap>
        {liveVehicle && !follow && (
          <button
            onClick={() => setFollow(true)}
            className="absolute bottom-4 left-4 z-[500] min-h-[44px] px-4 rounded-md bg-danfo text-asphalt text-sm font-semibold flex items-center space-x-2 shadow"
          >
            <LocateFixed className="w-4 h-4" />
            <span>Recentre</span>
          </button>
        )}
      </div>

      {landmarks.length > 0 && (
      <div className="bg-asphalt-raised p-3 overflow-x-auto flex items-center space-x-2 z-[500]">
        <span className="text-xs text-parchment-dim whitespace-nowrap pl-2 flex items-center space-x-1">
          <MapPin className="w-3.5 h-3.5" />
          <span>Landmarks</span>
        </span>
        {landmarks.map((lm) => (
          <button
            key={lm.id}
            onClick={() => onSelectLandmark(lm)}
            className="flex-shrink-0 px-3 py-1.5 rounded bg-asphalt hover:bg-asphalt-line text-parchment text-xs font-medium transition-colors"
          >
            {lm.name}
          </button>
        ))}
      </div>
      )}
    </div>
  );
};
