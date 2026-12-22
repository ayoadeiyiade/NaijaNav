import React, { useState, useEffect, useRef } from 'react';
import { RouteCorridor, Landmark, RoadHazard, UserReport, VoiceStyle, Place } from './types';
import { SEEDED_CORRIDORS } from './data/corridors';
import { SEEDED_LANDMARKS } from './data/landmarks';
import { SEEDED_HAZARDS } from './data/hazards';

import { Navbar } from './components/Navbar';
import { MapContainer } from './components/MapContainer';
import { NavigationHUD } from './components/NavigationHUD';
import { HistoricalIntelligencePanel } from './components/HistoricalIntelligencePanel';
import { CorridorSelector } from './components/CorridorSelector';
import { ReportMatterModal } from './components/ReportMatterModal';
import { AudioPhraseBankModal } from './components/AudioPhraseBankModal';
import { ContributorLeaderboard } from './components/ContributorLeaderboard';
import { TripPlanner } from './components/TripPlanner';
import { DriverLandmarksModal } from './components/DriverLandmarksModal';
import { CommunityLandmark, communityEnabled, listNear, toMapLandmark } from './lib/community';
import { announcePidginCue, playAlertChime, speakPidginPhonetic } from './lib/audioEngine';
import { nearPolyline, haversine } from './lib/geo';
import { useLiveFollow } from './lib/useLiveFollow';
import { Fix, FollowUpdate } from './lib/follow';
import { rerouteFrom } from './lib/reroute';

export default function App() {
  // Corridors & Active State
  const [corridors, setCorridors] = useState<RouteCorridor[]>(SEEDED_CORRIDORS);
  const [activeCorridorId, setActiveCorridorId] = useState<string>('ikorodu-road');
  const [landmarks, setLandmarks] = useState<Landmark[]>(SEEDED_LANDMARKS);
  const [hazards, setHazards] = useState<RoadHazard[]>(SEEDED_HAZARDS);
  const [reports, setReports] = useState<UserReport[]>([]);

  // Simulation & Driving State
  const [currentWaypointIndex, setCurrentWaypointIndex] = useState<number>(0);
  const [simulationProgress, setSimulationProgress] = useState<number>(0);
  const [isSimulating, setIsSimulating] = useState<boolean>(false);
  const [simSpeedMultiplier, setSimSpeedMultiplier] = useState<number>(1);
  const [voiceEnabled, setVoiceEnabled] = useState<boolean>(true);
  const [pidginVoiceAccent, setPidginVoiceAccent] = useState<VoiceStyle>('Lagos Standard');

  // Active View Tabs & Modals
  const [activeTab, setActiveTab] = useState<'plan' | 'map' | 'hazards' | 'corridors'>('plan');
  // The most recently computed trip. It plays through the same HUD and voice as a seeded corridor.
  const [tripCorridor, setTripCorridor] = useState<RouteCorridor | null>(null);
  const [isReportModalOpen, setIsReportModalOpen] = useState<boolean>(false);
  const [isPhraseBankOpen, setIsPhraseBankOpen] = useState<boolean>(false);
  const [isLeaderboardOpen, setIsLeaderboardOpen] = useState<boolean>(false);
  const [isLandmarksOpen, setIsLandmarksOpen] = useState<boolean>(false);
  // Driver-added landmarks. The server says whether the feature is on; without a database it stays off.
  const [communityOn, setCommunityOn] = useState<boolean>(false);
  const [communityList, setCommunityList] = useState<CommunityLandmark[]>([]);

  const [, setSelectedLandmark] = useState<Landmark | null>(null);
  const [selectedHazard, setSelectedHazard] = useState<RoadHazard | null>(null);

  // Real device location for "Report Matter" pins. null until we get a
  // successful fix (or the user denies/lacks geolocation), at which point
  // we fall back to the active corridor's center point rather than a
  // hardcoded coordinate. The previous build always dropped pins near
  // Ikorodu Road regardless of which corridor was active.
  const [userLocation, setUserLocation] = useState<{ lat: number; lng: number } | null>(null);
  const [locationDenied, setLocationDenied] = useState<boolean>(false);

  useEffect(() => {
    if (!('geolocation' in navigator)) {
      setLocationDenied(true);
      return;
    }
    navigator.geolocation.getCurrentPosition(
      (pos) => setUserLocation({ lat: pos.coords.latitude, lng: pos.coords.longitude }),
      () => setLocationDenied(true),
      { enableHighAccuracy: false, timeout: 8000 }
    );
  }, []);

  const activeCorridor =
    tripCorridor && tripCorridor.id === activeCorridorId
      ? tripCorridor
      : corridors.find((c) => c.id === activeCorridorId) || corridors[0];
  const activeWaypoints = activeCorridor.waypoints;
  const currentWaypoint = activeWaypoints[currentWaypointIndex] || activeWaypoints[0];
  const nextWaypoint = activeWaypoints[currentWaypointIndex + 1];

  const currentLandmark =
    landmarks.find((l) => l.id === currentWaypoint.landmarkId) ||
    activeCorridor.tripLandmarks?.find((l) => l.id === currentWaypoint.landmarkId);
  const currentHazard = hazards.find((h) => h.id === currentWaypoint.hazardId);

  // A seeded corridor owns its landmarks, hazards and reports by id. A computed trip
  // has none of its own, so it shows whatever sits within 400 m of the real road line.
  const tripLine = activeCorridor.isTrip ? activeCorridor.geometry || [] : null;
  const roadLine: [number, number][] = tripLine && tripLine.length ? tripLine : activeWaypoints.map((w) => [w.lat, w.lng]);
  const driverPins: Landmark[] = nearPolyline<Landmark>(communityList.map((l) => toMapLandmark(l)), roadLine, 400);
  const baseLandmarks: Landmark[] = tripLine
    ? [...nearPolyline(landmarks, tripLine, 400), ...(activeCorridor.tripLandmarks || [])]
    : landmarks.filter((l) => l.corridorId === activeCorridor.id);
  const corridorLandmarks = [...baseLandmarks, ...driverPins.filter((d) => !baseLandmarks.some((b) => b.id === d.id))];
  const corridorHazards = tripLine
    ? nearPolyline(hazards, tripLine, 400)
    : hazards.filter((h) => h.corridorId === activeCorridor.id);
  const corridorReports = tripLine
    ? nearPolyline(reports, tripLine, 400)
    : reports.filter((r) => r.corridorId === activeCorridor.id);

  const reportLocation = userLocation || activeCorridor.center;
  // Reports are stored against a seeded corridor id. On a computed trip, file the report under
  // the nearest seeded corridor if one is within 2 km, otherwise under 'open-road'. Trips find
  // reports by distance, so either way it shows up for the next driver on that road.
  const reportCorridorId = (() => {
    if (!activeCorridor.isTrip) return activeCorridor.id;
    let best: { id: string; d: number } | null = null;
    for (const c of corridors) {
      for (const w of c.waypoints) {
        const d = haversine([reportLocation.lat, reportLocation.lng], [w.lat, w.lng]);
        if (!best || d < best.d) best = { id: c.id, d };
      }
    }
    return best && best.d < 2000 ? best.id : 'open-road';
  })();
  const locationIsPrecise = Boolean(userLocation);

  useEffect(() => {
    void communityEnabled().then(setCommunityOn);
  }, []);

  // Pull driver landmarks along the active road so they show on the map. A long trip is sampled at a few points.
  useEffect(() => {
    if (!communityOn || activeTab !== 'map') return;
    const line: [number, number][] = activeCorridor.geometry?.length ? activeCorridor.geometry : activeCorridor.waypoints.map((w) => [w.lat, w.lng]);
    const n = Math.min(6, line.length);
    const samples = Array.from({ length: n }, (_, i) => line[Math.round((i * (line.length - 1)) / Math.max(1, n - 1))]);
    let cancelled = false;
    Promise.all(samples.map(([lat, lng]) => listNear(lat, lng, 0.03).catch(() => [] as CommunityLandmark[]))).then((lists) => {
      if (cancelled) return;
      const byId = new Map<string, CommunityLandmark>();
      lists.flat().forEach((l) => byId.set(l.id, l));
      setCommunityList((prev) => {
        // Keep anything the modal just loaded or changed.
        prev.forEach((l) => byId.set(l.id, l));
        return [...byId.values()];
      });
    });
    return () => {
      cancelled = true;
    };
  }, [communityOn, activeTab, activeCorridor.id]);

  const handleCommunityLandmarks = (list: CommunityLandmark[]) =>
    setCommunityList((prev) => {
      const byId = new Map<string, CommunityLandmark>(prev.map((l): [string, CommunityLandmark] => [l.id, l]));
      list.forEach((l) => byId.set(l.id, l));
      return [...byId.values()].filter((l) => l.status !== 'hidden');
    });

  // Fetch API server data on boot
  useEffect(() => {
    async function loadBackendData() {
      try {
        const [cRes, lRes, hRes, rRes] = await Promise.all([
          fetch('/api/corridors').then((r) => r.json()).catch(() => ({ corridors: SEEDED_CORRIDORS })),
          fetch('/api/landmarks').then((r) => r.json()).catch(() => ({ landmarks: SEEDED_LANDMARKS })),
          fetch('/api/hazards').then((r) => r.json()).catch(() => ({ hazards: SEEDED_HAZARDS })),
          fetch('/api/reports').then((r) => r.json()).catch(() => ({ reports: [] })),
        ]);

        if (cRes.corridors) setCorridors(cRes.corridors);
        if (lRes.landmarks) setLandmarks(lRes.landmarks);
        if (hRes.hazards) setHazards(hRes.hazards);
        if (rRes.reports) setReports(rRes.reports);
      } catch (err) {
        console.warn('Backend server loading fallback:', err);
      }
    }
    loadBackendData();
  }, []);

  // Keep driver reports fresh. Re-fetch every 30 seconds while the tab is
  // visible, and once more whenever the tab regains focus, so a report
  // someone else submits shows up without a manual refresh.
  useEffect(() => {
    let cancelled = false;

    async function refreshReports() {
      if (document.visibilityState !== 'visible') return;
      try {
        const res = await fetch('/api/reports');
        if (!res.ok) return;
        const data = await res.json();
        if (!cancelled && Array.isArray(data.reports)) setReports(data.reports);
      } catch {
        // Network blip: keep showing what we already have.
      }
    }

    const interval = setInterval(refreshReports, 30000);
    document.addEventListener('visibilitychange', refreshReports);

    return () => {
      cancelled = true;
      clearInterval(interval);
      document.removeEventListener('visibilitychange', refreshReports);
    };
  }, []);

  // Route Simulation Timer Loop
  useEffect(() => {
    if (!isSimulating) return;

    const interval = setInterval(() => {
      setSimulationProgress((prev) => {
        const next = prev + 0.04 * simSpeedMultiplier;
        if (next >= 1) {
          if (currentWaypointIndex < activeWaypoints.length - 1) {
            const newIndex = currentWaypointIndex + 1;
            setCurrentWaypointIndex(newIndex);

            if (voiceEnabled) {
              const wp = activeWaypoints[newIndex];
              announcePidginCue(wp.pidginInstruction, pidginVoiceAccent);
            }
            return 0;
          } else {
            setIsSimulating(false);
            return 1;
          }
        }
        return next;
      });
    }, 200);

    return () => clearInterval(interval);
  }, [isSimulating, currentWaypointIndex, activeWaypoints, simSpeedMultiplier, voiceEnabled, pidginVoiceAccent]);

  const handleSelectCorridor = (corridorId: string) => {
    setLiveActive(false);
    setActiveCorridorId(corridorId);
    setCurrentWaypointIndex(0);
    setSimulationProgress(0);
    setIsSimulating(false);
    setActiveTab('map');
  };

  const handleUseTrip = (trip: RouteCorridor, start: boolean) => {
    setLiveActive(false);
    setTripCorridor(trip);
    setActiveCorridorId(trip.id);
    setCurrentWaypointIndex(0);
    setSimulationProgress(0);
    setIsSimulating(start);
    setActiveTab('map');
    if (start && voiceEnabled && trip.waypoints[0]) {
      announcePidginCue(trip.waypoints[0].pidginInstruction, pidginVoiceAccent);
    }
  };

  // Live GPS following. The map and the HUD read the same index and progress the simulation uses,
  // so playback and real driving share one display.
  const [liveActive, setLiveActive] = useState<boolean>(false);
  const [rerouting, setRerouting] = useState<boolean>(false);
  const [liveNote, setLiveNote] = useState<string>('');
  const rerouteCount = useRef(0);
  const lastRerouteAt = useRef(0);
  const reroutingRef = useRef(false);
  const lastFixRef = useRef<Fix | null>(null);
  const liveStatusRef = useRef<string>('idle');
  const corridorRef = useRef(activeCorridor);
  corridorRef.current = activeCorridor;
  const voiceRef = useRef({ on: voiceEnabled, accent: pidginVoiceAccent });
  voiceRef.current = { on: voiceEnabled, accent: pidginVoiceAccent };

  // Live cues skip the server round trip the playback cues use: a turn warning has to start at once.
  const speak = (text: string) => {
    if (!voiceRef.current.on) return;
    playAlertChime('turn');
    void speakPidginPhonetic(text, voiceRef.current.accent);
  };

  const doReroute = (fix: Fix) => {
    const corridor = corridorRef.current;
    // Only a computed trip has a destination that can be routed to again.
    if (!corridor.isTrip || !corridor.geometry?.length || reroutingRef.current) return;
    // A driver parked far from any road would otherwise ask for a new route over and over.
    if (Date.now() - lastRerouteAt.current < 20000) return;
    lastRerouteAt.current = Date.now();
    reroutingRef.current = true;
    setRerouting(true);
    setLiveNote('');
    speak('You don leave the road. I dey find another way.');
    const dest = corridor.geometry[corridor.geometry.length - 1];
    const here: Place = { id: 'me', name: 'My location', detail: '', lat: fix.lat, lng: fix.lng };
    const there: Place = { id: 'dest', name: corridor.endLocation, detail: '', lat: dest[0], lng: dest[1] };
    const id = `reroute-${++rerouteCount.current}`;
    let first = true;
    rerouteFrom(here, there, id, (c) => {
      setTripCorridor(c);
      setActiveCorridorId(c.id);
      if (first) {
        first = false;
        setCurrentWaypointIndex(0);
        setSimulationProgress(0);
        reroutingRef.current = false;
        setRerouting(false);
        speak('New way don ready.');
      }
    }).catch(() => {
      reroutingRef.current = false;
      setRerouting(false);
      setLiveNote('Could not get a new route. Check your data and keep to the yellow line.');
      // Try again in a while if still off the road.
      window.setTimeout(() => {
        if (liveStatusRef.current === 'off' && lastFixRef.current) doReroute(lastFixRef.current);
      }, 15000);
    });
  };

  const handleLiveUpdate = (u: FollowUpdate, fix: Fix) => {
    lastFixRef.current = fix;
    if (u.ignored) return;
    setCurrentWaypointIndex(u.index);
    setSimulationProgress(u.progress);
    if (u.announce != null) {
      const wp = corridorRef.current.waypoints[u.announce];
      if (wp) speak(wp.pidginInstruction);
    }
    if (u.reroute) doReroute(fix);
    if (u.status === 'on') setLiveNote('');
    if (u.status === 'off' && !corridorRef.current.isTrip) setLiveNote('You are off the yellow line. Head back to it.');
  };

  const live = useLiveFollow({
    active: liveActive,
    waypoints: activeWaypoints,
    routeKey: activeCorridor.id,
    onUpdate: handleLiveUpdate,
  });
  liveStatusRef.current = live.status;

  const handleToggleLive = () => {
    if (liveActive) {
      setLiveActive(false);
      setLiveNote('');
      return;
    }
    setIsSimulating(false);
    setCurrentWaypointIndex(0);
    setSimulationProgress(0);
    setLiveActive(true);
    // Mobile browsers only allow speech after a tap, so the first words are spoken here, in the tap.
    speak('Navigation don start. I dey find where you dey.');
  };

  const handleAddReport = async (newReportData: Partial<UserReport>) => {
    try {
      const res = await fetch('/api/reports', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(newReportData),
      });
      if (!res.ok) {
        console.warn('Report submission failed:', res.status);
        return;
      }
      const data = await res.json();
      if (data.success && data.report) {
        setReports((prev) => [data.report, ...prev]);
      }
    } catch (err) {
      console.warn('Error saving report:', err);
    }
  };

  const handleVerifyReport = async (reportId: string) => {
    try {
      const res = await fetch(`/api/reports/${reportId}/verify`, { method: 'POST' });
      if (!res.ok) {
        console.warn('Verify failed:', res.status);
        return;
      }
      const data = await res.json();
      if (data.success && data.report) {
        setReports((prev) => prev.map((r) => (r.id === reportId ? data.report : r)));
      }
    } catch (err) {
      console.warn('Error verifying report:', err);
    }
  };

  return (
    <div className="min-h-screen bg-asphalt text-parchment font-body selection:bg-danfo selection:text-asphalt flex flex-col">
      <Navbar
        activeCorridorName={activeCorridor.name}
        onOpenReportModal={() => setIsReportModalOpen(true)}
        onOpenPhraseBankModal={() => setIsPhraseBankOpen(true)}
        onOpenLeaderboardModal={() => setIsLeaderboardOpen(true)}
        showLandmarks={communityOn}
        onOpenLandmarks={() => setIsLandmarksOpen(true)}
        activeTab={activeTab}
        setActiveTab={setActiveTab}
      />

      <main className="flex-1 max-w-7xl w-full mx-auto px-4 sm:px-6 lg:px-8 py-6 space-y-6">
        {/* Kept mounted so a half-typed trip survives a trip to the map and back. */}
        <div hidden={activeTab !== 'plan'}>
          <TripPlanner
            userLocation={userLocation}
            onUseTrip={handleUseTrip}
            onTripRefined={(c) => setTripCorridor((prev) => (prev && prev.id === c.id ? c : prev))}
          />
        </div>

        {activeTab === 'map' && (
          <div className="space-y-6">
            <NavigationHUD
              corridor={activeCorridor}
              currentWaypointIndex={currentWaypointIndex}
              currentWaypoint={currentWaypoint}
              nextWaypoint={nextWaypoint}
              currentHazard={currentHazard}
              nearestLandmark={currentLandmark}
              isSimulating={isSimulating}
              onToggleSimulate={() => {
                setLiveActive(false);
                setIsSimulating(!isSimulating);
              }}
              onResetSimulation={() => {
                setLiveActive(false);
                setCurrentWaypointIndex(0);
                setSimulationProgress(0);
                setIsSimulating(false);
              }}
              voiceEnabled={voiceEnabled}
              onToggleVoice={() => setVoiceEnabled(!voiceEnabled)}
              pidginVoiceAccent={pidginVoiceAccent}
              onChangeAccent={setPidginVoiceAccent}
              simSpeedMultiplier={simSpeedMultiplier}
              onChangeSimSpeed={setSimSpeedMultiplier}
              live={{ active: liveActive, status: live.status, update: live.update, fix: live.fix, stale: live.stale, rerouting, note: liveNote }}
              onToggleLive={handleToggleLive}
            />

            <MapContainer
              corridor={activeCorridor}
              landmarks={corridorLandmarks}
              hazards={corridorHazards}
              currentWaypointIndex={currentWaypointIndex}
              simulationProgress={simulationProgress}
              isSimulating={isSimulating}
              onSelectLandmark={setSelectedLandmark}
              onSelectHazard={setSelectedHazard}
              reports={corridorReports}
              onVerifyReport={handleVerifyReport}
              liveFix={liveActive && live.fix ? { lat: live.fix.lat, lng: live.fix.lng, accuracy: live.fix.accuracy ?? 0 } : null}
              liveVehicle={liveActive && live.update ? live.update.point : null}
            />
          </div>
        )}

        {activeTab === 'hazards' && (
          <HistoricalIntelligencePanel
            hazards={corridorHazards}
            reports={corridorReports}
            onVerifyReport={handleVerifyReport}
            onSelectHazardOnMap={(hz) => {
              setSelectedHazard(hz);
              setActiveTab('map');
            }}
            onOpenReportModal={() => setIsReportModalOpen(true)}
          />
        )}

        {activeTab === 'corridors' && (
          <CorridorSelector corridors={corridors} activeCorridorId={activeCorridorId} onSelectCorridor={handleSelectCorridor} />
        )}
      </main>

      <ReportMatterModal
        isOpen={isReportModalOpen}
        onClose={() => setIsReportModalOpen(false)}
        activeCorridorId={reportCorridorId}
        reportLocation={reportLocation}
        locationIsPrecise={locationIsPrecise}
        onAddReport={handleAddReport}
      />

      <AudioPhraseBankModal
        isOpen={isPhraseBankOpen}
        onClose={() => setIsPhraseBankOpen(false)}
        landmarks={corridorLandmarks}
        hazards={corridorHazards}
      />

      <DriverLandmarksModal isOpen={isLandmarksOpen} onClose={() => setIsLandmarksOpen(false)} onLandmarks={handleCommunityLandmarks} />

      <ContributorLeaderboard isOpen={isLeaderboardOpen} onClose={() => setIsLeaderboardOpen(false)} reports={reports} />

      <footer className="border-t border-asphalt-line text-xs text-parchment-dim py-6 text-center">
        <div className="max-w-7xl mx-auto px-4">
          <p className="font-display text-sm tracking-wide text-parchment">NaijaNav, Nigerian Turn-by-Turn Navigation</p>
          <p className="text-[11px] mt-1">
            Landmark-based Pidgin-flavored voice cues, seeded road intelligence and driver reporting. Landmarks from OpenStreetMap, Overture Maps and drivers.
            {locationDenied ? ' Location access unavailable, reports will pin to the corridor center.' : ''}
          </p>
        </div>
      </footer>
    </div>
  );
}
