import test from 'node:test';
import assert from 'node:assert/strict';
import { newDb } from 'pg-mem';
import { CommunityService, CommunityCache, CommunityError, MemoryStore, PgStore, cleanName, cleanDatabaseUrl, statusOf } from '../src/server/community';
import { findLandmarks, OVERPASS_DEFAULTS } from '../src/server/overpass';
import { TtlCache } from '../src/server/guard';
import { LandmarkHit } from '../src/lib/landmarks';

const A = 'device-aaaaaaaaaaaaaaaa';
const B = 'device-bbbbbbbbbbbbbbbb';
const C = 'device-cccccccccccccccc';
const SPOT = { lat: 6.5108, lng: 3.3623 };

function suites() {
  const mem = new MemoryStore();
  const db = newDb();
  const { Pool } = db.adapters.createPg();
  const pg = new PgStore(new Pool());
  return [['memory', mem] as const, ['postgres', pg] as const];
}

for (const [label, store] of suites()) {
  test(`${label}: a landmark is pending, and visible to others, until a second driver confirms it`, async () => {
    await store.init();
    const svc = new CommunityService(store);
    const { landmark, merged } = await svc.add({ deviceId: A, name: 'Mama Put under the bridge', kind: 'eatery', ...SPOT });
    assert.equal(merged, false);
    assert.equal(landmark.status, 'pending');
    assert.equal(landmark.confirms, 1);
    assert.equal(landmark.mine, true);
    // Another driver sees it as pending so they can confirm it when they pass.
    const box = { minLat: 6.5, maxLat: 6.52, minLng: 3.35, maxLng: 3.37 };
    assert.equal((await svc.list(box, A)).length, 1);
    const seenByB = await svc.list(box, B);
    assert.equal(seenByB.length, 1);
    assert.equal(seenByB[0].status, 'pending');
    assert.equal(seenByB[0].mine, false);
    const after = await svc.vote({ deviceId: B, id: landmark.id, vote: 'confirm', lat: 6.5109, lng: 3.3624 });
    assert.equal(after.status, 'confirmed');
    assert.equal((await svc.list(box, B)).length, 1);
    assert.equal((await svc.list(box)).length, 1);
  });

  test(`${label}: the same driver confirming twice counts once, and voting again changes the vote`, async () => {
    const svc = new CommunityService(store);
    const { landmark } = await svc.add({ deviceId: A, name: 'Sunrise Pharmacy', kind: 'pharmacy', lat: 6.6, lng: 3.35 });
    await svc.vote({ deviceId: A, id: landmark.id, vote: 'confirm', lat: 6.6, lng: 3.35 });
    const same = await svc.vote({ deviceId: A, id: landmark.id, vote: 'confirm', lat: 6.6, lng: 3.35 });
    assert.equal(same.confirms, 1);
    const flipped = await svc.vote({ deviceId: A, id: landmark.id, vote: 'gone', lat: 6.6, lng: 3.35 });
    assert.equal(flipped.confirms, 0);
    assert.equal(flipped.gone, 1);
  });

  test(`${label}: adding the same place within 40 m confirms the existing one instead of duplicating`, async () => {
    const svc = new CommunityService(store);
    const first = await svc.add({ deviceId: A, name: 'Zenith Bank Ikeja', kind: 'bank', lat: 6.62, lng: 3.34 });
    const second = await svc.add({ deviceId: B, name: 'zenith bank', kind: 'bank', lat: 6.62005, lng: 3.34005 });
    assert.equal(second.merged, true);
    assert.equal(second.landmark.id, first.landmark.id);
    assert.equal(second.landmark.confirms, 2);
    assert.equal(second.landmark.status, 'confirmed');
    // A different kind at the same spot is a different place.
    const other = await svc.add({ deviceId: C, name: 'Zenith Bank Ikeja', kind: 'church', lat: 6.62, lng: 3.34 });
    assert.equal(other.merged, false);
  });

  test(`${label}: voting needs you to be close, and enough "gone" votes hide it`, async () => {
    const svc = new CommunityService(store);
    const { landmark } = await svc.add({ deviceId: A, name: 'Old Peace Hotel', kind: 'hotel', lat: 6.64, lng: 3.36 });
    await assert.rejects(svc.vote({ deviceId: B, id: landmark.id, vote: 'gone', lat: 6.7, lng: 3.4 }), (e: any) => e instanceof CommunityError && e.code === 'too_far');
    await svc.vote({ deviceId: A, id: landmark.id, vote: 'gone', lat: 6.64, lng: 3.36 });
    const hidden = await svc.vote({ deviceId: B, id: landmark.id, vote: 'gone', lat: 6.64, lng: 3.36 });
    assert.equal(hidden.status, 'hidden');
    assert.equal((await svc.list({ minLat: 6.6, maxLat: 6.7, minLng: 3.3, maxLng: 3.4 }, A)).some((l) => l.id === landmark.id), false);
  });

  test(`${label}: only confirmed landmarks reach the cue engine, ranked first`, async () => {
    const svc = new CommunityService(store);
    const cache = new CommunityCache(store);
    const pts = [{ lat: 6.7, lng: 3.3, bearing: 0 }];
    const { landmark } = await svc.add({ deviceId: A, name: 'Chairman Junction Bus Stop', kind: 'bus', lat: 6.7, lng: 3.3 });
    await cache.refresh();
    const down = async () => { throw new Error('down'); };
    const cfg = { ...OVERPASS_DEFAULTS, urls: ['https://a.test/i'], hedgeMs: 10 };
    let out = await findLandmarks(pts, down as any, cfg, new TtlCache<LandmarkHit | null>(1000), null, cache);
    assert.equal(out[0], null, 'pending landmark must not be used');
    await svc.vote({ deviceId: B, id: landmark.id, vote: 'confirm', lat: 6.7, lng: 3.3 });
    await cache.refresh();
    out = await findLandmarks(pts, down as any, cfg, new TtlCache<LandmarkHit | null>(1000), null, cache);
    assert.equal(out[0]!.name, 'Chairman Junction Bus Stop');
    assert.ok(out[0]!.id.startsWith('cmty-'));
  });
}

test('names: links, phone numbers, tags and short or long text are refused', () => {
  assert.equal(cleanName('  Zenith   Bank  '), 'Zenith Bank');
  assert.equal(cleanName('Visit www.scam.com now'), null);
  assert.equal(cleanName('Call 08012345678'), null);
  assert.equal(cleanName('<script>x</script>'), 'script x /script');
  assert.equal(cleanName('ab'), null);
  assert.equal(cleanName('x'.repeat(61)), null);
  assert.equal(cleanName(42), null);
});

test('input checks: device id, kind, place, generic names', async () => {
  const svc = new CommunityService(new MemoryStore());
  const ok = { deviceId: A, name: 'Conoil', kind: 'fuel', ...SPOT };
  await assert.rejects(svc.add({ ...ok, deviceId: 'short' }), /device/i);
  await assert.rejects(svc.add({ ...ok, kind: 'spaceport' }), (e: any) => e.code === 'bad_kind');
  await assert.rejects(svc.add({ ...ok, lat: 51.5, lng: -0.1 }), (e: any) => e.code === 'bad_point');
  await assert.rejects(svc.add({ ...ok, name: 'bank', kind: 'bank' }), (e: any) => e.code === 'generic_name');
  await assert.rejects(svc.list({ minLat: 6, maxLat: 8, minLng: 3, maxLng: 5 }), (e: any) => e.code === 'bad_box');
});

test('status rules', () => {
  assert.equal(statusOf({ confirms: 1, gone: 0 }), 'pending');
  assert.equal(statusOf({ confirms: 2, gone: 0 }), 'confirmed');
  assert.equal(statusOf({ confirms: 2, gone: 2 }), 'pending');
  assert.equal(statusOf({ confirms: 0, gone: 2 }), 'hidden');
  assert.equal(statusOf({ confirms: 3, gone: 1 }), 'confirmed');
});

test('the Neon connection string loses channel_binding and says verify-full', () => {
  const raw = 'postgresql://neondb_owner:pw@ep-x-pooler.c-5.us-west-2.aws.neon.tech/neondb?sslmode=require&channel_binding=require';
  assert.equal(cleanDatabaseUrl(raw), 'postgresql://neondb_owner:pw@ep-x-pooler.c-5.us-west-2.aws.neon.tech/neondb?sslmode=verify-full');
  assert.equal(cleanDatabaseUrl('not a url'), 'not a url');
});
