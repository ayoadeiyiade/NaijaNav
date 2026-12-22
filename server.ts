import express from 'express';
import path from 'path';
import { GoogleGenAI, Type } from '@google/genai';
import { SEEDED_CORRIDORS } from './src/data/corridors.js';
import { SEEDED_LANDMARKS } from './src/data/landmarks.js';
import { SEEDED_HAZARDS } from './src/data/hazards.js';
import { UserReport } from './src/types.js';
import { searchPlaces, fetchRoute, inNigeria, NoRouteError } from './src/server/providers.js';
import { TtlCache, RateLimiter } from './src/server/guard.js';
import { findLandmarks, clearLandmarkCache, QueryPoint } from './src/server/overpass.js';
import { startCommunity, Community, CommunityError } from './src/server/community.js';
import { getOverture } from './src/server/overture.js';

const app = express();
// Render and most hosts sit behind a proxy; this makes req.ip the real caller.
app.set('trust proxy', 1);
app.use(express.json({ limit: '10mb' }));

// Initialize Google Gen AI (optional, the app degrades gracefully without a key)
const apiKey = process.env.GEMINI_API_KEY || '';
const ai = apiKey
  ? new GoogleGenAI({
      apiKey,
      httpOptions: {
        headers: {
          'User-Agent': 'naijanav',
        },
      },
    })
  : null;

// In-memory store for crowdsourced user reports.
// NOTE: this resets on every server restart. Fine for a single-corridor
// MVP demo; swap for a real datastore (SQLite is enough to start) before
// putting this in front of real users, or reports will silently vanish.
const userReports: UserReport[] = [
  {
    id: 'rep-1',
    category: 'agbero_checkpoint',
    title: 'Union Collectors at Fadeyi Service Lane',
    description: 'Agbero stopping small buses asking for weekend levy.',
    pidginTranscription: 'Oga, agbero dey stand for Fadeyi service lane dey collect money from bus o.',
    severity: 'medium',
    corridorId: 'ikorodu-road',
    lat: 6.5235,
    lng: 3.3688,
    verifiedCount: 18,
    status: 'verified',
    timestamp: new Date(Date.now() - 1000 * 60 * 12).toISOString(),
    reporterAlias: 'Driver_Chidi_99',
    reporterBadge: 'Chairman Driver',
  },
  {
    id: 'rep-2',
    category: 'bad_spot',
    title: 'Deep Hole Near Jakande First Bank',
    description: 'Fresh pothole caused by broken pipe.',
    pidginTranscription: 'Bad hole don open for right side after yellow umbrellas. Mind your tire!',
    severity: 'high',
    corridorId: 'lekki-epe',
    lat: 6.4355,
    lng: 3.4885,
    verifiedCount: 29,
    status: 'verified',
    timestamp: new Date(Date.now() - 1000 * 60 * 45).toISOString(),
    reporterAlias: 'Lekki_Express_Guy',
    reporterBadge: 'Junction Master',
  },
];

// --- API ROUTES ---

app.get('/api/corridors', (_req, res) => {
  res.json({ success: true, corridors: SEEDED_CORRIDORS });
});

app.get('/api/landmarks', (req, res) => {
  const { corridorId } = req.query;
  if (corridorId) {
    const filtered = SEEDED_LANDMARKS.filter((l) => l.corridorId === corridorId);
    return res.json({ success: true, landmarks: filtered });
  }
  res.json({ success: true, landmarks: SEEDED_LANDMARKS });
});

app.get('/api/hazards', (req, res) => {
  const { corridorId } = req.query;
  if (corridorId) {
    const filtered = SEEDED_HAZARDS.filter((h) => h.corridorId === corridorId);
    return res.json({ success: true, hazards: filtered });
  }
  res.json({ success: true, hazards: SEEDED_HAZARDS });
});

app.get('/api/reports', (_req, res) => {
  res.json({ success: true, reports: userReports });
});

app.post('/api/reports', (req, res) => {
  const reportData = req.body || {};

  // Basic shape validation. This is a single-corridor MVP, not hardened
  // for public traffic. There's still no auth or rate limiting here.
  if (typeof reportData.lat !== 'number' || typeof reportData.lng !== 'number') {
    return res.status(400).json({ success: false, message: 'lat/lng are required numbers' });
  }

  const newReport: UserReport = {
    id: `rep-${Date.now()}`,
    category: reportData.category || 'bad_spot',
    title: reportData.title || 'Road Condition Report',
    description: reportData.description || 'Driver reported road condition',
    pidginTranscription: reportData.pidginTranscription || '',
    severity: reportData.severity || 'medium',
    corridorId: reportData.corridorId || 'ikorodu-road',
    lat: reportData.lat,
    lng: reportData.lng,
    verifiedCount: 1,
    status: 'verified',
    timestamp: new Date().toISOString(),
    reporterAlias: reportData.reporterAlias || 'Anonymous Driver',
    reporterBadge: reportData.reporterBadge || 'Road Scout',
  };

  userReports.unshift(newReport);
  res.json({ success: true, report: newReport });
});

app.post('/api/reports/:id/verify', (req, res) => {
  const { id } = req.params;
  const rep = userReports.find((r) => r.id === id);
  if (rep) {
    rep.verifiedCount += 1;
    return res.json({ success: true, report: rep });
  }
  res.status(404).json({ success: false, message: 'Report not found' });
});

// Voice note / text report -> structured incident data, via Gemini when a
// key is configured. Falls back to an honest passthrough stub otherwise.
app.post('/api/report-voice', async (req, res) => {
  try {
    const { audioBase64, mimeType, textInput, corridorId } = req.body;

    if (!ai) {
      return res.json({
        success: true,
        extracted: {
          category: 'bad_spot',
          title: textInput ? textInput.slice(0, 60) : 'Reported Road Incident',
          description: textInput || 'Driver-submitted report (no AI key configured to parse audio).',
          pidginTranscription: textInput || '',
          severity: 'medium',
          landmarkName: '',
        },
      });
    }

    const systemInstruction = `You are a Nigerian road-incident report parser.
Analyze the driver's voice note or text report, spoken in Nigerian Pidgin or English.
Extract structured incident info into JSON:
- category: one of ["market_day", "agbero_checkpoint", "flood_zone", "bad_spot", "gridlock", "accident"]
- title: concise title (max 6 words)
- description: clear English description
- pidginTranscription: verbatim or lightly cleaned-up Pidgin statement suitable for display
- severity: one of ["low", "medium", "high", "critical"]
- landmarkName: likely nearby landmark, if mentioned or inferable, else empty string`;

    const parts: any[] = [];
    if (audioBase64) {
      parts.push({ inlineData: { mimeType: mimeType || 'audio/webm', data: audioBase64 } });
    }
    if (textInput) {
      parts.push({ text: `Driver report: "${textInput}"` });
    }
    if (!audioBase64 && !textInput) {
      return res.status(400).json({ success: false, message: 'audioBase64 or textInput is required' });
    }

    const response = await ai.models.generateContent({
      model: 'gemini-2.5-flash',
      contents: { parts },
      config: {
        systemInstruction,
        responseMimeType: 'application/json',
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            category: { type: Type.STRING },
            title: { type: Type.STRING },
            description: { type: Type.STRING },
            pidginTranscription: { type: Type.STRING },
            severity: { type: Type.STRING },
            landmarkName: { type: Type.STRING },
          },
          required: ['category', 'title', 'description', 'pidginTranscription', 'severity'],
        },
      },
    });

    const extracted = JSON.parse(response.text || '{}');
    res.json({ success: true, extracted });
  } catch (error) {
    console.error('Error processing voice report:', error);
    res.status(500).json({ success: false, error: 'Failed to process voice report' });
  }
});

// Landmark-based Pidgin phrasing for a standard turn instruction, via Gemini
// when a key is configured; simple template fallback otherwise.
app.post('/api/generate-pidgin-guidance', async (req, res) => {
  try {
    const { standardInstruction, landmarkName } = req.body;

    if (!ai) {
      return res.json({
        success: true,
        pidginInstruction: landmarkName
          ? `You see that ${landmarkName} for front? Turn after am!`
          : 'Slow down for front, turn carefully make you no miss am!',
      });
    }

    const prompt = `Convert this instruction: "${standardInstruction}"
Reference landmark: "${landmarkName || 'a nearby local landmark'}"
Output natural Nigerian Pidgin navigation guidance framed around the landmark.
Keep it under 2 sentences. Do not invent a landmark that wasn't given.`;

    const response = await ai.models.generateContent({ model: 'gemini-2.5-flash', contents: prompt });

    res.json({ success: true, pidginInstruction: response.text?.trim() || standardInstruction });
  } catch (err) {
    console.error('Error generating pidgin guidance:', err);
    res.status(500).json({ success: false, error: 'Failed to generate guidance' });
  }
});

// Phonetic respelling helper used by the client's speech-synthesis fallback.
// IMPORTANT: this does NOT produce audio. It returns a respelled text string
// meant to nudge the browser's built-in voice toward Pidgin cadence. There is
// no real Nigerian Pidgin voice model behind this, see audioEngine.ts.
app.post('/api/pidgin-tts', async (req, res) => {
  try {
    const { text } = req.body;
    if (!text) return res.status(400).json({ success: false, message: 'text is required' });

    if (!ai) {
      return res.status(400).json({ success: false, message: 'No API key configured for phonetic respelling' });
    }

    const prompt = `Respell this Nigerian Pidgin text so a standard English text-to-speech
engine pronounces it more naturally. Keep meaning identical, only adjust spelling/spacing
for pronunciation. Do not add new content.
Text: "${text}"
Output JSON: { "phoneticScript": "<respelled text for TTS>" }`;

    const response = await ai.models.generateContent({
      model: 'gemini-2.5-flash',
      contents: prompt,
      config: { responseMimeType: 'application/json' },
    });

    const data = JSON.parse(response.text || '{}');
    res.json({ success: true, phoneticScript: data.phoneticScript || text });
  } catch (err) {
    console.error('Error generating phonetic script:', err);
    res.status(500).json({ success: false, error: (err as Error).message });
  }
});

// --- PLACE SEARCH AND ROUTING ---
// Both go through this server so providers can be swapped by environment
// variable (PHOTON_URL, NOMINATIM_URL, ROUTING_URL) without touching the client.
const searchCache = new TtlCache<unknown>(10 * 60 * 1000, 1000);
const routeCache = new TtlCache<unknown>(5 * 60 * 1000, 300);
const searchLimiter = new RateLimiter(60, 60 * 1000);
const routeLimiter = new RateLimiter(20, 60 * 1000);

function parseLatLng(v: unknown): [number, number] | null {
  if (typeof v !== 'string') return null;
  const [a, b] = v.split(',').map(Number);
  return Number.isFinite(a) && Number.isFinite(b) ? [a, b] : null;
}

app.get('/api/search', async (req, res) => {
  if (!searchLimiter.allow(req.ip || 'unknown')) {
    return res.status(429).json({ success: false, message: 'Too many searches. Wait a minute and try again.' });
  }
  const q = typeof req.query.q === 'string' ? req.query.q.trim().slice(0, 120) : '';
  if (q.length < 3) return res.status(400).json({ success: false, message: 'Type at least 3 characters.' });
  const near = parseLatLng(req.query.near);
  const key = `${q.toLowerCase()}|${near ? near.map((n) => n.toFixed(2)).join(',') : ''}`;
  const cached = searchCache.get(key);
  if (cached) return res.json({ success: true, places: cached });
  try {
    const ov = getOverture();
    const places = await searchPlaces(q, near, fetch as any, undefined, ov?.searchByName ? (qq) => ov.searchByName!(qq) : null);
    searchCache.set(key, places);
    res.json({ success: true, places });
  } catch (err) {
    console.error('Search failed:', err);
    res.status(502).json({ success: false, message: 'Place search is not available right now. Try again in a moment.' });
  }
});

app.get('/api/route', async (req, res) => {
  if (!routeLimiter.allow(req.ip || 'unknown')) {
    return res.status(429).json({ success: false, message: 'Too many route requests. Wait a minute and try again.' });
  }
  const from = parseLatLng(req.query.from);
  const to = parseLatLng(req.query.to);
  if (!from || !to) return res.status(400).json({ success: false, message: 'from and to are required as lat,lng.' });
  if (!inNigeria(from[0], from[1]) || !inNigeria(to[0], to[1])) {
    return res.status(400).json({ success: false, message: 'NaijaNav only routes inside Nigeria for now.' });
  }
  const key = `${from.map((n) => n.toFixed(5)).join(',')}>${to.map((n) => n.toFixed(5)).join(',')}`;
  const cached = routeCache.get(key);
  if (cached) return res.json({ success: true, route: cached });
  try {
    const route = await fetchRoute(from, to, fetch as any);
    routeCache.set(key, route);
    res.json({ success: true, route });
  } catch (err) {
    if (err instanceof NoRouteError) return res.status(422).json({ success: false, message: err.message });
    console.error('Routing failed:', err);
    res.status(502).json({ success: false, message: 'Routing is not available right now. Try again in a moment.' });
  }
});

// Landmarks along a route: the client sends the maneuver points of a computed trip and gets
// back the best nearby named place (bus stop, filling station, bank...) for each, or null.
const landmarkLimiter = new RateLimiter(30, 60 * 1000);
const MAX_LANDMARK_POINTS = 40;

app.post('/api/route-landmarks', async (req, res) => {
  if (!landmarkLimiter.allow(req.ip || 'unknown')) {
    return res.status(429).json({ success: false, message: 'Too many requests. Wait a minute and try again.' });
  }
  const raw = req.body?.points;
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_LANDMARK_POINTS) {
    return res.status(400).json({ success: false, message: `points must be a list of 1 to ${MAX_LANDMARK_POINTS} items.` });
  }
  const points: QueryPoint[] = [];
  for (const p of raw) {
    if (typeof p?.lat !== 'number' || typeof p?.lng !== 'number' || !inNigeria(p.lat, p.lng)) {
      return res.status(400).json({ success: false, message: 'Every point needs lat and lng inside Nigeria.' });
    }
    points.push({ lat: p.lat, lng: p.lng, bearing: typeof p.bearing === 'number' && Number.isFinite(p.bearing) ? ((p.bearing % 360) + 360) % 360 : null });
  }
  try {
    const landmarks = await findLandmarks(points, fetch as any);
    res.json({ success: true, landmarks });
  } catch (err) {
    console.error('Landmark lookup failed:', err);
    res.status(502).json({ success: false, message: 'Landmark lookup is not available right now.' });
  }
});

// One point at a time, handy for checking what OpenStreetMap knows about a junction:
// /api/landmarks-near?lat=6.5107&lng=3.3623&bearing=0
app.get('/api/landmarks-near', async (req, res) => {
  if (!landmarkLimiter.allow(req.ip || 'unknown')) {
    return res.status(429).json({ success: false, message: 'Too many requests. Wait a minute and try again.' });
  }
  const lat = Number(req.query.lat);
  const lng = Number(req.query.lng);
  const bearing = req.query.bearing === undefined ? null : Number(req.query.bearing);
  if (!inNigeria(lat, lng)) return res.status(400).json({ success: false, message: 'lat and lng inside Nigeria are required.' });
  try {
    const [landmark] = await findLandmarks([{ lat, lng, bearing: bearing !== null && Number.isFinite(bearing) ? bearing : null }], fetch as any);
    res.json({ success: true, landmark });
  } catch (err) {
    console.error('Landmark lookup failed:', err);
    res.status(502).json({ success: false, message: 'Landmark lookup is not available right now.' });
  }
});

// --- DRIVER-ADDED LANDMARKS ---
// Needs DATABASE_URL (Postgres). Without it the feature reports itself off and the app hides the buttons.
let community: Community | null = null;
const addByDevice = new RateLimiter(10, 60 * 60 * 1000);
const addByIp = new RateLimiter(30, 60 * 60 * 1000);
const voteByDevice = new RateLimiter(120, 60 * 60 * 1000);
const voteByIp = new RateLimiter(400, 60 * 60 * 1000);
const listLimiter = new RateLimiter(120, 60 * 1000);
const deviceHeader = (req: express.Request) => String(req.header('x-device-id') || '');

function communityFail(res: express.Response, err: unknown) {
  if (err instanceof CommunityError) return res.status(err.httpStatus).json({ success: false, code: err.code, message: err.message });
  console.error('Community landmark error:', err);
  return res.status(500).json({ success: false, message: 'Something went wrong. Try again.' });
}

app.get('/api/community/status', (_req, res) => {
  res.json({ success: true, enabled: Boolean(community), backend: community?.backend ?? null });
});

app.get('/api/community/landmarks', async (req, res) => {
  if (!community) return res.status(503).json({ success: false, message: 'Driver landmarks are not switched on yet.' });
  if (!listLimiter.allow(req.ip || 'unknown')) return res.status(429).json({ success: false, message: 'Too many requests. Wait a minute and try again.' });
  try {
    const box = { minLat: Number(req.query.minLat), maxLat: Number(req.query.maxLat), minLng: Number(req.query.minLng), maxLng: Number(req.query.maxLng) };
    if (![box.minLat, box.maxLat, box.minLng, box.maxLng].every(Number.isFinite)) {
      return res.status(400).json({ success: false, message: 'minLat, maxLat, minLng and maxLng are required.' });
    }
    res.json({ success: true, landmarks: await community.service.list(box, deviceHeader(req)) });
  } catch (err) {
    communityFail(res, err);
  }
});

app.post('/api/community/landmarks', async (req, res) => {
  if (!community) return res.status(503).json({ success: false, message: 'Driver landmarks are not switched on yet.' });
  const dev = deviceHeader(req);
  if (!addByDevice.allow(dev || 'none') || !addByIp.allow(req.ip || 'unknown')) {
    return res.status(429).json({ success: false, message: 'You have added a lot of landmarks this hour. Try again later.' });
  }
  try {
    const out = await community.service.add({ deviceId: dev, name: req.body?.name, kind: req.body?.kind, lat: req.body?.lat, lng: req.body?.lng });
    await community.cache.refresh();
    res.status(out.merged ? 200 : 201).json({ success: true, ...out });
  } catch (err) {
    communityFail(res, err);
  }
});

app.post('/api/community/landmarks/:id/vote', async (req, res) => {
  if (!community) return res.status(503).json({ success: false, message: 'Driver landmarks are not switched on yet.' });
  const dev = deviceHeader(req);
  if (!voteByDevice.allow(dev || 'none') || !voteByIp.allow(req.ip || 'unknown')) {
    return res.status(429).json({ success: false, message: 'Too many votes this hour. Try again later.' });
  }
  try {
    const landmark = await community.service.vote({ deviceId: dev, id: req.params.id, vote: req.body?.vote, lat: req.body?.lat, lng: req.body?.lng });
    await community.cache.refresh();
    res.json({ success: true, landmark });
  } catch (err) {
    communityFail(res, err);
  }
});

// --- VITE & STATIC SERVING ---
async function startServer() {
  const PORT = Number(process.env.PORT) || 3000;
  community = await startCommunity(process.env, clearLandmarkCache);

  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), 'dist');
    app.use(express.static(distPath));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`NaijaNav server running on http://0.0.0.0:${PORT}`);
  });
}

startServer();
