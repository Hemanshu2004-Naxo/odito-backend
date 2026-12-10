import '../../../testing/testDbGuard.js'; // refuses odito_dev / remote MongoDB in tests (must stay first)
import { describe, test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import dotenv from 'dotenv';
import mongoose from 'mongoose';

import AgentChange from '../../agent/model/AgentChange.js';
import { createChangeService, ChangeError } from '../../agent/service/changeService.js';
import { createWixHomepageSeoWriter } from '../../agent/tools/writers/wixHomepageSeoWriter.js';
import { WixApiError } from './wixApi.js';
import { tagKey, tagValue, unwrapResolved } from './wixSeoTags.js';
import WixConnection from '../model/WixConnection.js';
import { createWixService } from './wixService.js';

// Throwaway local MongoDB (random name, dropped at the end). Wix and the public page are in-memory fakes: no network.
dotenv.config();
process.env.WIX_CREDENTIAL_ENCRYPTION_KEY = process.env.WIX_CREDENTIAL_ENCRYPTION_KEY || crypto.randomBytes(32).toString('hex');
const DB_NAME = `odito_wix_test_${crypto.randomBytes(4).toString('hex')}`;
let mongoAvailable = false;
before(async () => {
  try {
    await mongoose.connect(process.env.MONGO_URI || 'mongodb://127.0.0.1:27017', { dbName: DB_NAME, serverSelectionTimeoutMS: 1500 });
    await AgentChange.syncIndexes();
    await WixConnection.syncIndexes();
    mongoAvailable = true;
  } catch { /* skipped */ }
});
after(async () => {
  if (mongoAvailable) { await Promise.all(Object.values(mongoose.models).map((m) => m.init().catch(() => {}))); await mongoose.connection.dropDatabase().catch(() => {}); }
  await mongoose.disconnect().catch(() => {});
});
const skip = () => !mongoAvailable;

const PROJECT = new mongoose.Types.ObjectId();
const USER = new mongoose.Types.ObjectId();
const HOME = 'https://www.vibrant.example';
const ITEM = 'c1dmp';
const KEY = 'IST.test-wix-api-key-ABCDEFGHIJ0123456789';
const SITE_ID = '1a2b3c4d-1234-5678-9abc-1234567890ab';

const OG = { type: 'meta', props: { property: 'og:image', content: 'https://static.wixstatic.com/hero.jpg' }, custom: false, disabled: false };
const CUSTOM = { type: 'meta', props: { name: 'theme-color', content: '#ff3366' }, custom: true };
const PATTERN = [
  { type: 'title', children: 'Home | Vibrant Online Store' },
  { type: 'meta', props: { name: 'description', content: 'Shop bright, sustainable homeware.' } },
  { type: 'meta', props: { name: 'robots', content: 'index, follow' } },
  { type: 'link', props: { rel: 'canonical', href: HOME } },
];
const clone = (v) => JSON.parse(JSON.stringify(v));

/** A Wix page with a draft and a published revision; the public page renders the published one. */
function makeWix({ draft = [OG, CUSTOM], published = null, publishedExists = true } = {}) {
  const s = { draft: clone(draft), published: clone(published ?? draft), publishedExists, staleFetches: 0, lastHtml: null, setCalls: [], resetCalls: 0, failSet: null, headers: [] };
  const resolve = (own) => {
    const map = new Map(PATTERN.map((t) => [tagKey(t), t]));
    for (const t of own) map.set(tagKey(t), t);
    return [...map.values()].map((tag) => ({ tag, source: own.includes(tag) ? 'ITEM' : 'TAG_SOURCE_DEFAULT_PATTERN' }));
  };
  const render = () => {
    const tags = resolve(s.published).map(unwrapResolved).filter((t) => t.disabled !== true);
    const parts = tags.map((t) => {
      if (t.type === 'title') return `<title>${t.children}</title>`;
      if (t.type === 'link') return `<link rel="${t.props.rel}" href="${t.props.href}">`;
      const attr = t.props.name ? `name="${t.props.name}"` : `property="${t.props.property}"`;
      return `<meta ${attr} content="${tagValue(t)}">`;
    });
    return `<html><head>${parts.join('')}<meta name="generator" content="Wix.com Website Builder"></head><body>"routes":{"./":{"type":"Static","pageId":"${ITEM}"}}</body></html>`;
  };
  const api = {
    async getItemSeoTags(creds, itemId) {
      s.headers.push(creds);
      assert.equal(itemId, ITEM);
      return { itemId, tags: clone(s.draft), hasOverride: s.draft.length > 0, resolvedTags: resolve(clone(s.draft)) };
    },
    async listStaticPageSeoTags() {
      return [{ itemId: 'about1', tags: [], resolvedTags: [{ tag: { type: 'link', props: { rel: 'canonical', href: `${HOME}/about` } } }] }, { itemId: ITEM, tags: clone(s.draft), resolvedTags: resolve(clone(s.draft)) }];
    },
    async listPublishedSiteUrls() { return [{ url: HOME, primary: true, urlType: 'PREMIUM' }]; },
    async setItemSeoTags(creds, itemId, tags, { publish }) {
      s.setCalls.push({ itemId, tags: clone(tags), publish });
      if (s.failSet) { const e = s.failSet; s.failSet = null; if (e.kind === 'partial') s.draft = clone(tags); throw e; }
      s.draft = clone(tags);
      if (publish && !s.publishedExists) throw new WixApiError('DRAFT_SAVED_NOT_PUBLISHED', 'Wix saved the change to the page draft but did not publish it.', { status: 428, kind: 'partial' });
      if (publish) s.published = clone(tags);
      return { itemSeoTags: { itemId, tags } };
    },
    async resetItemSeoTagsToDefault() { s.resetCalls += 1; s.draft = []; s.published = []; return {}; },
  };
  const fetchHtml = async () => {
    if (s.staleFetches > 0 && s.lastHtml) { s.staleFetches -= 1; return { html: s.lastHtml }; }
    s.lastHtml = render();
    return { html: s.lastHtml };
  };
  return { s, api, fetchHtml };
}

let wix; let svc;
function setup(options) {
  wix = makeWix(options);
  const writer = createWixHomepageSeoWriter({ api: wix.api, fetchHtml: wix.fetchHtml, verifyAttempts: 2, verifyDelayMs: 0, sleepFn: async () => {} });
  svc = createChangeService({
    writers: { wix_homepage_seo: writer },
    siteContext: async (projectId, tool) => {
      assert.equal(tool, 'wix_homepage_seo');
      return { projectId: String(projectId), platform: 'wix', connection: { status: 'connected', homepage: { item_id: ITEM, url: HOME } }, credentials: { apiKey: KEY, siteId: SITE_ID }, bridge: null };
    },
    holder: 'test',
    log: { info() {} },
  });
}
const NEW = { title: 'Vibrant Online Store | Bright Homeware', description: 'Colourful, sustainable homeware shipped fast. Free returns on every order.' };
const propose = (value = NEW) => svc.propose({ projectId: PROJECT, tool: 'wix_homepage_seo', target: { url: HOME }, after: value, proposedBy: { kind: 'user' } });
const approveAndRun = async (change) => {
  await svc.approve({ projectId: PROJECT, changeId: change._id, userId: USER });
  return svc.execute({ projectId: PROJECT, changeId: change._id, userId: USER });
};

beforeEach(async () => { if (mongoAvailable) { await AgentChange.deleteMany({}); await WixConnection.deleteMany({}); } });

describe('Wix homepage SEO through the change service', () => {
  test('propose stores the live values as before and the full merged tag list as after; nothing is written', async (t) => {
    if (skip()) return t.skip('no local MongoDB');
    setup();
    const { change } = await propose();
    assert.equal(change.status, 'proposed');
    assert.equal(change.proposedBy.kind, 'user');
    assert.deepEqual({ title: change.before.title, description: change.before.description }, { title: 'Home | Vibrant Online Store', description: 'Shop bright, sustainable homeware.' });
    assert.deepEqual(change.after.tags.map(tagKey), ['meta:property:og:image', 'meta:name:theme-color', 'title', 'meta:name:description']);
    assert.equal(wix.s.setCalls.length, 0);
  });

  test('approve -> one Set call with publish:true that keeps every unrelated tag -> verified only once the public page shows both', async (t) => {
    if (skip()) return t.skip('no local MongoDB');
    setup();
    const { change } = await propose();
    const done = await approveAndRun(change);
    assert.equal(done.status, 'verified');
    assert.equal(done.verification.live.state, 'live');
    assert.equal(wix.s.setCalls.length, 1);
    const call = wix.s.setCalls[0];
    assert.equal(call.publish, true);
    assert.deepEqual(call.tags[0], OG);
    assert.deepEqual(call.tags[1], CUSTOM, 'custom tag kept with its custom flag');
    assert.equal(wix.s.headers.every((c) => c.apiKey === KEY && c.siteId === SITE_ID), true);
  });

  test('undo writes the previous override list back exactly (publish:true) and checks the public page', async (t) => {
    if (skip()) return t.skip('no local MongoDB');
    setup();
    const { change } = await propose();
    await approveAndRun(change);
    const undone = await svc.undo({ projectId: PROJECT, changeId: change._id, userId: USER });
    assert.equal(undone.status, 'rolled_back');
    assert.equal(undone.rollback.ok, true);
    assert.equal(undone.rollback.live.state, 'live');
    assert.deepEqual(wix.s.draft, [OG, CUSTOM]);
    assert.deepEqual(wix.s.setCalls[1].tags, [OG, CUSTOM]);
  });

  test('a page that inherited everything is reset to default on undo (inheritance restored, no empty list sent)', async (t) => {
    if (skip()) return t.skip('no local MongoDB');
    setup({ draft: [] });
    const { change } = await propose();
    assert.equal(change.before.hasOverride, false);
    await approveAndRun(change);
    const undone = await svc.undo({ projectId: PROJECT, changeId: change._id, userId: USER });
    assert.equal(undone.status, 'rolled_back');
    assert.equal(wix.s.resetCalls, 1);
    assert.equal(wix.s.setCalls.length, 1);
  });

  test('a draft-only edit to an unrelated tag stops the proposal (nothing written) and explains it', async (t) => {
    if (skip()) return t.skip('no local MongoDB');
    setup({ draft: [{ ...OG, props: { property: 'og:image', content: 'https://static.wixstatic.com/NEW.jpg' } }], published: [OG] });
    await assert.rejects(propose(), (e) => {
      assert.ok(e instanceof ChangeError);
      assert.equal(e.code, 'DRAFT_LIVE_CONFLICT');
      assert.equal(e.statusCode, 409);
      assert.match(e.message, /og:image/);
      assert.ok(Array.isArray(e.details.conflicts));
      return true;
    });
    assert.equal(wix.s.setCalls.length, 0);
    assert.equal(await AgentChange.countDocuments(), 0);
  });

  test('a live-only tag stops the proposal', async (t) => {
    if (skip()) return t.skip('no local MongoDB');
    setup({ draft: [OG], published: [OG, { type: 'meta', props: { name: 'twitter:card', content: 'summary_large_image' } }] });
    await assert.rejects(propose(), (e) => e.code === 'DRAFT_LIVE_CONFLICT' && /twitter:card/.test(e.message));
  });

  test('an unpublished draft title stops the proposal (undo would otherwise publish a title that was never live)', async (t) => {
    if (skip()) return t.skip('no local MongoDB');
    setup({ draft: [OG, { type: 'title', children: 'Draft title' }], published: [OG] });
    await assert.rejects(propose(), (e) => e.code === 'DRAFT_LIVE_CONFLICT' && /title/i.test(e.message));
  });

  test('a conflict that appears after approval stops execution: failed, nothing written', async (t) => {
    if (skip()) return t.skip('no local MongoDB');
    setup();
    const { change } = await propose();
    wix.s.published.push({ type: 'meta', props: { name: 'robots', content: 'noindex' } });
    const done = await approveAndRun(change);
    assert.equal(done.status, 'failed');
    assert.equal(done.error.code, 'DRAFT_LIVE_CONFLICT');
    assert.equal(wix.s.setCalls.length, 0);
  });

  test('a page edited in Wix after the proposal is not overwritten (LIVE_VALUE_CHANGED)', async (t) => {
    if (skip()) return t.skip('no local MongoDB');
    setup();
    const { change } = await propose();
    wix.s.draft = [OG];
    const done = await approveAndRun(change);
    assert.equal(done.status, 'failed');
    assert.equal(done.error.code, 'LIVE_VALUE_CHANGED');
    assert.equal(wix.s.setCalls.length, 0);
  });

  test('a permission error is failed with WIX_PERMISSION_DENIED and the Wix explanation', async (t) => {
    if (skip()) return t.skip('no local MongoDB');
    setup();
    const { change } = await propose();
    wix.s.failSet = new WixApiError('WIX_PERMISSION_DENIED', 'The Wix API key is valid but does not have permission for this.', { status: 403, kind: 'refused' });
    const done = await approveAndRun(change);
    assert.equal(done.status, 'failed');
    assert.equal(done.error.code, 'WIX_PERMISSION_DENIED');
    assert.match(done.error.message, /permission/);
    assert.deepEqual(wix.s.draft, [OG, CUSTOM]);
  });

  test('a draft-only save is executed (never verified) with DRAFT_SAVED_NOT_PUBLISHED; publishing in Wix + re-check -> verified', async (t) => {
    if (skip()) return t.skip('no local MongoDB');
    setup({ publishedExists: false });
    const { change } = await propose();
    const done = await approveAndRun(change);
    assert.equal(done.status, 'executed');
    assert.equal(done.error.code, 'DRAFT_SAVED_NOT_PUBLISHED');
    assert.equal(done.verification.live.state, 'draft_only');
    // The person publishes the site in Wix.
    wix.s.published = clone(wix.s.draft);
    const rechecked = await svc.recheckLive({ projectId: PROJECT, changeId: change._id, userId: USER });
    assert.equal(rechecked.status, 'verified');
    assert.equal(rechecked.error, null);
  });

  test('a verification delay (public page still old) is executed + pending, and a later re-check verifies it', async (t) => {
    if (skip()) return t.skip('no local MongoDB');
    setup();
    const { change } = await propose();
    await wix.fetchHtml(); // warm the "cache" with the old page
    wix.s.staleFetches = 99;
    // preflight reads the stale (== current) page fine; after the write the page keeps serving the old copy
    const done = await approveAndRun(change);
    assert.equal(done.status, 'executed');
    assert.equal(done.verification.live.state, 'pending');
    assert.equal(done.verification.live.observed.title, 'Home | Vibrant Online Store');
    wix.s.staleFetches = 0;
    const rechecked = await svc.recheckLive({ projectId: PROJECT, changeId: change._id, userId: USER });
    assert.equal(rechecked.status, 'verified');
    assert.equal(rechecked.verification.live.state, 'live');
  });

  test('bad values are refused before anything is read or written', async (t) => {
    if (skip()) return t.skip('no local MongoDB');
    setup();
    await assert.rejects(propose({ title: '', description: 'x' }), (e) => e.code === 'VALUE_OUT_OF_BOUNDS');
    await assert.rejects(propose({ title: 'Line\nbreak', description: 'x' }), (e) => e.code === 'VALUE_NOT_STORABLE_AS_IS');
    await assert.rejects(propose({ title: 'Home | Vibrant Online Store', description: 'Shop bright, sustainable homeware.' }), (e) => e.code === 'NO_CHANGE');
  });
});

describe('WixConnection + wixService', () => {
  test('the API key is encrypted at rest, never serialized, and the status shape carries only its last 4 characters', async (t) => {
    if (skip()) return t.skip('no local MongoDB');
    const service = createWixService({ api: makeWix().api });
    const status = await service.connect({ projectId: PROJECT, userId: USER, siteId: SITE_ID, apiKey: KEY });
    assert.equal(status.status, 'not_tested');
    assert.equal(status.apiKeyLast4, KEY.slice(-4));
    assert.ok(!JSON.stringify(status).includes(KEY));
    const raw = await mongoose.connection.db.collection('wixconnections').findOne({ project_id: PROJECT });
    assert.match(raw.api_key, /^enc:v1:/);
    assert.ok(!JSON.stringify(raw).includes(KEY));
    const doc = await WixConnection.findOne({ project_id: PROJECT });
    assert.equal(doc.api_key, KEY);
    assert.ok(!JSON.stringify(doc.toJSON()).includes(KEY));
  });

  test('connect validates the Site ID and key shape; nothing is stored for bad input', async (t) => {
    if (skip()) return t.skip('no local MongoDB');
    const service = createWixService({ api: makeWix().api });
    await assert.rejects(service.connect({ projectId: PROJECT, userId: USER, siteId: 'not-a-guid', apiKey: KEY }), (e) => e.code === 'INVALID_SITE_ID');
    await assert.rejects(service.connect({ projectId: PROJECT, userId: USER, siteId: SITE_ID, apiKey: 'short' }), (e) => e.code === 'INVALID_API_KEY');
    assert.equal(await WixConnection.countDocuments(), 0);
  });

  test('Test Connection matches the published homepage to the Wix item id and saves it; a failure is saved as test_failed', async (t) => {
    if (skip()) return t.skip('no local MongoDB');
    const fake = makeWix();
    const service = createWixService({ api: fake.api, fetchHtml: fake.fetchHtml });
    await service.connect({ projectId: PROJECT, userId: USER, siteId: SITE_ID, apiKey: KEY });
    const status = await service.testConnection(PROJECT);
    assert.equal(status.status, 'connected');
    assert.deepEqual({ itemId: status.homepage.itemId, url: status.homepage.url }, { itemId: ITEM, url: HOME });
    assert.equal(status.homepage.evidence.length, 2);

    const denied = createWixService({ api: { ...fake.api, listStaticPageSeoTags: async () => { throw new WixApiError('WIX_PERMISSION_DENIED', 'no permission', { status: 403 }); } }, fetchHtml: fake.fetchHtml });
    await assert.rejects(denied.testConnection(PROJECT), (e) => e.code === 'WIX_PERMISSION_DENIED' && e.statusCode === 403);
    const after = await service.getStatus(PROJECT);
    assert.equal(after.status, 'test_failed');
    assert.equal(after.lastErrorCode, 'WIX_PERMISSION_DENIED');
  });

  test('readHomepageSeo shows live + saved values and whether draft and live reconcile', async (t) => {
    if (skip()) return t.skip('no local MongoDB');
    const fake = makeWix({ draft: [OG], published: [OG, { type: 'meta', props: { name: 'twitter:card', content: 'summary' } }] });
    const service = createWixService({ api: fake.api, fetchHtml: fake.fetchHtml, ChangeModel: async () => AgentChange });
    await service.connect({ projectId: PROJECT, userId: USER, siteId: SITE_ID, apiKey: KEY });
    await service.testConnection(PROJECT);
    const seo = await service.readHomepageSeo(PROJECT);
    assert.equal(seo.live.title, 'Home | Vibrant Online Store');
    assert.equal(seo.source.title, 'inherited');
    assert.equal(seo.reconcile.safe, false);
    assert.equal(seo.reconcile.conflicts[0].reason, 'live_only');
  });
});
