import '../../../testing/testDbGuard.js'; // refuses odito_dev / remote MongoDB in tests (must stay first)
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import dotenv from 'dotenv';
import express from 'express';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';

import agentChangeRoutes from './agentChangeRoutes.js';
import AgentChange from '../model/AgentChange.js';
import { createChangeService, __setChangeServiceForTests } from '../service/changeService.js';
import { WriterError } from '../tools/writerContract.js';
import User from '../../user/model/User.js';
import SeoProject from '../../app_user/model/SeoProject.js';
import { LoggerUtil } from '../../../utils/LoggerUtil.js';

/**
 * The agent change routes over real HTTP (an in-process server on 127.0.0.1), with the real `auth` middleware
 * (a JWT signed with a random test secret that exists only in this process), real ownership checks against real
 * users/projects in a THROWAWAY database, the real rate limiter and the real change service. Only the website is
 * fake (an in-memory store behind a fake writer). No other network access.
 */
dotenv.config();
process.env.JWT_SECRET = crypto.randomBytes(32).toString('hex'); // test-only, this process only
for (const m of ['info', 'warn', 'security', 'debug']) LoggerUtil[m] = () => {};

const DB_NAME = `odito_agentroutes_test_${crypto.randomBytes(4).toString('hex')}`;
let mongoAvailable = false; let server; let base;
const users = {}; const projects = {}; const changes = {};
const store = new Map();

const BEFORE = 'Old meta description that is long enough to be valid for the test page.';
const AFTER = 'New meta description written by the agent, long enough to pass the bounds.';
const fakeWriter = {
  tool: 'meta_description',
  resolveTarget: async (_s, t) => ({ type: 'page', id: t.id, url: t.url, field: 'meta_description' }),
  validate: () => {},
  minBridgeVersion: () => '1.5.0',
  conditionalWrites: () => true,
  readLive: async (_s, t) => store.get(`${t.id}`) ?? null,
  write: async (_s, t, value, { expected }) => {
    if ((store.get(`${t.id}`) ?? null) !== expected) throw new WriterError('conflict', 'CONFLICT', 'changed');
    store.set(`${t.id}`, value);
    return { conditional: true };
  },
  restore: async (_s, t, value, { expected }) => {
    if ((store.get(`${t.id}`) ?? null) !== expected) throw new WriterError('conflict', 'CONFLICT', 'changed');
    store.set(`${t.id}`, value);
    return { conditional: true };
  },
};
const service = createChangeService({
  writers: { meta_description: fakeWriter },
  siteContext: async (projectId) => ({ projectId: String(projectId), connection: { site_url: 'https://shop.example', application_password: 'never-in-a-response' }, bridge: { installed: true, version: '1.7.0' } }),
  log: { info() {} },
});

const token = (user) => jwt.sign({ id: String(user._id) }, process.env.JWT_SECRET, { expiresIn: '1h' });
async function call(method, path, { as, body } = {}) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { ...(as ? { Authorization: `Bearer ${token(as)}` } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  let json = null; try { json = await res.json(); } catch { /* empty */ }
  return { status: res.status, json };
}
const changesPath = (project, changeId = '') => `/api/projects/${project._id}/agent/changes${changeId ? `/${changeId}` : ''}`;

async function propose(project, postId) {
  store.set(`${postId}`, BEFORE);
  const { change } = await service.propose({ projectId: project._id, tool: 'meta_description', target: { id: postId, url: `https://shop.example/p${postId}` }, after: AFTER, proposedBy: { kind: 'test' } });
  return change;
}

before(async () => {
  try {
    await mongoose.connect(process.env.MONGO_URI || 'mongodb://127.0.0.1:27017', { dbName: DB_NAME, serverSelectionTimeoutMS: 1500 });
    await AgentChange.syncIndexes();
    mongoAvailable = true;
  } catch { return; }
  __setChangeServiceForTests(service);
  const mkUser = (tag) => User.create({ firstName: 'Agent', lastName: tag, email: `agent-route-${tag}-${crypto.randomBytes(3).toString('hex')}@example.test`, password: `Pw-${crypto.randomBytes(12).toString('hex')}`, isEmailVerified: true, isActive: true });
  users.a = await mkUser('a'); users.b = await mkUser('b');
  const mkProject = (user, name) => SeoProject.create({ user_id: user._id, project_name: name, main_url: 'https://shop.example', keywords: ['seo'], seo_scope: 'national' });
  projects.a1 = await mkProject(users.a, 'A one'); projects.a2 = await mkProject(users.a, 'A two'); projects.b = await mkProject(users.b, 'B one');
  changes.a1 = await propose(projects.a1, 1);
  changes.a2 = await propose(projects.a2, 2);
  changes.b = await propose(projects.b, 3);

  const app = express();
  app.use(express.json());
  app.use('/api/projects', agentChangeRoutes);
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  __setChangeServiceForTests(null);
  await new Promise((r) => (server ? server.close(r) : r()));
  if (mongoAvailable) await mongoose.connection.dropDatabase().catch(() => {});
  await mongoose.disconnect().catch(() => {});
});
const skip = (t) => !mongoAvailable && t.skip('local MongoDB not reachable');

describe('agent change routes', () => {
  test('no token: 401', async (t) => {
    if (skip(t)) return;
    assert.equal((await call('GET', changesPath(projects.a1))).status, 401);
    assert.equal((await call('POST', `${changesPath(projects.a1, changes.a1._id)}/approve`)).status, 401);
  });

  test('list: own project only, filters, pagination; no internal or credential fields in the response', async (t) => {
    if (skip(t)) return;
    const r = await call('GET', `${changesPath(projects.a1)}?status=proposed&tool=meta_description&limit=5`, { as: users.a });
    assert.equal(r.status, 200);
    assert.equal(r.json.data.total, 1);
    assert.equal(r.json.data.items[0].id, String(changes.a1._id));
    const text = JSON.stringify(r.json);
    for (const forbidden of ['openKey', 'lease', 'application_password', 'never-in-a-response', 'connection']) assert.ok(!text.includes(forbidden), forbidden);
    assert.equal((await call('GET', `${changesPath(projects.a1)}?status=bogus`, { as: users.a })).status, 400);
  });

  test('another user\'s change (requested through your own project) is 404', async (t) => {
    if (skip(t)) return;
    const path = changesPath(projects.a1, changes.b._id);
    assert.equal((await call('GET', path, { as: users.a })).status, 404);
    for (const action of ['approve', 'reject', 'undo']) assert.equal((await call('POST', `${path}/${action}`, { as: users.a })).status, 404, action);
    assert.equal((await AgentChange.findById(changes.b._id)).status, 'proposed');
  });

  test('a change from your OTHER project, requested through this project, is 404', async (t) => {
    if (skip(t)) return;
    const path = changesPath(projects.a1, changes.a2._id);
    assert.equal((await call('GET', path, { as: users.a })).status, 404);
    assert.equal((await call('POST', `${path}/approve`, { as: users.a })).status, 404);
    assert.equal((await AgentChange.findById(changes.a2._id)).status, 'proposed');
  });

  test('another user\'s PROJECT in the URL is refused by the ownership middleware (403)', async (t) => {
    if (skip(t)) return;
    assert.equal((await call('GET', changesPath(projects.b, changes.b._id), { as: users.a })).status, 403);
    assert.equal((await call('POST', `${changesPath(projects.b, changes.b._id)}/approve`, { as: users.a })).status, 403);
  });

  test('PROJECT_ID_CONFLICT still applies: a different projectId in the body is 400, nothing happens', async (t) => {
    if (skip(t)) return;
    const r = await call('POST', `${changesPath(projects.a1, changes.a1._id)}/approve`, { as: users.a, body: { projectId: String(projects.b._id) } });
    assert.equal(r.status, 400);
    assert.equal(r.json.code, 'PROJECT_ID_CONFLICT');
    assert.equal((await AgentChange.findById(changes.a1._id)).status, 'proposed');
  });

  test('approve = approve + execute in one request; body fields like approved/status/after are ignored', async (t) => {
    if (skip(t)) return;
    const r = await call('POST', `${changesPath(projects.a1, changes.a1._id)}/approve`, {
      as: users.a,
      body: { approved: false, status: 'rolled_back', after: 'EVIL VALUE FROM THE CLIENT', approval: { userId: String(users.b._id) } },
    });
    assert.equal(r.status, 200);
    assert.equal(r.json.data.status, 'verified');
    assert.equal(r.json.data.after, AFTER);
    assert.equal(r.json.data.approval.userId, String(users.a._id), 'the approver is the signed-in user, never a body field');
    assert.equal(store.get('1'), AFTER);
    assert.deepEqual(r.json.data.history.map((h) => h.status), ['proposed', 'approved', 'executing', 'verified']);
    assert.equal((await call('POST', `${changesPath(projects.a1, changes.a1._id)}/approve`, { as: users.a })).status, 409, 'cannot approve twice');
  });

  test('undo: restores the before value; a second undo is refused', async (t) => {
    if (skip(t)) return;
    const r = await call('POST', `${changesPath(projects.a1, changes.a1._id)}/undo`, { as: users.a, body: { status: 'verified' } });
    assert.equal(r.status, 200);
    assert.equal(r.json.data.status, 'rolled_back');
    assert.equal(store.get('1'), BEFORE);
    assert.equal((await call('POST', `${changesPath(projects.a1, changes.a1._id)}/undo`, { as: users.a })).status, 409);
  });

  test('reapply: puts the undone change back, records it, and it can be undone again', async (t) => {
    if (skip(t)) return;
    const r = await call('POST', `${changesPath(projects.a1, changes.a1._id)}/reapply`, { as: users.a, body: { after: 'EVIL VALUE FROM THE CLIENT' } });
    assert.equal(r.status, 200);
    assert.equal(r.json.data.status, 'verified');
    assert.equal(store.get('1'), AFTER, 'the stored after value, never a body field');
    assert.equal(r.json.data.reapply.by, String(users.a._id));
    assert.equal(r.json.data.reapply.count, 1);
    assert.equal(r.json.data.reapply.error, null);
    assert.deepEqual(r.json.data.history.slice(-2).map((h) => [h.status, h.code]), [['executing', 'REAPPLY'], ['verified', 'REAPPLIED']]);
    assert.equal((await call('POST', `${changesPath(projects.a1, changes.a1._id)}/reapply`, { as: users.a })).status, 409, 'only an undone change can be reapplied');
    assert.equal((await call('POST', `${changesPath(projects.a1, changes.a1._id)}/undo`, { as: users.a })).json.data.status, 'rolled_back');
    assert.equal(store.get('1'), BEFORE);
  });

  test('reapply after a human edit: stays undone with REAPPLY_CONFLICT, nothing overwritten; another user is 404', async (t) => {
    if (skip(t)) return;
    store.set('1', 'A person edited this meta description by hand after the undo happened.');
    const r = await call('POST', `${changesPath(projects.a1, changes.a1._id)}/reapply`, { as: users.a });
    assert.equal(r.status, 200);
    assert.equal(r.json.data.status, 'rolled_back');
    assert.equal(r.json.data.reapply.error.code, 'REAPPLY_CONFLICT');
    assert.equal(store.get('1'), 'A person edited this meta description by hand after the undo happened.');
    assert.equal((await call('POST', `${changesPath(projects.a1, changes.b._id)}/reapply`, { as: users.a })).status, 404);
    store.set('1', BEFORE);
  });

  test('reject: the change can never be approved afterwards', async (t) => {
    if (skip(t)) return;
    const change = await propose(projects.a1, 10);
    const r = await call('POST', `${changesPath(projects.a1, change._id)}/reject`, { as: users.a });
    assert.equal(r.status, 200);
    assert.equal(r.json.data.status, 'rejected');
    const again = await call('POST', `${changesPath(projects.a1, change._id)}/approve`, { as: users.a });
    assert.equal(again.status, 409);
    assert.equal(store.get('10'), BEFORE);
  });

  test('a malformed change id is 404, not 500', async (t) => {
    if (skip(t)) return;
    assert.equal((await call('GET', changesPath(projects.a1, 'not-an-id'), { as: users.a })).status, 404);
    assert.equal((await call('POST', `${changesPath(projects.a1, 'not-an-id')}/approve`, { as: users.a })).status, 404);
  });

  test('writes are rate-limited: 20 per 15 minutes per user, then 429', async (t) => {
    if (skip(t)) return;
    const missing = new mongoose.Types.ObjectId();
    const statuses = [];
    for (let i = 0; i < 21; i += 1) statuses.push((await call('POST', `${changesPath(projects.b, missing)}/reject`, { as: users.b })).status);
    assert.deepEqual(statuses.slice(0, 20), Array(20).fill(404));
    assert.equal(statuses[20], 429);
    assert.equal((await call('GET', changesPath(projects.b), { as: users.b })).status, 200, 'reads are not limited');
  });
});
