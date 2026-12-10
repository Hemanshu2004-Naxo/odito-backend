import '../../../../testing/testDbGuard.js'; // refuses odito_dev / remote MongoDB in tests (must stay first)
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import dotenv from 'dotenv';
import mongoose from 'mongoose';

import { defaultReadDeps } from './readTools.js';
import AgentIndexStatusCache from '../../model/AgentIndexStatusCache.js';
import AgentSearchConsoleCache from '../../model/AgentSearchConsoleCache.js';

// The read tools' default Mongo readers against a throwaway local MongoDB (random name, dropped at the end).
dotenv.config();
const DB_NAME = `odito_agentread_test_${crypto.randomBytes(4).toString('hex')}`;
let mongoAvailable = false;
before(async () => {
  try {
    await mongoose.connect(process.env.MONGO_URI || 'mongodb://127.0.0.1:27017', { dbName: DB_NAME, serverSelectionTimeoutMS: 1500 });
    await AgentIndexStatusCache.syncIndexes();
    await AgentSearchConsoleCache.syncIndexes();
    // The readers import these models lazily; build their indexes now, so no late index build re-creates this
    // database after it is dropped.
    const [{ default: GoogleConnection }, { default: Review }] = await Promise.all([
      import('../../../app_user/model/GoogleConnection.js'),
      import('../../../app_user/model/BusinessProfileReview.js'),
    ]);
    await Promise.all([GoogleConnection.init(), Review.init()]);
    mongoAvailable = true;
  } catch { /* skipped */ }
});
after(async () => {
  if (mongoAvailable) {
    await Promise.all(Object.values(mongoose.models).map((m) => m.init().catch(() => {})));
    await mongoose.connection.dropDatabase().catch(() => {});
  }
  await mongoose.disconnect().catch(() => {});
});

const P = new mongoose.Types.ObjectId();
const OTHER = new mongoose.Types.ObjectId();
const U = new mongoose.Types.ObjectId();
const db = () => mongoose.connection.db;

test('findIssues: this project only, excluded left out, most severe first, total counts all matches', async (t) => {
  if (!mongoAvailable) return t.skip('MongoDB not available');
  const base = { page_url: 'https://shop.example/a', category: 'on_page', created_at: new Date() };
  await db().collection('seo_page_issues').insertMany([
    { ...base, projectId: P, issue_code: 'low1', severity: 'low' },
    { ...base, projectId: P, issue_code: 'crit1', severity: 'critical' },
    { ...base, projectId: P, issue_code: 'med1', severity: 'medium' },
    { ...base, projectId: P, issue_code: 'gone', severity: 'critical', status: 'excluded' },
    { ...base, projectId: OTHER, issue_code: 'other', severity: 'critical' },
    { ...base, projectId: P, issue_code: 'b', severity: 'high', page_url: 'https://shop.example/b/' },
  ]);
  const all = await defaultReadDeps.findIssues({ projectId: String(P), limit: 2 });
  assert.deepEqual(all.docs.map((d) => d.issue_code), ['crit1', 'b']);
  assert.equal(all.total, 4);
  const page = await defaultReadDeps.findIssues({ projectId: String(P), pageUrls: ['https://shop.example/b', 'https://shop.example/b/'], limit: 10 });
  assert.deepEqual(page.docs.map((d) => d.issue_code), ['b']);
  const sev = await defaultReadDeps.findIssues({ projectId: String(P), severity: 'medium', limit: 10 });
  assert.deepEqual(sev.docs.map((d) => d.issue_code), ['med1']);
  assert.ok(!('dedup_key' in all.docs[0]) && !('projectId' in all.docs[0]));
});

test('findCrawledPage matches either URL variant, this project only', async (t) => {
  if (!mongoAvailable) return t.skip('MongoDB not available');
  await db().collection('seo_page_data').insertMany([
    { projectId: P, url: 'https://shop.example/about/', images: [{ src: 'https://shop.example/a.jpg', alt: 'A' }], raw_html: '<html>big</html>' },
    { projectId: OTHER, url: 'https://shop.example/about', images: [] },
  ]);
  const doc = await defaultReadDeps.findCrawledPage({ projectId: String(P), pageUrls: ['https://shop.example/about', 'https://shop.example/about/'] });
  assert.equal(doc.images.length, 1);
  assert.equal(doc.raw_html, undefined);
});

test('index cache: put/get round-trip, upsert per URL, rolling count; TTL 24h and unique per project+URL', async (t) => {
  if (!mongoAvailable) return t.skip('MongoDB not available');
  const c = defaultReadDeps.indexCache;
  const now = new Date();
  await c.put(String(P), 'https://shop.example/a', { verdict: 'PASS' }, now);
  await c.put(String(P), 'https://shop.example/a', { verdict: 'FAIL' }, now);
  await c.put(String(P), 'https://shop.example/b', { verdict: 'PASS' }, new Date(now.getTime() - 30 * 3600 * 1000));
  assert.equal((await c.get(String(P), 'https://shop.example/a')).result.verdict, 'FAIL');
  assert.equal(await c.countSince(String(P), new Date(now.getTime() - 24 * 3600 * 1000)), 1);
  assert.equal(await c.get(String(OTHER), 'https://shop.example/a'), null);
  const idx = await AgentIndexStatusCache.collection.indexes();
  assert.equal(idx.find((i) => i.name === 'retention').expireAfterSeconds, 24 * 3600);
  assert.equal(idx.find((i) => i.name === 'project_url').unique, true);
});

test('reviews: connected location only, deleted left out, unrepliedOnly, newest first', async (t) => {
  if (!mongoAvailable) return t.skip('MongoDB not available');
  const { default: GoogleConnection } = await import('../../../app_user/model/GoogleConnection.js');
  await GoogleConnection.collection.insertOne({ user_id: U, project_id: P, purpose: 'business_profile', status: 'active', business_location_id: 'locations/1' });
  const r = (o) => ({ project_id: P, business_location_id: 'locations/1', is_deleted: false, star_rating: 4, comment: 'c', review_create_time: new Date('2026-11-01'), ...o });
  await db().collection('business_profile_reviews').insertMany([
    r({ google_review_id: 'old', review_create_time: new Date('2026-01-01') }),
    r({ google_review_id: 'new', review_create_time: new Date('2026-11-20'), reply: { comment: 'Thanks' } }),
    r({ google_review_id: 'empty-reply', reply: { comment: '' } }),
    r({ google_review_id: 'deleted', is_deleted: true }),
    r({ google_review_id: 'other-loc', business_location_id: 'locations/2' }),
  ]);
  assert.equal(await defaultReadDeps.businessLocationId(U, P), 'locations/1');
  const all = await defaultReadDeps.findReviews({ projectId: String(P), locationId: 'locations/1', unrepliedOnly: false, limit: 10 });
  assert.equal(all.length, 3);
  assert.deepEqual(all.map((x) => x.review_create_time.toISOString().slice(0, 10)), ['2026-11-20', '2026-11-01', '2026-01-01']);
  const unreplied = await defaultReadDeps.findReviews({ projectId: String(P), locationId: 'locations/1', unrepliedOnly: true, limit: 10 });
  assert.equal(unreplied.length, 2);
  assert.ok(!('reviewer_name' in all[0]));
});

test('Search Console cache: put/get per project+key, upsert, per-document expiry (TTL expireAfterSeconds 0)', async (t) => {
  if (!mongoAvailable) return t.skip('MongoDB not available');
  const c = defaultReadDeps.searchConsoleCache;
  const now = new Date();
  const later = new Date(now.getTime() + 60 * 60 * 1000);
  await c.put(String(P), 'k1', { rows: [1] }, now, later);
  await c.put(String(P), 'k1', { rows: [2] }, now, later);
  assert.deepEqual((await c.get(String(P), 'k1')).result, { rows: [2] });
  assert.equal(await AgentSearchConsoleCache.countDocuments({ projectId: P }), 1);
  assert.equal(await c.get(String(OTHER), 'k1'), null);
  const idx = await AgentSearchConsoleCache.collection.indexes();
  assert.deepEqual({ key: idx.find((i) => i.name === 'retention').key, ttl: idx.find((i) => i.name === 'retention').expireAfterSeconds }, { key: { expiresAt: 1 }, ttl: 0 });
  assert.equal(idx.find((i) => i.name === 'project_key').unique, true);
});
