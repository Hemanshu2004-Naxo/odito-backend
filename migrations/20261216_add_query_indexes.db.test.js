import '../src/testing/testDbGuard.js'; // refuses odito_dev / remote MongoDB in tests (must stay first)
/**
 * Migration 20261216_add_query_indexes: names follow idx_<collection>_<fields>, up builds every index, up is idempotent,
 * the hot queries use the new indexes, and down drops only this migration's indexes (an index of the same keys made by
 * someone else under another name is left alone).
 *   MONGO_URI=mongodb://127.0.0.1:27017 node --test migrations/20261216_add_query_indexes.db.test.js
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { MongoClient, ObjectId } from 'mongodb';
import { INDEXES, indexName, status, up, down } from './20261216_add_query_indexes.js';

const DB = `odito_test_query_indexes_${process.pid}_${Date.now()}`;
let client = null; let db = null;
const quiet = { log: () => {} };
const winning = (e) => { const out = []; (function walk(s) { if (!s) return; out.push(s.indexName || s.stage); walk(s.inputStage); })(e.queryPlanner.winningPlan); return out; };

before(async () => {
  try { client = await new MongoClient(process.env.MONGO_URI || 'mongodb://127.0.0.1:27017', { serverSelectionTimeoutMS: 1500 }).connect(); db = client.db(DB); } catch { client = null; }
});
after(async () => { if (client) { await db.dropDatabase().catch(() => {}); await client.close(); } });

test('every index is named idx_<collection>_<fields> and no two share a collection + keys', () => {
  assert.equal(indexName('jobs', { project_id: 1, jobType: 1, created_at: -1 }), 'idx_jobs_project_id_jobType_created_at_desc');
  assert.equal(indexName('social_ai_usage', { 'reservations.at': 1 }), 'idx_social_ai_usage_reservations_at');
  const seen = new Set();
  for (const ix of INDEXES) {
    assert.match(ix.name, new RegExp(`^idx_${ix.collection}_`));
    const k = `${ix.collection} ${JSON.stringify(ix.key)}`;
    assert.ok(!seen.has(k), k); seen.add(k);
    assert.ok(['high', 'medium', 'low'].includes(ix.priority) && ix.why, ix.name);
  }
});

test('up builds all, is idempotent, the queries use them; down removes only ours', async (t) => {
  if (!client) return t.skip('MongoDB not available');
  // someone else's index on the same keys as one of ours, under another name: up must skip it and down must keep it
  await db.collection('passwordresetsessions').createIndex({ userId: 1 }, { name: 'userId_1' });
  const p = new ObjectId();
  await db.collection('seo_internal_links').insertMany(Array.from({ length: 200 }, (_, i) => ({ projectId: i % 4 ? new ObjectId() : p, url: `https://a.test/${i}`, discoveredAt: new Date(i * 1000) })));

  const first = await up(db, quiet);
  assert.equal(first.created.length, INDEXES.length - 1);
  assert.deepEqual(first.skipped.map((s) => s.name), ['idx_passwordresetsessions_userId']);
  const second = await up(db, quiet);
  assert.equal(second.created.length, INDEXES.length - 1, 'createIndex on an existing index is a no-op');
  const st = await status(db);
  assert.deepEqual(st.filter((s) => s.state === 'clash').map((s) => s.name), ['idx_passwordresetsessions_userId']);
  assert.equal(st.filter((s) => s.state === 'present').length, INDEXES.length - 1);

  const links = db.collection('seo_internal_links');
  assert.ok(winning(await links.find({ projectId: p }).sort({ discoveredAt: -1 }).explain()).includes('idx_seo_internal_links_projectId_discoveredAt_desc'));
  assert.ok(winning(await links.find({ projectId: p, url: 'https://a.test/4' }).explain()).includes('idx_seo_internal_links_projectId_url'));
  assert.ok(winning(await db.collection('users').find({ oauthProvider: 'google', oauthProviderId: 'x' }).explain()).includes('idx_users_oauthProvider_oauthProviderId'));

  const { dropped } = await down(db, quiet);
  assert.equal(dropped.length, INDEXES.length - 1);
  assert.ok((await db.collection('passwordresetsessions').indexes()).some((i) => i.name === 'userId_1'), 'an index we did not create is never dropped');
  assert.equal((await status(db)).filter((s) => s.state === 'present').length, 0);
  assert.equal(winning(await links.find({ projectId: p, url: 'https://a.test/4' }).explain()).includes('COLLSCAN'), true, 'back to the old plan');
});
