import '../../../testing/testDbGuard.js'; // refuses odito_dev / remote MongoDB in tests (must stay first)
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import dotenv from 'dotenv';
import express from 'express';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';

import agentRunRoutes from './agentRunRoutes.js';
import AgentRun from '../model/AgentRun.js';
import AgentRunStep from '../model/AgentRunStep.js';
import { __setAgentRunnerForTests } from '../service/agentRunner.js';
import { createHarness, reply, text } from '../testSupport/agentRunHarness.js';
import User from '../../user/model/User.js';
import SeoProject from '../../app_user/model/SeoProject.js';
import { LoggerUtil } from '../../../utils/LoggerUtil.js';

/**
 * Agent run routes over real HTTP (in-process server on 127.0.0.1) with the real `auth` middleware (a JWT signed with
 * a random test-only secret), real ownership checks against real users/projects in a THROWAWAY database, and the real
 * runner driven by a scripted fake model. No network beyond 127.0.0.1.
 */
dotenv.config();
process.env.JWT_SECRET = crypto.randomBytes(32).toString('hex');
for (const m of ['info', 'warn', 'security', 'debug']) LoggerUtil[m] = () => {};

const DB_NAME = `odito_agentrunroutes_test_${crypto.randomBytes(4).toString('hex')}`;
let up = false; let server; let base; let harness;
const users = {}; const projects = {};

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
const runsPath = (p, rest = '') => `/api/projects/${p._id}/agent/runs${rest}`;

before(async () => {
  try {
    await mongoose.connect(process.env.MONGO_URI || 'mongodb://127.0.0.1:27017', { dbName: DB_NAME, serverSelectionTimeoutMS: 1500 });
    await Promise.all([AgentRun.init(), AgentRunStep.init(), User.init(), SeoProject.init()]);
    up = true;
  } catch { return; }
  const mkUser = (tag) => User.create({ firstName: 'Agent', lastName: tag, email: `agent-run-${tag}-${crypto.randomBytes(3).toString('hex')}@example.test`, password: `Pw-${crypto.randomBytes(12).toString('hex')}`, isEmailVerified: true, isActive: true });
  users.a = await mkUser('a'); users.b = await mkUser('b');
  const mkProject = (user, name) => SeoProject.create({ user_id: user._id, project_name: name, main_url: 'https://shop.example', keywords: ['seo'], seo_scope: 'national' });
  projects.a = await mkProject(users.a, 'A one'); projects.b = await mkProject(users.b, 'B one');
  // One scripted harness serves every route call: each run gets one end_turn reply.
  harness = createHarness({ projectId: String(projects.a._id), userId: String(users.a._id), script: Array.from({ length: 20 }, () => () => reply([text('Checked; nothing to propose.')], 'end_turn')) });
  __setAgentRunnerForTests(harness.runner);

  const app = express();
  app.use(express.json());
  app.use('/api/projects', agentRunRoutes);
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  __setAgentRunnerForTests(null);
  await new Promise((r) => (server ? server.close(r) : r()));
  if (up) {
    await Promise.all(Object.values(mongoose.models).map((m) => m.init().catch(() => {})));
    await mongoose.connection.dropDatabase().catch(() => {});
  }
  await mongoose.disconnect().catch(() => {});
});
const skip = (t) => !up && t.skip('local MongoDB not reachable');

describe('agent run routes', () => {
  let runId;
  test('no token: 401 on every route', async (t) => {
    if (skip(t)) return;
    assert.equal((await call('POST', runsPath(projects.a), { body: { kind: 'fix_issues' } })).status, 401);
    assert.equal((await call('GET', runsPath(projects.a))).status, 401);
  });

  test('start: 202 with a run id; body overrides (model, limits, runId, projectId, status) are ignored', async (t) => {
    if (skip(t)) return;
    const r = await call('POST', runsPath(projects.a), { as: users.a, body: {
      kind: 'fix_issues', maxProposals: 2, model: 'claude-fable-5-2', limits: { maxSteps: 999 }, runId: '64b000000000000000000fff', status: 'completed', userId: String(users.b._id),
    } });
    assert.equal(r.status, 202, JSON.stringify(r.json));
    runId = r.json.data.runId;
    await harness.runner.waitFor(runId);
    const run = await AgentRun.findById(runId).lean();
    assert.equal(run.model, harness.config.model);
    assert.equal(run.limits.maxSteps, harness.config.maxSteps);
    assert.equal(String(run.userId), String(users.a._id));
    assert.equal(run.status, 'completed');
    assert.equal(run.task.maxProposals, 2);
  });

  test('a different project id in the body is refused (PROJECT_ID_CONFLICT)', async (t) => {
    if (skip(t)) return;
    const r = await call('POST', runsPath(projects.a), { as: users.a, body: { kind: 'fix_issues', projectId: String(projects.b._id) } });
    assert.equal(r.status, 400);
    assert.equal(r.json.code, 'PROJECT_ID_CONFLICT');
  });

  test('list and get: own project only; get returns run + steps + proposals; no lease or internal fields', async (t) => {
    if (skip(t)) return;
    const list = await call('GET', `${runsPath(projects.a)}?limit=5`, { as: users.a });
    assert.equal(list.status, 200);
    assert.ok(list.json.data.runs.some((x) => x.id === runId));
    const got = await call('GET', runsPath(projects.a, `/${runId}`), { as: users.a });
    assert.equal(got.status, 200);
    assert.ok(Array.isArray(got.json.data.steps) && got.json.data.steps.length >= 1);
    assert.deepEqual(got.json.data.proposals, []);
    assert.doesNotMatch(JSON.stringify(got.json), /lease|holder|"system"|TRUST BOUNDARY/);
  });

  test('another user\'s project is 403 (existing ownership check); their run requested through your project is 404', async (t) => {
    if (skip(t)) return;
    assert.equal((await call('GET', runsPath(projects.a, `/${runId}`), { as: users.b })).status, 403);
    const other = await AgentRun.create({ projectId: projects.b._id, userId: users.b._id, task: { kind: 'fix_issues' }, status: 'completed' });
    assert.equal((await call('GET', runsPath(projects.a, `/${other._id}`), { as: users.a })).status, 404);
    assert.equal((await call('POST', runsPath(projects.a, `/${other._id}/cancel`), { as: users.a })).status, 404);
    assert.equal((await call('GET', runsPath(projects.a, '/not-an-id'), { as: users.a })).status, 404);
  });

  test('cancel works on a queued run and reports not_active for a finished one', async (t) => {
    if (skip(t)) return;
    const queued = await AgentRun.create({ projectId: projects.a._id, userId: users.a._id, task: { kind: 'fix_issues' }, status: 'queued' });
    const r = await call('POST', runsPath(projects.a, `/${queued._id}/cancel`), { as: users.a });
    assert.equal(r.status, 200);
    assert.equal(r.json.data.outcome, 'cancelled');
    assert.equal((await AgentRun.findById(queued._id).lean()).status, 'cancelled');
    const done = await call('POST', runsPath(projects.a, `/${runId}/cancel`), { as: users.a });
    assert.equal(done.json.data.outcome, 'not_active');
  });

  test('an invalid task is a 400 with a code', async (t) => {
    if (skip(t)) return;
    const r = await call('POST', runsPath(projects.a), { as: users.a, body: { kind: 'custom', text: '' } });
    assert.equal(r.status, 400);
    assert.equal(r.json.code, 'INVALID_TASK');
  });
});

describe('chats (conversationId)', () => {
  const convPath = (p, rest = '') => `/api/projects/${p._id}/agent/conversations${rest}`;
  test('a follow-up joins the chat, the model gets the earlier turn as context, and the list shows ONE chat', async (t) => {
    if (skip(t)) return;
    const first = await call('POST', runsPath(projects.a), { as: users.a, body: { kind: 'custom', text: 'How many open issues do I have?' } });
    assert.equal(first.status, 202, JSON.stringify(first.json));
    const chatId = first.json.data.run.conversationId;
    assert.equal(chatId, first.json.data.runId, 'a new chat is named after its first run');
    await harness.runner.waitFor(first.json.data.runId);

    // The readable address: the last 6 characters of the chat's id find it, in its own project only.
    const byKey = await call('GET', convPath(projects.a, `/${chatId.slice(-6)}`), { as: users.a });
    assert.equal(byKey.json.data.conversation.id, chatId);
    assert.equal((await call('GET', convPath(projects.b, `/${chatId.slice(-6)}`), { as: users.b })).status, 404);

    const before = harness.requests.length;
    const next = await call('POST', runsPath(projects.a), { as: users.a, body: { kind: 'custom', text: 'Which of them matter most?', conversationId: chatId } });
    assert.equal(next.status, 202, JSON.stringify(next.json));
    assert.equal(next.json.data.run.conversationId, chatId);
    assert.notEqual(next.json.data.runId, chatId);
    await harness.runner.waitFor(next.json.data.runId);

    const msgs = harness.requests[before].messages;
    assert.deepEqual(msgs.map((m) => m.role), ['user', 'assistant', 'user']);
    assert.match(msgs[0].content[0].text, /EARLIER REQUEST IN THIS CHAT[\s\S]*How many open issues do I have\?/);
    assert.equal(msgs[1].content[0].text, 'Checked; nothing to propose.');
    assert.match(msgs[2].content[0].text, /^NEW TASK FROM THE SITE OWNER, continuing this chat[\s\S]*Which of them matter most\?/);

    const chat = await call('GET', convPath(projects.a, `/${next.json.data.runId}`), { as: users.a });
    assert.equal(chat.status, 200, 'any run id in the chat opens it');
    assert.equal(chat.json.data.conversation.id, chatId);
    assert.deepEqual(chat.json.data.runs.map((r) => r.task.text), ['How many open issues do I have?', 'Which of them matter most?']);
    assert.doesNotMatch(JSON.stringify(chat.json), /lease|holder/);

    const legacy = await AgentRun.create({ projectId: projects.a._id, userId: users.a._id, task: { kind: 'fix_issues' }, status: 'completed', createdAt: new Date(Date.now() - 60 * 60 * 1000) });
    const list = await call('GET', convPath(projects.a), { as: users.a });
    assert.equal(list.status, 200);
    const item = list.json.data.conversations.find((c) => c.id === chatId);
    assert.equal(item.runCount, 2);
    assert.deepEqual(item.runIds, [chatId, next.json.data.runId]);
    assert.equal(item.task.text, 'How many open issues do I have?');
    assert.equal(item.latestRun.id, next.json.data.runId);
    assert.equal(list.json.data.conversations[0].id, chatId, 'newest activity first');
    assert.equal(list.json.data.conversations.filter((c) => c.id === chatId).length, 1);
    // A run made before chats existed (no conversationId) is its own chat.
    assert.equal(legacy.conversationId, null);
    assert.ok(list.json.data.conversations.some((c) => c.id === String(legacy._id) && c.runCount === 1));
  });

  test('a busy chat is 409; another project\'s chat, an unknown or invalid id is refused; nothing is started', async (t) => {
    if (skip(t)) return;
    const busy = await AgentRun.create({ projectId: projects.a._id, userId: users.a._id, task: { kind: 'custom', text: 'still working' }, status: 'running' });
    await AgentRun.updateOne({ _id: busy._id }, { $set: { conversationId: busy._id } });
    const otherChat = await AgentRun.create({ projectId: projects.b._id, userId: users.b._id, task: { kind: 'fix_issues' }, status: 'completed' });
    const count = await AgentRun.countDocuments({});
    const send = (conversationId) => call('POST', runsPath(projects.a), { as: users.a, body: { kind: 'custom', text: 'And then what?', conversationId } });
    const r1 = await send(String(busy._id));
    assert.deepEqual([r1.status, r1.json.code], [409, 'CONVERSATION_BUSY']);
    const r2 = await send(String(otherChat._id));
    assert.deepEqual([r2.status, r2.json.code], [404, 'CONVERSATION_NOT_FOUND']);
    const r3 = await send('not-an-id');
    assert.deepEqual([r3.status, r3.json.code], [400, 'INVALID_TASK']);
    assert.equal(await AgentRun.countDocuments({}), count);
    await AgentRun.updateOne({ _id: busy._id }, { $set: { status: 'cancelled' } });
    assert.equal((await call('GET', convPath(projects.a, `/${otherChat._id}`), { as: users.a })).status, 404);
    assert.equal((await call('GET', convPath(projects.a, '/zzz'), { as: users.a })).status, 404);
    assert.equal((await call('GET', convPath(projects.a), { as: users.b })).status, 403);
  });
});
