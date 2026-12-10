import '../../../../testing/testDbGuard.js'; // refuses odito_dev / remote MongoDB in tests (must stay first)
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import dotenv from 'dotenv';
import mongoose from 'mongoose';

import AgentChange from '../../model/AgentChange.js';
import { createChangeService } from '../../service/changeService.js';
import { createWriters } from '../writers/index.js';
import { createProposeTools } from './proposeTools.js';
import { createToolRegistry } from '../registry.js';
import { forbiddenFieldsCheck, createSchemaCheck, createUrlCheck, createRunCapCheck, createLimitsCheck } from '../validation.js';
import { wrapSiteText } from '../siteText.js';
import oditoSeoBridgeService from '../../../external_integration/service/oditoSeoBridgeService.js';

// End to end through the REAL Phase 2 change service and writers, with a fake Bridge that records every call and a
// throwaway local MongoDB (random name, dropped at the end). Proves: a propose tool creates an AgentChange in
// "proposed" with the reason, and sends NO write to WordPress.
dotenv.config();
const DB_NAME = `odito_agentpropose_test_${crypto.randomBytes(4).toString('hex')}`;
let mongoAvailable = false;
before(async () => {
  try {
    await mongoose.connect(process.env.MONGO_URI || 'mongodb://127.0.0.1:27017', { dbName: DB_NAME, serverSelectionTimeoutMS: 1500 });
    await AgentChange.init();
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

const projectId = new mongoose.Types.ObjectId().toString();
const runId = new mongoose.Types.ObjectId().toString();
const WRITE_METHODS = ['writeSeoField', 'writeFaqSchema', 'deleteFaqSchema', 'swapMediaAlt', 'writeRatingSchema', 'updateSiteSchemaField'];

function setup({ industry = null } = {}) {
  const bridgeCalls = [];
  const rec = (name, value) => async (...args) => { bridgeCalls.push(name); return value; };
  const bridge = {
    SUPPORTED_FIELDS: oditoSeoBridgeService.SUPPORTED_FIELDS,
    readSeoData: rec('readSeoData', { provider: 'yoast', fields: { title: 'Old title that is far too long for a search result page', meta_description: null, canonical: null } }),
    readFaqSchema: rec('readFaqSchema', { pairs: null }),
    readMediaAlt: rec('readMediaAlt', { id: 12, alt: '', file: '2026/11/cat.jpg' }),
    ...Object.fromEntries(WRITE_METHODS.map((m) => [m, rec(m, {})])),
  };
  const writers = createWriters({
    bridge,
    resolvePage: async () => ({ postId: 42, postType: 'pages' }),
    pageFaqPairs: async () => [{ question: 'Do you ship abroad?', answer: 'Yes, to the EU.' }],
  });
  const svc = createChangeService({
    writers,
    siteContext: async (pid) => ({ projectId: String(pid), connection: { site_url: 'https://shop.example' }, bridge: { installed: true, version: '1.7.0' } }),
    log: { info: () => {}, warn: () => {}, error: () => {} },
  });
  const ctx = Object.freeze({
    projectId, userId: new mongoose.Types.ObjectId().toString(), runId,
    project: Object.freeze({ id: projectId, mainUrl: 'https://shop.example', industry }),
    plan: Object.freeze({ id: null }),
    connections: Object.freeze({
      wordpress: Object.freeze({ connected: true, bridgeInstalled: true, bridgeVersion: '1.7.0' }),
      searchConsole: Object.freeze({ connected: false, siteUrl: null }),
      businessProfile: Object.freeze({ connected: false }),
    }),
  });
  const zero = { callsInRun: async () => 0, proposalsSince: async () => 0, userCallsSince: async () => 0 };
  const reg = createToolRegistry({
    tools: createProposeTools({
      changeService: async () => svc,
      findCrawledPage: async () => ({ images: [{ src: 'https://shop.example/wp-content/uploads/2026/11/cat.jpg', wp_attachment_id: 12, alt: '' }] }),
      resolveAttachment: async (c, snap) => ({ status: 'resolved', attachmentId: snap.wpAttachmentId }),
    }),
    policyStore: { getPolicies: async () => new Map() },
    inputChecks: [createRunCapCheck({ counters: zero }), forbiddenFieldsCheck, createSchemaCheck()],
    checks: [createUrlCheck({ resolvePage: async (c, url) => ({ type: 'page', id: 42, url }) }), createLimitsCheck({ counters: zero, getAllowance: () => ({ allowed: true, monthlyToolCalls: null }) })],
    finish: (c, def, r) => wrapSiteText(r, def.siteTextFields),
  });
  return { reg, ctx, bridgeCalls };
}
const REASON = 'The current title is too long and is cut off in search results.';

test('propose_meta_title stores a "proposed" AgentChange with the reason and writes nothing to WordPress', async (t) => {
  if (!mongoAvailable) return t.skip('MongoDB not available');
  const { reg, ctx, bridgeCalls } = setup();
  const r = await reg.runTool(ctx, 'propose_meta_title', { pageUrl: 'https://shop.example/about', value: 'About Shop Example', reason: REASON });
  assert.equal(r.code, 'OK', r.content);
  const out = JSON.parse(r.content);
  const doc = await AgentChange.findById(out.changeId).lean();
  assert.equal(doc.status, 'proposed');
  assert.equal(doc.tool, 'meta_title');
  assert.equal(doc.reason, REASON);
  assert.equal(String(doc.runId), runId);
  assert.equal(doc.proposedBy.kind, 'agent');
  assert.deepEqual({ type: doc.target.type, id: doc.target.id, field: doc.target.field }, { type: 'page', id: 42, field: 'title' });
  assert.equal(doc.before, 'Old title that is far too long for a search result page');
  assert.equal(doc.after, 'About Shop Example');
  assert.equal(doc.writeState, 'pending');
  assert.deepEqual(bridgeCalls.filter((c) => WRITE_METHODS.includes(c)), []);
  assert.ok(bridgeCalls.includes('readSeoData'));

  // Same proposal again: the open one is returned, no second record.
  const again = JSON.parse((await reg.runTool(ctx, 'propose_meta_title', { pageUrl: 'https://shop.example/about', value: 'About Shop Example', reason: REASON })).content);
  assert.equal(again.changeId, out.changeId);
  assert.equal(again.created, false);
});

test('Phase 2 bounds still apply through the tool (VALUE_OUT_OF_BOUNDS), nothing stored', async (t) => {
  if (!mongoAvailable) return t.skip('MongoDB not available');
  const { reg, ctx } = setup();
  const before = await AgentChange.countDocuments({ projectId });
  const r = await reg.runTool(ctx, 'propose_meta_title', { pageUrl: 'https://shop.example/x', value: 'Too short', reason: REASON });
  assert.equal(r.code, 'VALUE_OUT_OF_BOUNDS');
  assert.equal(await AgentChange.countDocuments({ projectId }), before);
});

test('propose_faq_schema on a healthcare project stores review.humanRequired; propose_image_alt stores an attachment target; no writes', async (t) => {
  if (!mongoAvailable) return t.skip('MongoDB not available');
  const { reg, ctx, bridgeCalls } = setup({ industry: 'healthcare' });
  const faq = await reg.runTool(ctx, 'propose_faq_schema', { pageUrl: 'https://shop.example/faq', pairs: [{ question: 'Do you ship abroad?', answer: 'Yes, to the EU.' }], reason: REASON });
  assert.equal(faq.code, 'OK', faq.content);
  const faqDoc = await AgentChange.findById(JSON.parse(faq.content).changeId).lean();
  assert.equal(faqDoc.review.humanRequired, true);
  assert.equal(JSON.parse(faq.content).humanReviewRequired, true);

  const notOnPage = await reg.runTool(ctx, 'propose_faq_schema', { pageUrl: 'https://shop.example/faq', pairs: [{ question: 'Invented question?', answer: 'Invented.' }], reason: REASON });
  assert.equal(notOnPage.code, 'FAQ_NOT_ON_PAGE');

  const alt = await reg.runTool(ctx, 'propose_image_alt', { pageUrl: 'https://shop.example/pets', attachmentId: 12, value: 'A grey cat asleep on a sofa', reason: REASON });
  assert.equal(alt.code, 'OK', alt.content);
  const altDoc = await AgentChange.findById(JSON.parse(alt.content).changeId).lean();
  assert.deepEqual({ type: altDoc.target.type, id: altDoc.target.id, field: altDoc.target.field, file: altDoc.target.file }, { type: 'attachment', id: 12, field: 'alt', file: '2026/11/cat.jpg' });
  assert.equal(altDoc.status, 'proposed');
  assert.deepEqual(bridgeCalls.filter((c) => WRITE_METHODS.includes(c)), []);
});

test('changeService.propose: an unresolvable page is a ChangeError (422 PAGE_NOT_RESOLVED), a site failure while resolving is a 502', async (t) => {
  if (!mongoAvailable) return t.skip('MongoDB not available');
  const base = { readSeoData: async () => ({ fields: {} }), SUPPORTED_FIELDS: oditoSeoBridgeService.SUPPORTED_FIELDS };
  const svcWith = (resolvePage) => createChangeService({
    writers: createWriters({ bridge: base, resolvePage }),
    siteContext: async (pid) => ({ projectId: String(pid), connection: {}, bridge: { installed: true, version: '1.7.0' } }),
    log: { info: () => {} },
  });
  const args = { projectId, tool: 'meta_title', target: { url: 'https://shop.example/nope' }, after: 'A perfectly fine title', proposedBy: { kind: 'test' } };
  await assert.rejects(svcWith(async () => null).propose(args), (e) => e.name === 'ChangeError' && e.code === 'PAGE_NOT_RESOLVED' && e.statusCode === 422);
  await assert.rejects(svcWith(async () => { throw new Error('socket hang up'); }).propose(args), (e) => e.name === 'ChangeError' && e.statusCode === 502);
});
