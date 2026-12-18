import '../../../testing/testDbGuard.js'; // refuses odito_dev / remote MongoDB in tests (must stay first)
import { describe, test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import dotenv from 'dotenv';
import mongoose from 'mongoose';

import AgentChange from '../model/AgentChange.js';
import { createChangeService } from './changeService.js';
import { createBreadcrumbSchemaWriter } from '../tools/writers/breadcrumbSchemaWriter.js';

// The site-wide breadcrumb switch through the REAL change service and writer; the Bridge and the public pages are fakes.
dotenv.config();
const DB_NAME = `odito_agentbc_test_${crypto.randomBytes(4).toString('hex')}`;
let mongoAvailable = false;
before(async () => {
  try {
    await mongoose.connect(process.env.MONGO_URI || 'mongodb://127.0.0.1:27017', { dbName: DB_NAME, serverSelectionTimeoutMS: 1500 });
    await AgentChange.syncIndexes();
    mongoAvailable = true;
  } catch { /* skipped */ }
});
after(async () => {
  if (mongoAvailable) { await Promise.all(Object.values(mongoose.models).map((m) => m.init().catch(() => {}))); await mongoose.connection.dropDatabase().catch(() => {}); }
  await mongoose.disconnect().catch(() => {});
});

const PROJECT = new mongoose.Types.ObjectId();
const USER = new mongoose.Types.ObjectId();
const SITE = 'https://infiniteglobal.com';
const PAGES = ['/blockchain/', '/blog/', '/ai-automation/', '/it-consulting/', '/seo-services/'].map((p, i) => ({
  url: `${SITE}${p}`, postId: 10 + i, trail: [{ name: 'Home', url: `${SITE}/` }, { name: p.replace(/\//g, ''), url: `${SITE}${p}` }],
}));

let bridge; let verifyResult; let svc;
beforeEach(async () => {
  if (mongoAvailable) await AgentChange.deleteMany({});
  bridge = {
    enabled: false, puts: [],
    async readBreadcrumbOutput() { return { enabled: this.enabled }; },
    async setBreadcrumbOutput(_c, { enabled, expected, purgePostIds }) {
      this.puts.push({ enabled, expected, purgePostIds });
      if (expected !== null && expected !== this.enabled) throw Object.assign(new Error('changed'), { code: 'CONFLICT' });
      this.enabled = enabled;
      return { enabled };
    },
  };
  verifyResult = { ok: true, state: 'verified', at: new Date(), pages: [], failed: [] };
  const writer = createBreadcrumbSchemaWriter({
    bridge,
    verifyOn: async () => verifyResult,
    verifyOff: async () => ({ ok: true, state: 'off', at: new Date(), pages: [], failed: [] }),
  });
  svc = createChangeService({
    writers: { breadcrumb_schema: writer },
    siteContext: async (projectId) => ({ projectId: String(projectId), connection: { site_url: SITE }, bridge: { installed: true, version: '1.11.0' } }),
    holder: 'test', log: { info() {}, warn() {} },
  });
});

const proposeAndApprove = async () => {
  const { change } = await svc.propose({ projectId: PROJECT, tool: 'breadcrumb_schema', target: { scope: 'site' }, after: { enabled: true, pages: PAGES }, reason: 'Adds breadcrumbs to the flagged pages.', proposedBy: { kind: 'test' } });
  await svc.approve({ projectId: PROJECT, changeId: change._id, userId: USER });
  return change;
};

describe('breadcrumb_schema: one site-wide change', () => {
  test('one proposal for all pages; the site target and the previewed trails are stored', async (t) => {
    if (!mongoAvailable) return t.skip('no local MongoDB');
    const change = await proposeAndApprove();
    assert.equal(change.target.type, 'site');
    assert.equal(change.target.url, `${SITE}/`);
    assert.deepEqual(change.before, { enabled: false });
    assert.equal(change.after.pages.length, 5);
  });

  test('verified on every page -> verified; the pages\' caches are purged with the write', async (t) => {
    if (!mongoAvailable) return t.skip('no local MongoDB');
    const change = await proposeAndApprove();
    const done = await svc.execute({ projectId: PROJECT, changeId: change._id, userId: USER });
    assert.equal(done.status, 'verified');
    assert.equal(bridge.enabled, true);
    assert.deepEqual(bridge.puts[0], { enabled: true, expected: false, purgePostIds: [10, 11, 12, 13, 14] });
  });

  test('a page fails verification -> the switch is turned back off at once (AUTO_ROLLBACK), with the failing page kept', async (t) => {
    if (!mongoAvailable) return t.skip('no local MongoDB');
    verifyResult = { ok: false, state: 'failed', at: new Date(), pages: [], failed: [{ url: PAGES[1].url, reasons: ['2 BreadcrumbList entities — a page should have one.'] }] };
    const change = await proposeAndApprove();
    const done = await svc.execute({ projectId: PROJECT, changeId: change._id, userId: USER });
    assert.equal(done.status, 'rolled_back');
    assert.equal(bridge.enabled, false, 'the switch is off again');
    assert.deepEqual(bridge.puts.map((p) => [p.enabled, p.expected]), [[true, false], [false, true]]);
    assert.equal(done.rollback.ok, true);
    assert.deepEqual(done.verification.live.failed.map((f) => f.url), [PAGES[1].url]);
    assert.deepEqual(done.history.map((h) => [h.status, h.code]).slice(-3), [['executed', null], ['rolling_back', null], ['rolled_back', 'AUTO_ROLLBACK']]);
  });

  test('a person turned it on meanwhile -> the write is refused, nothing changes', async (t) => {
    if (!mongoAvailable) return t.skip('no local MongoDB');
    const change = await proposeAndApprove();
    bridge.enabled = true;
    const done = await svc.execute({ projectId: PROJECT, changeId: change._id, userId: USER });
    assert.equal(done.status, 'failed');
    assert.equal(done.error.code, 'LIVE_VALUE_CHANGED');
  });

  test('a page on another site, or a one-item trail, is refused at propose', async (t) => {
    if (!mongoAvailable) return t.skip('no local MongoDB');
    const bad = [{ ...PAGES[0], url: 'https://evil.example/x' }];
    await assert.rejects(svc.propose({ projectId: PROJECT, tool: 'breadcrumb_schema', target: { scope: 'site' }, after: { enabled: true, pages: bad }, proposedBy: { kind: 'test' } }), /INVALID_VALUE|previewed trail/);
    const short = [{ ...PAGES[0], trail: [PAGES[0].trail[0]] }];
    await assert.rejects(svc.propose({ projectId: PROJECT, tool: 'breadcrumb_schema', target: { scope: 'site' }, after: { enabled: true, pages: short }, proposedBy: { kind: 'test' } }), /previewed trail/);
  });
});
