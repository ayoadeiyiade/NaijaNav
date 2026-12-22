# Changes from the original AI Studio scaffold

## Bugs fixed
- `audioEngine.ts`: removed an unconditional `bridge -> breeze` text
  replacement that ran on every voice cue. Bridges are the most common
  landmark type in the seed data ("no follow the up bridge o..."), so this
  silently turned the app's core landmark cues into nonsense.
- `ReportMatterModal.tsx`: report submissions used a hardcoded coordinate
  around Ikorodu Road regardless of which corridor was active. Now uses real
  device geolocation when granted, falling back to the active corridor's
  center point (not always Ikorodu) when it isn't.
- `App.tsx`: `handleVerifyReport` only caught network-level failures: a 404
  from the server (e.g. bad report id) was silently ignored instead of
  surfacing anything. Now checks `res.ok`.

## Honesty / labeling fixes
- Deleted `/api/pidgin-models` entirely. It listed four fabricated "models"
  (e.g. "Warri Sharp Regional LLM", "AfroPhonetic Natural Voice Engine")
  that don't exist and weren't backed by anything real.
- `NavigationHUD.tsx`: renamed "Pidgin LLM Preset" to "Voice Style", the
  accent picker is a browser-speech-synthesis tuning preset (word swaps +
  pitch/rate), not a distinct AI voice model, and shouldn't be labeled as one.
- `/api/pidgin-tts`: renamed/commented to make clear it returns a phonetic
  *text* respelling, not audio. The actual speech still comes from the
  browser's `speechSynthesis` API.
- `NavigationHUD.tsx`: removed a random `Math.floor(35 + Math.random() * 15)`
  "Est. Speed" readout and a hardcoded "TRAFFIC: 1.4x" label that had no data
  behind them and would have misled anyone reading the dashboard as real.
- `CorridorSelector.tsx`: corrected copy that claimed "50-100 landmarks per
  corridor" when the seed data has 2-5 per corridor.

## Made fake data real
- `ContributorLeaderboard.tsx`: was a hardcoded fictional roster with
  invented report counts. Now aggregates real submitted reports by
  `reporterAlias`.
- `AudioPhraseBankModal.tsx`: was a separate hand-picked array of 7 phrases
  disconnected from the actual app data. Now built from the active
  corridor's real seeded landmark and hazard cues.

## Not changed (still true of this build, flagged for visibility)
- Route "simulation" is scripted waypoint playback, not live GPS navigation.
- In-memory report store, no auth/rate limiting, no persistence.
- Simulated vehicle position is straight-line interpolation, not road-snapped.

## Map and UI redesign
- Map runs on Leaflet with standard OpenStreetMap tiles, darkened with a CSS filter. No API key, no billing account. (CARTO dark tiles were tried first but now require a key.)
- Removed the Google Maps dependency, key modal, and canvas fallback.
- Visual redesign: dark asphalt base, danfo yellow accent, rust red for alerts, green for verified.
  Oswald for headlines and numbers, Work Sans for body text.
- Dropped the uppercase tracked labels, monospace digits, and identical rounded shadow cards.
- Removed every em dash from UI copy, comments, and docs.

## Live reports on the map
- Driver reports now show as rust-red "!" pins on the map, with a popup (title, voice note text, reporter, time ago, Verify button).
- The app re-fetches reports every 30 seconds while the tab is visible, and again when the tab regains focus.
- Still true: reports live in server memory and reset on restart. Next step is a free database.

## Trip planner (milestone 1 of the product plan)
- New Plan trip tab: search a start and destination anywhere in Nigeria, see distance, time and every turn in Pidgin and standard English, then Start trip or See on map.
- Server: `/api/search` (Photon, falling back to Nominatim) and `/api/route` (OSRM), cached, rate limited, Nigeria only. Providers swap by env var.
- A computed trip is converted into the same corridor shape the HUD, voice and map already use, so everything downstream just works. The car follows the real road line.
- Hazards, landmarks and driver reports within 400 m of the route show up on a computed trip.
- Reports made during a trip are filed under the nearest seeded corridor within 2 km, otherwise `open-road`.
- Server now listens on `PORT` when the host sets it.
- 13 tests: provider parsing and fallback, OSRM edge cases, cue wording for every maneuver, geometry helpers, rate limiter and cache.
- Not done: landmark cues on arbitrary roads, live GPS, persistence, accounts. ETAs ignore traffic.

## Landmark engine (milestone 2)
- Every computed trip now looks up named places near each turn (bus stops, filling stations, banks, places of worship, malls, hotels, hospitals, schools, markets, bridges) from OpenStreetMap through Overpass, and works out whether each is on the left or right of travel.
- Cues use them: "You see Conoil filling station for your right? Turn left there enter Allen Avenue." Straight-on steps are left alone. Without a landmark the cue falls back to the road name.
- Found landmarks appear as pins on the trip map and in the HUD.
- Server: `POST /api/route-landmarks` (batches of up to 40 points, 6 hour per-point cache, mirror fallback, rate limited) and `GET /api/landmarks-near` for checking one junction.
- Planner shows how many turns got a landmark, and updates a trip already playing when landmarks arrive.
- 26 tests now. Not done: driver-confirmed landmarks, landmark photos, live GPS.
- Public Overpass servers were flaky on launch day (one at capacity, two with a broken database that answers 200 with an XML error). Lookups now ask mirrors in parallel after 3.5 seconds of waiting, treat XML error pages as failures, skip a failed mirror for a minute, and add the mail.ru mirror. Set `OVERPASS_URL` to your own server for real traffic.

## Overture landmarks
- Added `src/server/overture.ts` (grid index over 44k Nigerian places) and merged it with Overpass results in `findLandmarks`.
- Overpass failures no longer fail the lookup when Overture is loaded; partial answers are not cached.
- Landmarks from Overture are credited to Overture Maps. Added `NOTICE.md`, scripts and tests (36 pass).

## Driver landmarks
- `src/server/community.ts`: service rules, Postgres and in-memory stores, a confirmed-landmark cache the cue engine reads without waiting on the database.
- Four routes under `/api/community`, rate limited. Cue answers are cleared when the confirmed set changes.
- `DriverLandmarksModal`: mark where you stand, confirm or flag landmarks within 400 m. Landmarks show as pins along the road.
- 50 tests, including the Postgres store against pg-mem and a full two-driver run in a browser.

## Live GPS navigation
- `src/lib/follow.ts`: pure follower. Snaps each fix to the route (window around the current leg first, whole route only when clearly better), never moves backwards on jitter, ignores fixes worse than 100 m, speaks each upcoming cue once at a speed-scaled distance, detects arrival, and flags a reroute after 3 off-road fixes over 8 seconds.
- `src/lib/useLiveFollow.ts`: `watchPosition` plus screen wake lock, with a stale-signal flag.
- `src/lib/reroute.ts`: new route from the current position to the same destination, roads first and landmark cues after.
- HUD shows the next turn with its distance, speed, accuracy and distance left; the map follows the car with a Recentre button after a manual pan.
- `tests/follow.test.ts`: 12 tests on synthetic drives with noise.

## Place search
- Search also reads the shipped Overture place names, because OpenStreetMap lacks some well-known places (Redemption Camp resolved to a church of that name in Abuja). Results are ranked by how well the name matches, then by distance from the driver, and show "N km away" when the driver's location is known.
