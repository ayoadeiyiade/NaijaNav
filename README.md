# NaijaNav

Localized Nigerian turn-by-turn navigation concept: landmark-based, Pidgin-flavored
voice cues over a small set of manually seeded road corridors, plus crowd-sourced
road intelligence (market days, checkpoints, flood zones, potholes).

This is a rebuild of an AI Studio-generated scaffold. See CHANGES.md for exactly
what was fixed and why, and read it before treating any of this as more capable
than it actually is.

## Run locally

Prerequisites: Node.js 18+

1. `npm install`
2. Copy `.env.example` to `.env.local` and fill in what you have:
   - `GEMINI_API_KEY`: optional. Powers AI voice-note parsing and the
     phonetic-respelling helper. The app runs without it.
   - `GOOGLE_MAPS_PLATFORM_KEY`: optional. Without it, a built-in canvas
     renderer is used instead of live Google Maps tiles.
3. `npm run dev`

## What's real vs. not (read this before demoing)

- **Map rendering**: real, either Google Maps JS SDK or the canvas fallback.
- **Voice note recording**: real, uses `getUserMedia` + `MediaRecorder`.
- **"Pidgin voice"**: NOT a real Nigerian Pidgin TTS model, none exist from
  major providers as of writing. It's the browser's standard speech synthesis
  with word substitutions and pitch/rate tuning. Labeled "Voice Style" in the
  UI, not "AI voice" or "LLM preset", on purpose.
- **Trip planner (new)**: pick any start and destination in Nigeria, get a real
  driving route from OpenStreetMap data, and play it through the same voice HUD.
  Turns point at landmarks (bus stops, filling stations, banks, churches and mosques,
  malls, hotels, hospitals, schools, markets, bridges) found in OpenStreetMap near each
  turn, with left or right of travel. Where OSM has nothing named, cues use road names.
- **Live GPS navigation**: "Start GPS navigation" on the map tab follows the phone's
  position (`watchPosition`, high accuracy), snaps it to the route, says each turn once
  before the driver reaches it (about 10 seconds ahead at the current speed, 100 to 450 m),
  and asks for a new route after the driver has been off the road for 3 fixes and 8 seconds.
  The screen stays awake while it runs. Nothing about the position leaves the device except
  the start and end points sent to the routing server on a reroute. Tested with recorded
  tracks and a scripted browser drive; **not yet road-tested in a moving car**.
- **Route playback**: the scripted simulation is still there for demos, independent of GPS.
- **Landmark/hazard data**: manually seeded for 4 Lagos-area corridors (a
  handful of waypoints each), not crowdsourced or comprehensive. Framed as an
  MVP test set in the UI, not "50-100 landmarks per corridor" like an earlier
  draft claimed.
- **Leaderboard & phrase bank**: now derived from real submitted reports and
  real seeded landmark/hazard data, not a hardcoded fictional roster.

## Search and routing providers

Both go through this server, so the client never talks to a provider directly.
Override with environment variables:

- `PHOTON_URL` (default `https://photon.komoot.io`) for as-you-type place search
- `NOMINATIM_URL` (default `https://nominatim.openstreetmap.org`) as fallback search
- `ROUTING_URL` (default `https://router.project-osrm.org`) any server that speaks the OSRM API
- `OVERPASS_URL` (default overpass-api.de, then a mirror) for landmark lookup

The public defaults are shared demo servers with fair-use limits. Fine for testing,
not for real traffic: self-host OSRM with the Nigeria extract from Geofabrik, or use
a paid host, and set `ROUTING_URL`. Search and route requests are cached and
rate limited per IP. Routes are limited to a loose box around Nigeria.

Run the tests with `npm test`.

## Known limitations worth fixing next

- Landmark quality is only as good as OpenStreetMap coverage in each area. Expect good coverage on main Lagos roads and thin coverage elsewhere. Drivers confirming or adding landmarks is the fix.

- Route times assume free-flowing roads. No live traffic.
- Live GPS has only been tested against recorded tracks. Real roads add tunnels, flyovers and urban canyons that make fixes jump; expect to tune the thresholds in `src/lib/follow.ts` after real drives.
- A flyover and the road under it look the same to GPS, so the snap can pick the wrong one until the route leaves them apart.

- In-memory report store, resets on every server restart. Fine for a demo,
  needs a real datastore before real users touch it.
- No auth or rate limiting on report submission.
- Playback of the seeded corridors is straight-line interpolation between waypoints.
  Computed trips follow the real road line.


## Landmark data from Overture Maps

OpenStreetMap has few named places in most Nigerian cities, so landmark cues also use the Overture Maps places theme.
`scripts/pull-overture.py` reads the Nigeria part of a release over HTTP range requests (it needs `pyarrow` and `fsspec`, no account) and
`scripts/build-overture.py` keeps the kinds a driver can point at (churches, mosques, schools, hotels, banks, filling stations, hospitals,
pharmacies, malls, markets, bus stations, police stations, restaurants) with confidence 0.3 or more. The result, about 44,000 places in 0.8 MB, is
committed as `data/overture-ng.json.gz` and loaded into a grid index when the server starts. Lookups cost no network call.
OpenStreetMap is still asked for each turn (bus stops are mostly there) but the server waits at most 8 seconds, so a slow Overpass mirror no longer
means no cue. Set `OVERTURE_FILE` to use another data file. Refresh the data by rerunning the two scripts for a newer release.
Credits are in `NOTICE.md`.

## Landmarks from drivers

Drivers mark a place from where they stand (name, kind, location from the phone's GPS) and other drivers who pass it say "Still here" or "Gone".
A landmark is pending until two different devices confirm it. Pending ones show on the map and in the Landmarks dialog, but only confirmed ones are
spoken in directions, and they outrank OpenStreetMap and Overture places. Two more "gone" votes than "still here" hides it.

Rules that keep it honest: a vote needs the voter within 300 m of the landmark; the same place marked twice within 40 m confirms the first instead of
duplicating it; names with links, phone numbers or only a generic word like "bank" are refused; limits per device and per IP (10 and 30 additions an
hour). The browser makes up a random device id and the server stores only a salted hash of it, no name, number or trail.

It needs a Postgres database. Set `DATABASE_URL` (a free Neon project works) and the tables are created on start. Without it the feature stays off and the
button is hidden. `COMMUNITY_MEMORY=1` runs it on a throwaway in-memory store for trying it out. `COMMUNITY_SALT` is optional.
API: `GET /api/community/status`, `GET /api/community/landmarks?minLat&maxLat&minLng&maxLng`, `POST /api/community/landmarks`,
`POST /api/community/landmarks/:id/vote`, all with an `x-device-id` header.
