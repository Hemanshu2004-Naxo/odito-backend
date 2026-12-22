import '../../../testing/testDbGuard.js'; // refuses odito_dev / remote MongoDB in tests (must stay first)
import { describe, test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import dotenv from 'dotenv';
import mongoose from 'mongoose';

import WeeklyPlan from '../model/WeeklyPlan.js';
import WeeklyTask from '../model/WeeklyTask.js';
import WeeklyTaskEvent from '../model/WeeklyTaskEvent.js';
import WeeklySiteLock from '../model/WeeklySiteLock.js';
import WeeklyTaskSettings from '../model/WeeklyTaskSettings.js';
import AgentChange from '../../agent/model/AgentChange.js';
import WixConnection from '../../external_integration/model/WixConnection.js';
import { createChangeService } from '../../agent/service/changeService.js';
import { createWixPageSeoWriter, createWixHomepageSeoWriter } from '../../agent/tools/writers/wixHomepageSeoWriter.js';
import { createWixService } from '../../external_integration/wix/wixService.js';
import { tagKey, tagValue, unwrapResolved } from '../../external_integration/wix/wixSeoTags.js';
import { createWeeklyTaskService } from '../service/taskService.js';
import { createGenerator } from '../service/generator.js';
import { weeklyConfig } from '../config.js';

// "This week" on a Wix site, end to end on a THROWAWAY local MongoDB (random name, dropped at the end): the real
// generator, task service, change service, wixService and Wix writers, against an in-memory Wix (no network).
dotenv.config();
process.env.WIX_CREDENTIAL_ENCRYPTION_KEY = process.env.WIX_CREDENTIAL_ENCRYPTION_KEY || crypto.randomBytes(32).toString('hex');
const DB_NAME = `odito_weekly_wix_test_${crypto.randomBytes(4).toString('hex')}`;
let up = false;
before(async () => {
  try {
    const uri = process.env.MONGO_URI || 'mongodb://127.0.0.1:27017';
    if (!/localhost|127\.0\.0\.1/.test(uri)) throw new Error('not local');
    await mongoose.connect(uri, { dbName: DB_NAME, serverSelectionTimeoutMS: 1500 });
    await Promise.all([WeeklyPlan.init(), WeeklyTask.init(), WeeklyTaskEvent.init(), WeeklySiteLock.init(), WeeklyTaskSettings.init(), AgentChange.init(), WixConnection.init()]);
    up = true;
  } catch { /* skipped */ }
});
after(async () => {
  if (up) {
    await Promise.all(Object.values(mongoose.models).map((m) => m.init().catch(() => {})));
    await mongoose.connection.dropDatabase().catch(() => {});
  }
  await mongoose.disconnect().catch(() => {});
});
const skip = (t) => !up && t.skip('local MongoDB not reachable');

const P = new mongoose.Types.ObjectId();
const OWNER = new mongoose.Types.ObjectId();
const SITE = 'https://samir.wixsite.com/vibrant-online-store';
const PRODUCT = `${SITE}/product-page/baseball-cap`;
const POST = `${SITE}/post/spring-colours`;
const KEY = 'IST.test-wix-api-key-ABCDEFGHIJ0123456789';
const clone = (v) => JSON.parse(JSON.stringify(v));
const title = (t) => ({ type: 'title', children: t });
const desc = (d) => ({ type: 'meta', props: { name: 'description', content: d } });
const canonical = (href) => ({ type: 'link', props: { rel: 'canonical', href } });

// ── in-memory Wix: static pages keep a draft + published revision; blog posts and products do not (a save is live) ──
function makeWix() {
  const items = {
    'STATIC_PAGE:c1dmp': { url: SITE, pattern: [title('Home | Vibrant Online Store'), desc('Shop bright homeware.')], draft: [], published: [] },
    'BLOG_POST:post-9': { url: POST, pattern: [title('Spring colours | Vibrant Blog'), desc('Old.')], draft: [], published: null },
    'STORES_PRODUCT:prod-1': { url: PRODUCT, pattern: [title('Baseball Cap | Vibrant Online Store'), desc('A cap.')], draft: [], published: null },
  };
  const s = { items, setCalls: [], resetCalls: [] };
  const live = (it) => (it.published === null ? it.draft : it.published);
  const resolve = (it, own) => {
    const map = new Map([...it.pattern, canonical(it.url)].map((t) => [tagKey(t), t]));
    for (const t of own) map.set(tagKey(t), t);
    return [...map.values()].map((tag) => ({ tag }));
  };
  const api = {
    async listItemSeoTags(_c, itemType) {
      return Object.entries(items).filter(([k]) => k.startsWith(`${itemType}:`)).map(([k, it]) => ({ itemId: k.split(':')[1], tags: clone(it.draft), resolvedTags: resolve(it, it.draft) }));
    },
    async getItemSeoTags(_c, itemId, itemType = 'STATIC_PAGE') {
      const it = items[`${itemType}:${itemId}`];
      return { itemId, tags: clone(it.draft), hasOverride: it.draft.length > 0, resolvedTags: resolve(it, clone(it.draft)) };
    },
    async setItemSeoTags(_c, itemId, tags, { publish, itemType = 'STATIC_PAGE' }) {
      s.setCalls.push({ itemType, itemId, tags: clone(tags), publish });
      const it = items[`${itemType}:${itemId}`];
      it.draft = clone(tags);
      if (publish && it.published !== null) it.published = clone(tags);
      return {};
    },
    async resetItemSeoTagsToDefault(_c, itemId, itemType = 'STATIC_PAGE') {
      s.resetCalls.push({ itemType, itemId });
      const it = items[`${itemType}:${itemId}`];
      it.draft = [];
      if (it.published !== null) it.published = [];
      return {};
    },
  };
  const fetchHtml = async (url) => {
    const it = Object.values(items).find((x) => x.url === String(url).replace(/\/+$/, ''));
    const tags = resolve(it, live(it)).map(unwrapResolved);
    return { html: `<html><head>${tags.map((t) => (t.type === 'title' ? `<title>${t.children}</title>` : t.type === 'link' ? `<link rel="canonical" href="${t.props.href}">` : `<meta name="${t.props.name}" content="${tagValue(t)}">`)).join('')}</head></html>` };
  };
  return { s, api, fetchHtml };
}

let wix;
function services() {
  wix = makeWix();
  const config = { ...weeklyConfig({ WEEKLY_TASKS_LLM_ENABLED: 'false' }), writeSpacingMs: 0 };
  let changeService;
  const wixService = createWixService({ api: wix.api, fetchHtml: wix.fetchHtml, changeService: async () => changeService });
  const deps = { api: wix.api, fetchHtml: wix.fetchHtml, verifyAttempts: 1, verifyDelayMs: 0, sleepFn: async () => {} };
  changeService = createChangeService({
    writers: { wix_page_seo: createWixPageSeoWriter(deps), wix_homepage_seo: createWixHomepageSeoWriter(deps) },
    siteContext: async (projectId) => wixService.getSiteContext(projectId),
    holder: 'test', log: { info() {} },
  });
  // WordPress must never be asked for on this site.
  const siteContext = async () => { throw new Error('WordPress site context must not be used on a Wix site'); };
  const taskService = createWeeklyTaskService({ changeService, ChangeModel: AgentChange, siteContext, wix: wixService, config, sleep: async () => {} });
  const generator = createGenerator({ config, taskService });
  return { changeService, taskService, generator };
}

async function seed({ wixStatus = 'connected' } = {}) {
  const db = mongoose.connection.db;
  await Promise.all((await db.listCollections().toArray()).map((c) => db.collection(c.name).deleteMany({})));
  const recent = new Date(Date.now() - 3600e3);
  await db.collection('users').insertOne({ _id: OWNER, timezone: 'Asia/Kolkata', subscription: { plan: 'premium', status: 'active' } });
  await db.collection('seoprojects').insertOne({ _id: P, user_id: OWNER, main_url: SITE, project_name: 'Vibrant', status: 'active' });
  await db.collection('audit_runs').insertOne({ projectId: P, completedAt: recent });
  await db.collection('seo_page_issues').insertMany([
    { projectId: P, issue_code: 'meta_description_too_short', status: 'open', severity: 'high', page_url: PRODUCT, before_snapshot: { metaDescription: 'A cap.' } },
    { projectId: P, issue_code: 'meta_description_too_short', status: 'open', severity: 'high', page_url: POST, before_snapshot: { metaDescription: 'Old.' } },
  ]);
  const py = (d) => d.toISOString().replace('Z', '000');
  await db.collection('seo_page_data').insertMany([
    { projectId: P, url: PRODUCT, title: 'Baseball Cap | Vibrant Online Store', meta_tags: { description: ['A cap.'], generator: ['Wix.com Website Builder'] }, scraped_at: py(recent), desktop_status: 200, images: [] },
    { projectId: P, url: POST, title: 'Spring colours | Vibrant Blog', meta_tags: { description: ['Old.'] }, scraped_at: py(recent), desktop_status: 200, images: [] },
  ]);
  await WixConnection.create({
    project_id: P, user_id: OWNER, site_id: '1a2b3c4d-1234-5678-9abc-1234567890ab', api_key: KEY, api_key_last4: KEY.slice(-4), status: wixStatus,
    site_url: SITE, homepage: wixStatus === 'connected' ? { item_id: 'c1dmp', url: SITE, evidence: ['test'], matched_at: new Date() } : undefined,
  });
}

const META_1 = 'A bright cotton baseball cap with an adjustable strap, made to keep the sun off on every walk.';
const META_2 = 'Fresh spring colour ideas for every room, from soft pastels to bold brights, with simple tips to try.';

describe('This week on a Wix site', () => {
  beforeEach(async () => { if (up) await seed(); });

  test('meta descriptions: one-click on Wix, written through Wix (description only), verified by the next crawl, undone', async (t) => {
    if (skip(t)) return;
    const { generator, taskService } = services();
    const { plan } = await generator.generatePlan({ projectId: P, userId: OWNER });
    const task = await WeeklyTask.findOne({ planId: plan._id, catalogId: 'AUTO-META' });
    assert.ok(task, 'a meta description task is planned');
    assert.equal(task.manualFallback, false, 'Wix is connected: not DIY');
    assert.equal(task.fix.platform, 'wix');
    assert.match(task.explanation.steps.join(' '), /Wix connection/);
    assert.doesNotMatch(task.explanation.steps.join(' '), /WordPress|Odito plugin/);
    assert.ok(!(plan.notes || []).some((n) => /CONNECT_/.test(n.code)));

    const pv = await taskService.preview({ projectId: P, taskId: task._id, values: { [PRODUCT]: META_1, [POST]: META_2 }, userId: OWNER });
    assert.deepEqual(pv.results.map((r) => [r.ok, r.field]), [[true, 'meta_description'], [true, 'meta_description']]);
    assert.equal(pv.results.find((r) => r.url === PRODUCT).before, 'A cap.');
    const changes = await AgentChange.find({ projectId: P }).lean();
    assert.deepEqual(changes.map((c) => c.tool).sort(), ['wix_page_seo', 'wix_page_seo']);
    assert.deepEqual(changes.map((c) => c.target.id).sort(), ['BLOG_POST:post-9', 'STORES_PRODUCT:prod-1']);

    await taskService.approve({ projectId: P, taskId: task._id, changes: pv.results.map((r) => ({ changeId: r.changeId, fingerprint: r.fingerprint })), userId: OWNER });
    const applied = await taskService.apply({ projectId: P, taskId: task._id, userId: OWNER });
    assert.deepEqual(applied.results.map((r) => [r.ok, r.status]), [[true, 'verified'], [true, 'verified']]);
    assert.equal(applied.task.status, 'applied');
    // Only the description tag was written; the product title stays the Wix pattern.
    const prod = wix.s.items['STORES_PRODUCT:prod-1'].draft;
    assert.deepEqual(prod.map((x) => tagKey(x)), [tagKey(desc('x'))]);
    assert.equal(tagValue(prod[0]), META_1);
    assert.equal(String(applied.task.fix.connectionId), String((await WixConnection.findOne({ project_id: P }))._id));

    // The next crawl sees both new descriptions: the task is verified.
    const later = new Date(Date.now() + 60e3).toISOString().replace('Z', '000');
    await mongoose.connection.db.collection('seo_page_data').updateOne({ projectId: P, url: PRODUCT }, { $set: { 'meta_tags.description': [META_1], scraped_at: later } });
    await mongoose.connection.db.collection('seo_page_data').updateOne({ projectId: P, url: POST }, { $set: { 'meta_tags.description': [META_2], scraped_at: later } });
    const got = await taskService.getTask({ projectId: P, taskId: task._id });
    assert.equal(got.task.verification.status, 'verified');
    assert.equal(got.task.status, 'verified');

    const undone = await taskService.undo({ projectId: P, taskId: task._id, userId: OWNER });
    assert.ok(undone.results.every((r) => r.ok));
    assert.deepEqual(wix.s.resetCalls.map((c) => c.itemType).sort(), ['BLOG_POST', 'STORES_PRODUCT']);
  });

  test('a page that sets both fields is ONE Wix change; approving it once per field approves it once', async (t) => {
    if (skip(t)) return;
    const { taskService, generator } = services();
    const { plan } = await generator.generatePlan({ projectId: P, userId: OWNER });
    const ctr = await WeeklyTask.create({
      planId: plan._id, projectId: P, weekKey: plan.weekKey, catalogId: 'AUTO-CTR', type: 'auto', dedupeKey: 'AUTO-CTR:x', targets: [{ kind: 'page', url: PRODUCT }],
      evidence: { rule: 'AUTO-CTR', values: { pageUrl: PRODUCT, impressions: 900, clicks: 9, ctr: 0.01, position: 3, expectedCtr: 0.1 } },
      manualFallback: false, fix: { channel: 'agent_change', changes: [], platform: 'wix' },
    });
    const pv = await taskService.preview({ projectId: P, taskId: ctr._id, values: { [`title:${PRODUCT}`]: 'Baseball Cap in Five Colours | Vibrant Store', [`meta_description:${PRODUCT}`]: META_1 }, userId: OWNER });
    assert.equal(pv.results.length, 2);
    assert.equal(pv.results[0].changeId, pv.results[1].changeId);
    const res = await taskService.approve({ projectId: P, taskId: ctr._id, changes: pv.results.map((r) => ({ changeId: r.changeId, fingerprint: r.fingerprint })), userId: OWNER });
    assert.deepEqual(res.results.map((r) => r.ok), [true]);
    const change = await AgentChange.findById(pv.results[0].changeId).lean();
    assert.deepEqual(change.after.changed.sort(), ['description', 'title']);
  });

  test('Wix not connected yet: DIY with Wix editor steps and "Connect Wix"; becomes one-click once Wix is connected', async (t) => {
    if (skip(t)) return;
    await seed({ wixStatus: 'not_tested' });
    const { generator, taskService } = services();
    const { plan } = await generator.generatePlan({ projectId: P, userId: OWNER });
    let task = await WeeklyTask.findOne({ planId: plan._id, catalogId: 'AUTO-META' });
    assert.equal(task.manualFallback, true);
    assert.equal(task.fix.platform, 'wix', 'the site address says Wix');
    assert.match(task.explanation.steps.join(' '), /Wix editor/);
    assert.doesNotMatch(task.explanation.steps.join(' '), /WordPress/);
    assert.ok((plan.notes || []).some((n) => n.code === 'CONNECT_WIX'));
    assert.ok(!(plan.notes || []).some((n) => n.code === 'CONNECT_WORDPRESS'));
    await assert.rejects(taskService.preview({ projectId: P, taskId: task._id, values: {}, userId: OWNER }), { code: 'WIX_NOT_CONNECTED' });
    await assert.rejects(taskService.markDone({ projectId: P, taskId: task._id, userId: OWNER }), { code: 'CONNECT_WIX' });

    await WixConnection.updateOne({ project_id: P }, { $set: { status: 'connected', homepage: { item_id: 'c1dmp', url: SITE, evidence: ['test'], matched_at: new Date() } } });
    task = (await taskService.getTask({ projectId: P, taskId: task._id })).task;
    assert.equal(task.manualFallback, false, 'switched to one-click on the next read');
    assert.equal(task.fix.channel, 'agent_change');
    assert.match(task.explanation.steps.join(' '), /Wix connection/);
    const pv = await taskService.preview({ projectId: P, taskId: task._id, values: { [PRODUCT]: META_1, [POST]: META_2 }, userId: OWNER });
    assert.ok(pv.results.every((r) => r.ok));
  });

  test('alt text on Wix stays DIY (Wix writes titles and meta descriptions only)', async (t) => {
    if (skip(t)) return;
    const { taskService, generator } = services();
    const { plan } = await generator.generatePlan({ projectId: P, userId: OWNER });
    const alt = await WeeklyTask.create({
      planId: plan._id, projectId: P, weekKey: plan.weekKey, catalogId: 'AUTO-ALT', type: 'auto', dedupeKey: 'AUTO-ALT:x',
      targets: [{ kind: 'image', url: `${SITE}/media/cap.jpg`, pageUrl: PRODUCT }], evidence: { rule: 'AUTO-ALT', values: { images: [] } },
      manualFallback: true, fix: { channel: 'none', changes: [], platform: 'wix' },
    });
    const got = await taskService.getTask({ projectId: P, taskId: alt._id });
    assert.equal(got.task.manualFallback, true, 'never switched to one-click on Wix');
    await assert.rejects(taskService.preview({ projectId: P, taskId: alt._id, values: {}, userId: OWNER }), { code: 'NOT_ON_WIX' });
    await assert.rejects(taskService.markDone({ projectId: P, taskId: alt._id, userId: OWNER }), { code: 'CHECKED_BY_CRAWL' });
  });
});
