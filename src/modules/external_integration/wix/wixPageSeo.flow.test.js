import '../../../testing/testDbGuard.js'; // refuses odito_dev / remote MongoDB in tests (must stay first)
import { describe, test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import dotenv from 'dotenv';
import mongoose from 'mongoose';

import AgentChange from '../../agent/model/AgentChange.js';
import { createChangeService } from '../../agent/service/changeService.js';
import { createWixPageSeoWriter, createWixHomepageSeoWriter } from '../../agent/tools/writers/wixHomepageSeoWriter.js';
import { tagKey, tagValue, unwrapResolved, buildPageIndex, parseItemRef } from './wixSeoTags.js';
import WixConnection from '../model/WixConnection.js';
import { createWixService } from './wixService.js';

/**
 * Any Wix page (static page, blog post, store product) through the real wixService page index + the real change
 * service, against an in-memory Wix: STATIC_PAGE items keep a draft and a published revision (like Wix); BLOG_POST and
 * STORES_PRODUCT keep none (a save is live). Throwaway local MongoDB, dropped at the end.
 */
dotenv.config();
process.env.WIX_CREDENTIAL_ENCRYPTION_KEY = process.env.WIX_CREDENTIAL_ENCRYPTION_KEY || crypto.randomBytes(32).toString('hex');
const DB_NAME = `odito_wixpage_test_${crypto.randomBytes(4).toString('hex')}`;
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
const SITE = 'https://samir.wixsite.com/vibrant-online-store';
const KEY = 'IST.test-wix-api-key-ABCDEFGHIJ0123456789';
const SITE_ID = '1a2b3c4d-1234-5678-9abc-1234567890ab';
const clone = (v) => JSON.parse(JSON.stringify(v));

const canonical = (href) => ({ type: 'link', props: { rel: 'canonical', href } });
const title = (t) => ({ type: 'title', children: t });
const desc = (d) => ({ type: 'meta', props: { name: 'description', content: d } });

/** Items: [type, id, url, pattern (inherited) tags, own tags]. */
function makeWix() {
  const items = {
    'STATIC_PAGE:c1dmp': { url: SITE, pattern: [title('Home | Vibrant Online Store'), desc('Shop bright homeware.')], draft: [], published: [] },
    'STATIC_PAGE:about1': { url: `${SITE}/about`, pattern: [title('About | Vibrant Online Store'), desc('Who we are.')], draft: [], published: [] },
    'BLOG_POST:post-9': { url: `${SITE}/post/spring-colours`, pattern: [title('Spring colours | Vibrant Blog'), desc('Old blog description.')], draft: [], published: null },
    // A product's title comes from a Wix pattern; the page renders "Baseball Cap | Vibrant Online Store".
    'STORES_PRODUCT:prod-1': { url: `${SITE}/product-page/baseball-cap`, pattern: [title('Baseball Cap | Vibrant Online Store'), desc('A cap.')], draft: [], published: null },
  };
  const s = { items, setCalls: [], resetCalls: [], lists: 0, liveExtra: {} };
  const key = (type, id) => `${type}:${id}`;
  const live = (it) => (it.published === null ? it.draft : it.published); // no-draft types: a save is live
  const resolve = (it, own) => {
    const map = new Map([...it.pattern, canonical(it.url)].map((t) => [tagKey(t), t]));
    for (const t of own) map.set(tagKey(t), t);
    return [...map.values()].map((tag) => ({ tag }));
  };
  const render = (it) => {
    const tags = resolve(it, live(it)).map(unwrapResolved).filter((t) => t.disabled !== true);
    const extra = s.liveExtra[it.url] || '';
    return `<html><head>${tags.map((t) => (t.type === 'title' ? `<title>${t.children}</title>` : t.type === 'link' ? `<link rel="canonical" href="${t.props.href}">` : `<meta name="${t.props.name}" content="${tagValue(t)}">`)).join('')}${extra}</head><body></body></html>`;
  };
  const api = {
    async listItemSeoTags(creds, itemType) {
      s.lists += 1;
      return Object.entries(items).filter(([k]) => k.startsWith(`${itemType}:`)).map(([k, it]) => ({ itemId: k.split(':')[1], tags: clone(it.draft), resolvedTags: resolve(it, it.draft) }));
    },
    async getItemSeoTags(creds, itemId, itemType = 'STATIC_PAGE') {
      const it = items[key(itemType, itemId)];
      assert.ok(it, `unknown item ${itemType}:${itemId}`);
      return { itemId, tags: clone(it.draft), hasOverride: it.draft.length > 0, resolvedTags: resolve(it, clone(it.draft)) };
    },
    async setItemSeoTags(creds, itemId, tags, { publish, itemType = 'STATIC_PAGE' }) {
      s.setCalls.push({ itemType, itemId, tags: clone(tags), publish });
      const it = items[key(itemType, itemId)];
      it.draft = clone(tags);
      if (publish && it.published !== null) it.published = clone(tags);
      return {};
    },
    async resetItemSeoTagsToDefault(creds, itemId, itemType = 'STATIC_PAGE') {
      s.resetCalls.push({ itemType, itemId });
      const it = items[key(itemType, itemId)];
      it.draft = [];
      if (it.published !== null) it.published = [];
      return {};
    },
  };
  const fetchHtml = async (url) => {
    const it = Object.values(items).find((x) => x.url.replace(/\/+$/, '') === String(url).replace(/\/+$/, ''));
    if (!it) throw Object.assign(new Error('404'), { code: 'HTTP_404' });
    return { html: render(it) };
  };
  return { s, api, fetchHtml };
}

let wix; let wixService; let svc;
async function setup() {
  wix = makeWix();
  wixService = createWixService({ api: wix.api, fetchHtml: wix.fetchHtml, changeService: async () => svc });
  await WixConnection.create({
    project_id: PROJECT, user_id: USER, site_id: SITE_ID, api_key: KEY, api_key_last4: KEY.slice(-4), status: 'connected',
    site_url: SITE, homepage: { item_id: 'c1dmp', url: SITE, evidence: ['test'], matched_at: new Date() },
  });
  const deps = { api: wix.api, fetchHtml: wix.fetchHtml, verifyAttempts: 1, verifyDelayMs: 0, sleepFn: async () => {} };
  svc = createChangeService({
    writers: { wix_page_seo: createWixPageSeoWriter(deps), wix_homepage_seo: createWixHomepageSeoWriter(deps) },
    siteContext: async (projectId) => wixService.getSiteContext(projectId),
    holder: 'test',
    log: { info() {} },
  });
}
const approveAndRun = async (change) => {
  await svc.approve({ projectId: PROJECT, changeId: change._id, userId: USER });
  return svc.execute({ projectId: PROJECT, changeId: change._id, userId: USER });
};

beforeEach(async () => { if (mongoAvailable) { await AgentChange.deleteMany({}); await WixConnection.deleteMany({}); } });

describe('page index', () => {
  test('canonical URL -> item, a URL two items claim is left out', () => {
    const r = (id, url) => ({ itemId: id, resolvedTags: [{ tag: canonical(url) }] });
    const { pages, ambiguous } = buildPageIndex({ STATIC_PAGE: [r('a', `${SITE}/a`), r('dup1', `${SITE}/dup`)], BLOG_POST: [r('dup2', `${SITE}/dup/`)], STORES_PRODUCT: [{ itemId: 'x', resolvedTags: [] }] });
    assert.deepEqual(pages, [{ url: `${SITE}/a`, item_type: 'STATIC_PAGE', item_id: 'a' }]);
    assert.deepEqual(ambiguous, [`${SITE}/dup`]);
    assert.deepEqual(parseItemRef('BLOG_POST:post-9'), { itemType: 'BLOG_POST', itemId: 'post-9' });
    assert.deepEqual(parseItemRef('c1dmp'), { itemType: 'STATIC_PAGE', itemId: 'c1dmp' });
  });

  test('findPage: the homepage, a product, a blog post; an unknown page is WIX_PAGE_NOT_MATCHED; rebuilds are rate-limited', async (t) => {
    if (skip()) return t.skip('no local MongoDB');
    await setup();
    assert.deepEqual(await wixService.findPage(PROJECT, `${SITE}/`), { url: SITE, itemType: 'STATIC_PAGE', itemId: 'c1dmp', homepage: true });
    assert.equal(wix.s.lists, 0, 'the homepage needs no index');
    const p = await wixService.findPage(PROJECT, `${SITE}/product-page/baseball-cap`);
    assert.deepEqual({ itemType: p.itemType, itemId: p.itemId }, { itemType: 'STORES_PRODUCT', itemId: 'prod-1' });
    assert.equal(wix.s.lists, 3, 'one list per item type');
    assert.equal((await wixService.findPage(PROJECT, `${SITE}/post/spring-colours`)).itemType, 'BLOG_POST');
    await assert.rejects(wixService.findPage(PROJECT, `${SITE}/members`), (e) => e.code === 'WIX_PAGE_NOT_MATCHED');
    assert.equal(wix.s.lists, 3, 'the index is fresh: no second rebuild');
    const saved = await WixConnection.findOne({ project_id: PROJECT }).lean();
    assert.equal(saved.pages.length, 4);
    assert.deepEqual(saved.page_counts, { STATIC_PAGE: 2, BLOG_POST: 1, STORES_PRODUCT: 1 });
  });
});

describe('any Wix page through the change service', () => {
  test('product meta description: only the description is added (the title pattern stays inherited), live at once, verified, undo resets', async (t) => {
    if (skip()) return t.skip('no local MongoDB');
    await setup();
    const url = `${SITE}/product-page/baseball-cap`;
    // A live-only tag on a product is not a conflict: products keep no separate draft in Wix.
    wix.s.liveExtra[url] = '<meta name="twitter:card" content="summary">';
    const { change } = await wixService.proposePageSeo({ projectId: PROJECT, pageUrl: url, description: 'A bright cotton baseball cap with an adjustable strap, in five colours.' });
    assert.equal(change.tool, 'wix_page_seo');
    assert.equal(change.target.id, 'STORES_PRODUCT:prod-1');
    assert.deepEqual(change.after.changed, ['description']);
    assert.deepEqual(change.after.tags.map(tagKey), ['meta:name:description'], 'no title override is created');
    const done = await approveAndRun(change);
    assert.equal(done.status, 'verified');
    assert.deepEqual(wix.s.setCalls[0], { itemType: 'STORES_PRODUCT', itemId: 'prod-1', tags: [desc('A bright cotton baseball cap with an adjustable strap, in five colours.')], publish: true });

    const undone = await svc.undo({ projectId: PROJECT, changeId: change._id, userId: USER });
    assert.equal(undone.status, 'rolled_back');
    assert.deepEqual(wix.s.resetCalls, [{ itemType: 'STORES_PRODUCT', itemId: 'prod-1' }]);
    assert.equal(undone.rollback.ok, true);
    assert.equal(undone.rollback.live.state, 'live');
  });

  test('blog post title: Set goes to the BLOG_POST item and keeps the description untouched', async (t) => {
    if (skip()) return t.skip('no local MongoDB');
    await setup();
    const { change } = await wixService.proposePageSeo({ projectId: PROJECT, pageUrl: `${SITE}/post/spring-colours`, title: 'Spring Colours for Your Home | Vibrant Blog' });
    const done = await approveAndRun(change);
    assert.equal(done.status, 'verified');
    assert.equal(wix.s.setCalls[0].itemType, 'BLOG_POST');
    assert.deepEqual(wix.s.setCalls[0].tags.map(tagKey), ['title']);
  });

  test('a static page that is not the homepage still gets the draft/live check: a live-only tag stops the write', async (t) => {
    if (skip()) return t.skip('no local MongoDB');
    await setup();
    wix.s.liveExtra[`${SITE}/about`] = '<meta name="twitter:card" content="summary">';
    await assert.rejects(
      wixService.proposePageSeo({ projectId: PROJECT, pageUrl: `${SITE}/about`, description: 'Meet the small team behind Vibrant Online Store and our bright homeware.' }),
      (e) => e.code === 'DRAFT_LIVE_CONFLICT',
    );
    assert.equal(wix.s.setCalls.length, 0);
  });

  test('the homepage keeps its own tool; the same value twice is NO_CHANGE', async (t) => {
    if (skip()) return t.skip('no local MongoDB');
    await setup();
    const { change } = await wixService.proposePageSeo({ projectId: PROJECT, pageUrl: SITE, description: 'Shop bright, sustainable homeware from Vibrant Online Store, shipped fast.' });
    assert.equal(change.tool, 'wix_homepage_seo');
    await assert.rejects(wixService.proposePageSeo({ projectId: PROJECT, pageUrl: `${SITE}/about`, title: 'About | Vibrant Online Store' }), (e) => e.code === 'NO_CHANGE');
  });
});
