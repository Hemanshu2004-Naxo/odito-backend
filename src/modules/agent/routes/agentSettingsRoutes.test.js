import '../../../testing/testDbGuard.js'; // refuses odito_dev / remote MongoDB in tests (must stay first)
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import dotenv from 'dotenv';
import express from 'express';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';

import agentSettingsRoutes from './agentSettingsRoutes.js';
import { toToolAvailability } from '../controller/agentSettingsController.js';
import AgentToolPolicy from '../model/AgentToolPolicy.js';
import ReviewReplyDraft from '../model/ReviewReplyDraft.js';
import User from '../../user/model/User.js';
import SeoProject from '../../app_user/model/SeoProject.js';
import { LoggerUtil } from '../../../utils/LoggerUtil.js';
import { isVersionAtLeast } from '../../external_integration/service/seoBridgeVersion.js';

/**
 * Agent settings routes over real HTTP with the real `auth` middleware (JWT signed with a random test-only secret),
 * real ownership checks and a THROWAWAY database. The project has no WordPress/Google connection, so no outside
 * request is made.
 */
dotenv.config();
process.env.JWT_SECRET = crypto.randomBytes(32).toString('hex');
for (const m of ['info', 'warn', 'security', 'debug']) LoggerUtil[m] = () => {};

const DB_NAME = `odito_agentsettings_test_${crypto.randomBytes(4).toString('hex')}`;
let up = false; let server; let base;
const users = {}; const projects = {};
const token = (u) => jwt.sign({ id: String(u._id) }, process.env.JWT_SECRET, { expiresIn: '1h' });
async function call(method, path, { as, body } = {}) {
  const res = await fetch(`${base}${path}`, { method, headers: { ...(as ? { Authorization: `Bearer ${token(as)}` } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  let json = null; try { json = await res.json(); } catch { /* none */ }
  return { status: res.status, json };
}
const p = (proj, rest) => `/api/projects/${proj._id}/agent${rest}`;

before(async () => {
  try {
    await mongoose.connect(process.env.MONGO_URI || 'mongodb://127.0.0.1:27017', { dbName: DB_NAME, serverSelectionTimeoutMS: 1500 });
    await Promise.all([AgentToolPolicy.init(), ReviewReplyDraft.init(), User.init(), SeoProject.init()]);
    up = true;
  } catch { return; }
  const mkUser = (tag) => User.create({ firstName: 'Agent', lastName: tag, email: `agent-set-${tag}-${crypto.randomBytes(3).toString('hex')}@example.test`, password: `Pw-${crypto.randomBytes(12).toString('hex')}`, isEmailVerified: true, isActive: true });
  users.a = await mkUser('a'); users.b = await mkUser('b');
  const mk = (u, n) => SeoProject.create({ user_id: u._id, project_name: n, main_url: 'https://shop.example', keywords: ['seo'], seo_scope: 'national' });
  projects.a = await mk(users.a, 'A one'); projects.b = await mk(users.b, 'B one');
  const app = express(); app.use(express.json()); app.use('/api/projects', agentSettingsRoutes);
  await new Promise((r) => { server = app.listen(0, '127.0.0.1', r); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  await new Promise((r) => (server ? server.close(r) : r()));
  if (up) { await Promise.all(Object.values(mongoose.models).map((m) => m.init().catch(() => {}))); await mongoose.connection.dropDatabase().catch(() => {}); }
  await mongoose.disconnect().catch(() => {});
});
const skip = (t) => !up && t.skip('local MongoDB not reachable');

describe('GET /agent/capabilities', () => {
  test('the capability registry: issue codes, page or site scope, manual steps; owner-checked', async (t) => {
    if (skip(t)) return;
    assert.equal((await call('GET', p(projects.a, '/capabilities'))).status, 401);
    const r = await call('GET', p(projects.a, '/capabilities'), { as: users.a });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    const by = Object.fromEntries(r.json.data.capabilities.map((c) => [c.key, c]));
    assert.equal(by.breadcrumb_schema.scope, 'site');
    assert.deepEqual(by.breadcrumb_schema.issueCodes, ['breadcrumblist_schema']);
    assert.equal(by.meta_title.scope, 'page');
    assert.ok(by.author_schema.issueCodes.includes('article_schema'));
    assert.equal((await call('GET', p(projects.a, '/capabilities'), { as: users.b })).status, 403);
  });
});

describe('GET /agent/tools', () => {
  test('lists every tool with availability and a reason; Bridge required version included', async (t) => {
    if (skip(t)) return;
    assert.equal((await call('GET', p(projects.a, '/tools'))).status, 401);
    const r = await call('GET', p(projects.a, '/tools'), { as: users.a });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    const { tools, bridge, connections } = r.json.data;
    assert.equal(tools.length, 24); // + generate_service_schema, author_fix_preview, author_fix_status, author_fix_schema_check ("Fix with AI" chats), breadcrumb_fix_preview, propose_breadcrumb_schema, organization_fix_preview, propose_organization_schema
    assert.equal(bridge.requiredVersion, '1.5.0');
    assert.equal(bridge.installed, false);
    assert.equal(connections.wordpress.connected, false);
    const by = Object.fromEntries(tools.map((x) => [x.name, x]));
    assert.deepEqual([by.read_issues.available, by.read_issues.reason], [true, null]);
    assert.deepEqual([by.read_crawled_page.available, by.read_crawled_page.reason], [true, null], 'needs no WordPress');
    assert.deepEqual([by.propose_meta_title.reason, by.propose_meta_title.connection], ['NOT_CONNECTED', 'wordpress']);
    assert.deepEqual([by.read_search_console.reason, by.read_search_console.connection], ['NOT_CONNECTED', 'search_console']);
    assert.deepEqual([by.read_reviews.reason, by.read_reviews.connection], ['NOT_CONNECTED', 'business_profile']);
    assert.equal((await call('GET', p(projects.a, '/tools'), { as: users.b })).status, 403);
  });

  test('reasons: TOOL_DISABLED, BRIDGE_REQUIRED (missing, unknown or old version), NOT_CONNECTED', () => {
    const rows = [
      { name: 'read_issues', kind: 'read', state: 'TOOL_DISABLED', missing: [], requires: [] },
      { name: 'read_page_seo', kind: 'read', state: 'NOT_AVAILABLE', missing: ['bridge'], requires: ['bridge'] },
      { name: 'propose_meta_title', kind: 'propose', state: 'OK', missing: [], requires: ['bridge'] },
    ];
    const ctx = (wp) => ({ connections: { wordpress: wp } });
    const opt = { minBridgeVersion: '1.5.0', isAtLeast: isVersionAtLeast };
    const a = toToolAvailability(rows, ctx({ connected: true, bridgeInstalled: false }), opt);
    assert.deepEqual(a.map((x) => x.reason), ['TOOL_DISABLED', 'BRIDGE_REQUIRED', 'BRIDGE_REQUIRED']);
    for (const v of [null, '1.4.9']) assert.equal(toToolAvailability(rows, ctx({ connected: true, bridgeInstalled: true, bridgeVersion: v }), opt)[2].reason, 'BRIDGE_REQUIRED', String(v));
    assert.equal(toToolAvailability(rows, ctx({ connected: true, bridgeInstalled: true, bridgeVersion: '1.7.0' }), opt)[2].available, true);
    assert.deepEqual(toToolAvailability(rows, ctx({ connected: false }), opt).slice(1).map((x) => x.reason), ['NOT_CONNECTED', 'BRIDGE_REQUIRED']);
  });
});

describe('policies', () => {
  test('GET defaults to ask; PUT sets never/ask; "auto" and unknown tools are refused and nothing is stored', async (t) => {
    if (skip(t)) return;
    const g = await call('GET', p(projects.a, '/policies'), { as: users.a });
    assert.equal(g.status, 200);
    assert.deepEqual(g.json.data.modes, ['ask', 'never']);
    assert.ok(g.json.data.policies.every((x) => x.mode === 'ask'));
    const put = await call('PUT', p(projects.a, '/policies'), { as: users.a, body: { tool: 'propose_canonical', mode: 'never' } });
    assert.equal(put.status, 200);
    assert.equal(put.json.data.policies.find((x) => x.tool === 'propose_canonical').mode, 'never');
    const auto = await call('PUT', p(projects.a, '/policies'), { as: users.a, body: { policies: { propose_meta_title: 'never', propose_faq_schema: 'auto' } } });
    assert.equal(auto.status, 400);
    assert.equal(auto.json.code, 'INVALID_POLICY');
    assert.equal(await AgentToolPolicy.countDocuments({ projectId: projects.a._id, tool: 'propose_meta_title' }), 0, 'all-or-nothing');
    assert.equal((await call('PUT', p(projects.a, '/policies'), { as: users.a, body: { tool: 'delete_site', mode: 'never' } })).json.code, 'UNKNOWN_TOOL');
    assert.equal((await call('PUT', p(projects.a, '/policies'), { as: users.a, body: { tool: 'propose_canonical', mode: 'never', projectId: String(projects.b._id) } })).json.code, 'PROJECT_ID_CONFLICT');
    assert.equal(await AgentToolPolicy.countDocuments({ projectId: projects.b._id }), 0);
  });
});

describe('review drafts', () => {
  test('list (open by default), discard, 409 when not open, another project\'s draft is 404', async (t) => {
    if (skip(t)) return;
    const mk = (proj, over = {}) => ReviewReplyDraft.create({ projectId: proj._id, reviewId: new mongoose.Types.ObjectId(), googleReviewId: 'g', text: 'Thank you!', createdBy: { kind: 'agent' }, ...over });
    const open = await mk(projects.a); await mk(projects.a, { status: 'posted' }); const other = await mk(projects.b);
    const list = await call('GET', p(projects.a, '/review-drafts'), { as: users.a });
    assert.equal(list.status, 200);
    assert.deepEqual(list.json.data.drafts.map((d) => d.id), [String(open._id)]);
    assert.equal((await call('GET', p(projects.a, '/review-drafts?status=all'), { as: users.a })).json.data.drafts.length, 2);
    const d = await call('POST', p(projects.a, `/review-drafts/${open._id}/discard`), { as: users.a });
    assert.equal(d.status, 200);
    assert.equal(d.json.data.draft.status, 'discarded');
    assert.equal((await call('POST', p(projects.a, `/review-drafts/${open._id}/discard`), { as: users.a })).json.code, 'DRAFT_NOT_OPEN');
    assert.equal((await call('POST', p(projects.a, `/review-drafts/${other._id}/discard`), { as: users.a })).status, 404);
    assert.equal((await ReviewReplyDraft.findById(other._id).lean()).status, 'draft');
  });
});
