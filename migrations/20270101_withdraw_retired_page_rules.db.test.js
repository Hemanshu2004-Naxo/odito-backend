import '../src/testing/testDbGuard.js'; // refuses odito_dev / remote MongoDB in tests (must stay first)
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { MongoClient, ObjectId } from 'mongodb';
import { status, up, down } from './20270101_withdraw_retired_page_rules.js';

const DB = `odito_test_retired_rules_${process.pid}_${Date.now()}`;
let client; let db;
before(async () => {
  try { client = await new MongoClient(process.env.MONGO_URI || 'mongodb://127.0.0.1:27017', { serverSelectionTimeoutMS: 1500 }).connect(); db = client.db(DB); } catch { client = null; }
});
after(async () => { if (client) { await db.dropDatabase(); await client.close(); } });

test('withdraws only open findings of the removed rules, twice is harmless, down restores exactly those', async (t) => {
  if (!client) return t.skip('MongoDB not available');
  const projectId = new ObjectId();
  const col = db.collection('seo_page_issues');
  await col.insertMany([
    { _id: 1, projectId, issue_code: 'broken_links', status: 'open' },
    { _id: 2, projectId, issue_code: 'long_urls', status: 'open' },
    { _id: 3, projectId, issue_code: 'long_urls', status: 'resolved' },
    { _id: 4, projectId, issue_code: 'title_missing', status: 'open' },
    { _id: 5, projectId, issue_code: 'broken_links', status: 'excluded', excluded_by: 'other' },
  ]);
  const before = await col.find().sort({ _id: 1 }).toArray();
  assert.deepEqual(await status(db), [{ code: 'broken_links', openFindings: 1, projects: 1 }, { code: 'long_urls', openFindings: 1, projects: 1 }]);
  assert.deepEqual(await up(db), { withdrawn: 2 });
  assert.deepEqual((await col.find().sort({ _id: 1 }).toArray()).map((d) => d.status), ['excluded', 'excluded', 'resolved', 'open', 'excluded']);
  assert.deepEqual(await up(db), { withdrawn: 0 });
  assert.deepEqual(await status(db), []);
  assert.deepEqual(await down(db), { restored: 2 });
  assert.deepEqual(await col.find().sort({ _id: 1 }).toArray(), before);
});
