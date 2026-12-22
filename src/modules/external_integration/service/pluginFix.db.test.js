import '../../../testing/testDbGuard.js'; // refuses odito_dev / remote MongoDB in tests (must stay first)
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import mongoose from 'mongoose';
import AgentRun from '../../agent/model/AgentRun.js';
import AgentSuggestion from '../../agent/model/AgentSuggestion.js';
import PluginFixNotice from '../model/PluginFixNotice.js';
import { fixDeps } from './pluginFixService.js';
import { noticeDeps, EMAIL_INTERVAL_MS } from './pluginFixNotices.js';
import { recheckDeps } from './pluginFixRecheck.js';

// The real queries behind "Fix with AI" from WordPress (everything the route tests mock).
const DB_NAME = `odito_test_pluginfix_${crypto.randomBytes(4).toString('hex')}`;
let up = false;
before(async () => {
  try { await mongoose.connect(process.env.MONGO_URI || 'mongodb://127.0.0.1:27017', { dbName: DB_NAME, serverSelectionTimeoutMS: 1500 }); up = true; } catch { /* skipped */ }
});
after(async () => {
  if (up) { await Promise.all(Object.values(mongoose.models).map((m) => m.init().catch(() => {}))); await mongoose.connection.dropDatabase().catch(() => {}); }
  await mongoose.disconnect().catch(() => {});
});
const id = () => new mongoose.Types.ObjectId();

test('a run stores its origin; roots, the daily count, follow-up runs and suggestions are found by project', async (t) => {
  if (!up) return t.skip('no local MongoDB');
  const projectId = id(); const userId = id(); const _id = id();
  const task = { kind: 'custom', text: 'x' };
  await AgentRun.create({ _id, conversationId: _id, projectId, userId, task, status: 'completed', origin: { source: 'wordpress_plugin', installationId: id(), wpUser: { id: 3, name: 'Ann' }, issueCode: 'title_too_short', urlKey: null, pageUrl: 'https://e.com/a/', totalPages: 2 } });
  const next = await AgentRun.create({ conversationId: _id, projectId, userId, task, status: 'completed' });
  await AgentRun.create({ projectId, userId, task, status: 'completed' }); // from the dashboard
  const root = await fixDeps.findRoot(String(projectId), String(_id));
  assert.equal(root.origin.wpUser.name, 'Ann');
  assert.equal(await fixDeps.findRoot(String(id()), String(_id)), null, 'another project');
  assert.equal(await fixDeps.findRoot(String(projectId), String(next._id)), null, 'only the first run of the chat');
  assert.equal((await fixDeps.recentRoots(String(projectId), 'title_too_short', null)).length, 1);
  assert.equal((await fixDeps.recentRoots(String(projectId), 'title_too_short', 'e.com/a')).length, 0);
  assert.equal(await fixDeps.countRunsSince(String(projectId), new Date(Date.now() - 60000)), 1);
  await AgentSuggestion.collection.insertOne({ projectId, runId: next._id, status: 'open', field: 'title', pageUrl: 'https://e.com/a/', candidates: [{ value: 'N' }], createdAt: new Date() });
  const rec = await fixDeps.loadRecords(root);
  assert.deepEqual([rec.runs.length, rec.suggestions.length, rec.changes.length], [2, 1, 0]);
  assert.equal(String((await recheckDeps.rootOfRun(projectId, next._id))._id), String(_id));
  await recheckDeps.save(_id, { state: 'started', pageUrl: 'https://e.com/a/', at: new Date() });
  assert.equal((await AgentRun.findById(_id).lean()).origin.recheck.state, 'started');
  await mongoose.connection.db.collection('seo_page_data').insertOne({ projectId, url: 'https://e.com/a/' });
  assert.equal(await recheckDeps.crawledUrl(projectId, 'http://www.e.com/a'), 'https://e.com/a/');
  assert.equal(await recheckDeps.crawledUrl(projectId, 'https://e.com/never'), null);
});

test('the hourly claim: one winner, the list is taken once, the next one only after an hour', async (t) => {
  if (!up) return t.skip('no local MongoDB');
  const p = id(); const [a, b] = [id(), id()]; const now = new Date();
  await noticeDeps.add(p, [a]); await noticeDeps.add(p, [a, b]);
  const won = (await Promise.all([noticeDeps.claim(p, now), noticeDeps.claim(p, now)])).filter(Boolean);
  assert.equal(won.length, 1);
  assert.deepEqual(won[0].pendingRunIds.map(String), [String(a), String(b)]);
  await noticeDeps.add(p, [b]);
  assert.equal(await noticeDeps.claim(p, new Date(now.getTime() + 60000)), null);
  assert.equal((await noticeDeps.due(new Date(now.getTime() + 60000))).length, 0);
  assert.equal((await noticeDeps.due(new Date(now.getTime() + EMAIL_INTERVAL_MS))).length, 1);
  assert.ok(await noticeDeps.claim(p, new Date(now.getTime() + EMAIL_INTERVAL_MS)));
  assert.equal((await PluginFixNotice.findById(p).lean()).pendingRunIds.length, 0);
});
