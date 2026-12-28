import '../../../testing/testDbGuard.js'; // refuses odito_dev / remote MongoDB in tests (must stay first)
import { describe, test, before, after, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import SerpStandardTask, { SerpStandardControl } from '../model/SerpStandardTask.js';
import { createStandardService } from './serpStandardService.js';
import { readStandardConfig } from './config.js';
import { buildTaskPostItem, directPollDelayMs, nextStepDepth } from './serpStandardCore.js';
import { scanDeviceStandardFirst } from './standardFirstScan.js';
import { deliverStandardTask, deviceScanFromTask } from './serpStandardDelivery.js';
import { buildDeviceResult } from '../services/deviceSerpScan.js';
import { classifyDataForSeoError } from '../services/dataForSeoRetry.js';
import { serpResponse, organicItems } from '../services/fixtures/organicSerpFixtures.js';
import { saveCanonicalRanking, mergeSingleKeywordRescan } from '../../../services/ranking/rankingHistoryService.js';
import SeoRankingCurrent from '../../app_user/model/SeoRankingCurrent.js';
import KeywordRankingHistory from '../../app_user/model/KeywordRankingHistory.js';
import { SerpTaskError } from './serpStandardService.js';


/**
 * Standard-first organic scans (DataForSEO support advice, 2026-11-30): a Standard task for every saved-keyword scan, ONE Live attempt
 * for a user's scan, 60 s retries then a depth step-down, restart-safe delivery to the keyword row, socket push, independent devices.
 * DataForSEO is simulated (no network). MongoDB: a THROWAWAY database on MONGO_URI's server (default localhost), dropped afterwards.
 * Run from odito_backend/:  node --test src/modules/ranking/standard/standardFirst.test.js
 */

const DB = `odito_test_standard_first_${process.pid}_${Date.now()}`;
const SITE = 'krishnaeyecentre.com';
const KW = 'asg krishna eye center near me';
let mongoAvailable = false;

/** Simulated DataForSEO Standard API. `script[keyword|device]` lists what successive task_get calls of a submitted task return. */
function simulatedDfs() {
  const tasks = new Map();
  const calls = { post: 0, get: 0, items: [] };
  let n = 0;
  const outcomes = []; // queue of per-submission outcomes: 'ready' (with result) | 'queue' | 40101
  const client = {
    async postTasks(items) {
      calls.post += 1; calls.items.push(...items);
      return { tasks: items.map((it) => { n += 1; const id = `dfs-${n}`; tasks.set(id, { item: it, gets: 0, plan: outcomes.shift() ?? { ready: organicItems(10, { 2: SITE }) } }); return { id, status_code: 20100, cost: 0.0012 * Math.ceil(it.depth / 10) }; }), cost: null };
    },
    async tasksReady() { return []; },
    async taskGet(id) {
      calls.get += 1;
      const t = tasks.get(id);
      t.gets += 1;
      if (t.plan.pendingGets && t.gets <= t.plan.pendingGets) return { id, status_code: 40602, status_message: 'Task In Queue.' };
      if (t.plan.code) return { id, status_code: t.plan.code, status_message: 'Internal SE Server Error.', result: null };
      return { ...serpResponse({ items: t.plan.ready, depth: t.item.depth }).data.tasks[0], id };
    },
  };
  return { client, calls, outcomes, tasks };
}

let dfs; let emitted; let service;
const cfg = (over = {}) => ({ ...readStandardConfig({}), claimLeaseMs: 60_000, pollBaseMs: 3_000, reuseMs: 0, ...over });
const makeService = (over = {}) => createStandardService({
  client: dfs.client, config: () => cfg(over.cfg ?? {}), random: () => 0.5,
  deliver: (task) => deliverStandardTask(task, { emit: (p) => emitted.push(p) }),
  ...over,
});
const subscriberFor = (projectId, userId) => ({ projectId, userId, keyword: KW, cleanDomain: SITE, scanSource: 'manual_rescan' });
/** Makes every due poll due NOW (the tests drive the worker step by step instead of waiting 15-20 s for each poll). */
const pollNow = () => SerpStandardTask.updateMany({ status: { $in: ['submitted', 'processing'] } }, { $set: { nextPollAt: new Date(0) } });

async function seedRow(rank = 5) {
  const projectId = new mongoose.Types.ObjectId(), userId = new mongoose.Types.ObjectId();
  const at = new Date(Date.now() - 3_600_000);
  const dev = (r) => buildDeviceResult({ device: 'x', serpData: serpResponse({ items: organicItems(10, { [r]: SITE }) }).data, serpError: null, attempts: 1,
    serpMeta: { outcome: 'complete', provider_code: 20000, requested_depth: 10, returned_results: 10 }, scanned_at: at }, SITE);
  const d = dev(rank), m = dev(rank);
  await saveCanonicalRanking({ projectId, userId, domain: SITE, location: 'Mumbai', locationCode: 1007785, country: 'IN', language: 'en', seoScope: 'local', scanSource: 'onboarding',
    keywords: [{ keyword: KW, ranking_urls: d.ranking_urls, scan_error: null, attempts: 1, scanned_at: at, serp: d.serp, mobile: m }] });
  return { projectId, userId, seededAt: at };
}
const row = async (projectId) => (await SeoRankingCurrent.findOne({ project_id: projectId }).lean()).keywords[0];

before(async () => {
  const uri = process.env.MONGO_URI || 'mongodb://localhost:27017';
  if (/oditoai\.com/i.test(uri)) return;
  try { await mongoose.connect(uri, { dbName: DB, serverSelectionTimeoutMS: 1500 }); mongoAvailable = true; } catch { mongoAvailable = false; }
});
after(async () => { if (mongoAvailable) { await mongoose.connection.dropDatabase(); await mongoose.connection.close(); } });
beforeEach(async () => {
  dfs = simulatedDfs(); emitted = [];
  if (!mongoAvailable) return;
  assert.equal(mongoose.connection.db.databaseName, DB);
  await SerpStandardTask.deleteMany({}); await SerpStandardControl.deleteMany({});
  service = makeService();
});
afterEach(() => { mock.restoreAll(); mock.timers.reset(); });

describe('pure rules', () => {
  test('a Rescan task is posted with priority 2 and its effective depth; normal priority omits the field; polls every 15-20 s', () => {
    const base = { _id: new mongoose.Types.ObjectId(), keyword: 'k', locationCode: 1, languageCode: 'en', device: 'desktop', depth: 100 };
    assert.equal(buildTaskPostItem({ ...base, priority: 2 }).priority, 2);
    assert.equal('priority' in buildTaskPostItem({ ...base, priority: 1 }), false);
    assert.equal(buildTaskPostItem({ ...base, stepDepth: 30 }).depth, 30);
    assert.equal(directPollDelayMs(0, { directPollMinMs: 15_000, directPollJitterMs: 5_000 }, 0, () => 0), 15_000);
    assert.equal(directPollDelayMs(9, { directPollMinMs: 15_000, directPollJitterMs: 5_000 }, 0, () => 1), 20_000, 'no exponential growth');
    assert.deepEqual([nextStepDepth(100), nextStepDepth(30), nextStepDepth(10)], [30, 10, null]);
    assert.equal(readStandardConfig({}).retryBaseMs, 60_000);
    assert.equal(readStandardConfig({}).highPriorityTimeoutMs, 600_000);
  });

  test('a still-running Standard task is classified "pending", not provider_permanent', () => {
    const v = classifyDataForSeoError(new SerpTaskError('The ranking task is still running at DataForSEO.', { code: 'SERP_TASK_PENDING' }));
    assert.equal(v.kind, 'pending');
    assert.equal(v.retryable, false);
  });
});

describe('Standard flow (posted -> pending -> ready) with delivery to the keyword row', () => {
  test('posted -> 40602 pending -> ready: the row goes pending, then gets the Standard answer and a socket event, without a reload', async (t) => {
    if (!mongoAvailable) return t.skip('MongoDB not available');
    const { projectId, userId } = await seedRow(5);
    dfs.outcomes.push({ pendingGets: 2, ready: organicItems(10, { 3: SITE }) });
    const live = mock.fn(async () => { throw Object.assign(new Error('DataForSEO task error: Internal SE Server Error. (code 40101)'), { isApiError: true, isTaskError: true, taskStatusCode: 40101 }); });
    const scan = await scanDeviceStandardFirst({ keyword: KW, locationCode: 1007785, languageCode: 'en', device: 'desktop', trigger: 'manual_rescan', subscriber: subscriberFor(projectId, userId), service, liveFetch: live });
    assert.equal(live.mock.callCount(), 1, 'exactly ONE live attempt');
    assert.equal(live.mock.calls[0].arguments[0].maxSteps, 1, 'the live attempt never steps down');
    assert.ok(scan.pending?.taskId, 'live 40101 -> pending, not a scan error');
    assert.equal(scan.serpError, null);

    // the rescan saves the pending state: rank fields untouched, status pending, no history row
    const r = buildDeviceResult(scan, SITE);
    await mergeSingleKeywordRescan({ projectId, userId, domain: SITE, scanSource: 'manual_rescan',
      keywordResult: { keyword: KW, ranking_urls: r.ranking_urls, scan_error: r.scan_error, attempts: r.attempts, scanned_at: r.scanned_at, pending: r.pending } });
    let kw = await row(projectId);
    assert.equal(kw.current_rank, 5);
    assert.equal(kw.desktop_scan.status, 'pending');
    assert.equal(kw.desktop_scan.pending_task_id, scan.pending.taskId);
    assert.equal(kw.last_scan_status, 'ok', 'pending is not an error');

    // the task was submitted together with the live attempt, at high priority
    await new Promise((res) => setImmediate(res));
    const task = await SerpStandardTask.findById(scan.pending.taskId).lean();
    assert.equal(task.status, 'submitted');
    assert.equal(dfs.calls.items[0].priority, 2);
    assert.equal(dfs.calls.items[0].depth, 100, '"near me" keywords are requested at depth 100 too');

    for (let i = 0; i < 2; i += 1) { await pollNow(); await service.retrieveDue(); }
    assert.equal((await SerpStandardTask.findById(task._id).lean()).status, 'processing', '40602 twice: still pending');
    await pollNow(); await service.retrieveDue();
    const done = await SerpStandardTask.findById(task._id).lean();
    assert.equal(done.status, 'completed');
    assert.equal(done.deliveryPending, true);
    await service.deliverDue();

    kw = await row(projectId);
    assert.equal(kw.current_rank, 3);
    assert.equal(kw.desktop_scan.status, 'success');
    assert.equal(kw.desktop_scan.scan_params.method, 'standard');
    assert.equal(kw.desktop_scan.pending_task_id, undefined, 'the pending mark is gone');
    assert.deepEqual(emitted.map((e) => [e.device, e.status, e.rank]), [['desktop', 'ranked', 3]]);
    assert.equal((await SerpStandardTask.findById(task._id).lean()).deliveryPending, false);
  });

  test('live success: the live answer is used, the Standard task keeps running but is NOT delivered to the row', async (t) => {
    if (!mongoAvailable) return t.skip('MongoDB not available');
    const { projectId, userId } = await seedRow(5);
    const liveData = serpResponse({ items: organicItems(10, { 1: SITE }) }).data;
    const scan = await scanDeviceStandardFirst({ keyword: KW, locationCode: 1007785, languageCode: 'en', device: 'mobile', trigger: 'manual_rescan', subscriber: subscriberFor(projectId, userId), service, liveFetch: async () => liveData });
    assert.equal(scan.via, 'live');
    assert.equal(buildDeviceResult(scan, SITE).best_rank, 1);
    const task = await SerpStandardTask.findOne({}).lean();
    assert.equal(task.subscribers.length, 0, 'unsubscribed: nothing is cancelled, but the row will not be overwritten');
    await new Promise((res) => setImmediate(res));
    await pollNow(); await service.retrieveDue(); await service.deliverDue();
    assert.equal((await SerpStandardTask.findById(task._id).lean()).status, 'completed');
    assert.equal(emitted.length, 0);
    assert.equal((await row(projectId)).mobile.current_rank, 5, 'untouched by the Standard answer (the rescan itself would have saved the live #1)');
  });

  /** A live answer with the given provider outcome, carrying the non-enumerable dfsSerpMeta getSerpOrganic attaches. */
  const liveAnswer = (outcome, items) => {
    const data = serpResponse({ code: outcome === 'partial' ? 40106 : 20000, items }).data;
    Object.defineProperty(data, 'dfsSerpMeta', { value: { outcome, provider_code: outcome === 'partial' ? 40106 : 20000, requested_depth: 100, returned_results: items.length }, enumerable: false });
    return data;
  };

  test('live PARTIAL (40106): the partial answer is returned now, and the row stays subscribed to the Standard task', async (t) => {
    if (!mongoAvailable) return t.skip('MongoDB not available');
    const { projectId, userId } = await seedRow(5);
    const unsubscribe = mock.method(service, 'unsubscribe');
    const scan = await scanDeviceStandardFirst({ keyword: KW, locationCode: 1007785, languageCode: 'en', device: 'mobile', trigger: 'manual_rescan', subscriber: subscriberFor(projectId, userId), service, liveFetch: async () => liveAnswer('partial', organicItems(9)) });
    assert.equal(unsubscribe.mock.callCount(), 0, 'a partial live answer must not unsubscribe the row');
    assert.equal(scan.via, 'live');
    assert.equal(scan.serpMeta.outcome, 'partial');
    assert.equal(scan.serpMeta.provider_code, 40106);
    assert.equal((await SerpStandardTask.findOne({}).lean()).subscribers.length, 1, 'still subscribed');
  });

  test('live COMPLETE: unsubscribe is called (unchanged behaviour)', async (t) => {
    if (!mongoAvailable) return t.skip('MongoDB not available');
    const { projectId, userId } = await seedRow(5);
    const unsubscribe = mock.method(service, 'unsubscribe');
    const scan = await scanDeviceStandardFirst({ keyword: KW, locationCode: 1007785, languageCode: 'en', device: 'mobile', trigger: 'manual_rescan', subscriber: subscriberFor(projectId, userId), service, liveFetch: async () => liveAnswer('complete', organicItems(10, { 1: SITE })) });
    assert.equal(unsubscribe.mock.callCount(), 1);
    assert.equal(scan.via, 'live');
  });

  test('live partial, then the still-subscribed Standard task completes with 98 organic results without the site: the row gets "not in top 98"', async (t) => {
    if (!mongoAvailable) return t.skip('MongoDB not available');
    // A generic keyword (depth 100), not KW ("near me" requests page 1 only).
    const keyword = 'best eye care center in sion';
    const projectId = new mongoose.Types.ObjectId(), userId = new mongoose.Types.ObjectId();
    await saveCanonicalRanking({ projectId, userId, domain: SITE, location: 'Mumbai', locationCode: 1007785, country: 'IN', language: 'en', seoScope: 'local', scanSource: 'onboarding',
      keywords: [{ keyword, ranking_urls: [], scan_error: null, attempts: 1, scanned_at: new Date(Date.now() - 3_600_000) }] });
    dfs.outcomes.push({ ready: organicItems(98) });
    const subscriber = { projectId, userId, keyword, cleanDomain: SITE, scanSource: 'manual_add' };
    const scan = await scanDeviceStandardFirst({ keyword, locationCode: 1007785, languageCode: 'en', device: 'mobile', trigger: 'manual_add', subscriber, service, liveFetch: async () => liveAnswer('partial', organicItems(9)) });
    // The add / rescan saves the partial live answer first ("Not in top 9 (partial)").
    const m = buildDeviceResult(scan, SITE);
    assert.equal(m.rank_state, 'not_ranked_partial');
    await mergeSingleKeywordRescan({ projectId, userId, domain: SITE, scanSource: 'manual_add', keywordResult: { keyword, scan_error: 'not part of this delivery', mobile: m }, onlyDevice: 'mobile' });
    assert.equal((await row(projectId)).mobile.tracked_depth, 9);
    const awaited = String((await SerpStandardTask.findOne({ keyword }).lean())._id);
    assert.equal((await row(projectId)).mobile.scan.awaiting_task_id, awaited, 'the partial answer records the task it still waits on');

    await new Promise((res) => setImmediate(res));
    await pollNow(); await service.retrieveDue(); await service.deliverDue();
    const kw = await row(projectId);
    assert.deepEqual(emitted.map((e) => [e.device, e.status, e.rank]), [['mobile', 'not_ranked', null]]);
    assert.equal(kw.mobile.current_rank, null);
    assert.equal(kw.mobile.tracked_depth, 98, 'the complete Standard answer replaced the partial one: "Not in top 98"');
    assert.equal(kw.mobile.scan.status, 'not_found');
    assert.equal(kw.mobile.scan.scan_params.method, 'standard');
    assert.equal(kw.mobile.scan.awaiting_task_id, null, 'cleared by that delivery');
  });

  test('desktop and mobile are independent: desktop is saved and pushed while mobile is still pending', async (t) => {
    if (!mongoAvailable) return t.skip('MongoDB not available');
    const { projectId, userId } = await seedRow(5);
    dfs.outcomes.push({ ready: organicItems(10, { 4: SITE }) }, { pendingGets: 99, ready: organicItems(10) });
    const fail = async () => { throw Object.assign(new Error('40101'), { isApiError: true, taskStatusCode: 40101 }); };
    const d = await scanDeviceStandardFirst({ keyword: KW, locationCode: 1007785, languageCode: 'en', device: 'desktop', trigger: 'manual_rescan', subscriber: subscriberFor(projectId, userId), service, liveFetch: fail });
    const m = await scanDeviceStandardFirst({ keyword: KW, locationCode: 1007785, languageCode: 'en', device: 'mobile', trigger: 'manual_rescan', subscriber: subscriberFor(projectId, userId), service, liveFetch: fail });
    const dr = buildDeviceResult(d, SITE), mr = buildDeviceResult(m, SITE);
    await mergeSingleKeywordRescan({ projectId, userId, domain: SITE, scanSource: 'manual_rescan',
      keywordResult: { keyword: KW, ranking_urls: [], scan_error: null, attempts: 0, scanned_at: dr.scanned_at, pending: dr.pending, mobile: mr } });
    await new Promise((res) => setImmediate(res));
    await service.submitDue();
    await pollNow(); await service.retrieveDue(); await service.deliverDue();
    const kw = await row(projectId);
    assert.equal(kw.current_rank, 4);
    assert.equal(kw.desktop_scan.status, 'success');
    assert.equal(kw.mobile.scan.status, 'pending', 'mobile still waiting');
    assert.equal(kw.mobile.current_rank, 5, 'mobile rank untouched');
    assert.deepEqual(emitted.map((e) => e.device), ['desktop']);
  });
});

describe('40101 on Standard: wait 60 s, resubmit at most 2 more times, then step the depth down', () => {
  test('retries are ~60 s apart (fake timers), 3 submissions at depth 100, then 30, then 10; the final failure keeps the rank and marks it stale', async (t) => {
    if (!mongoAvailable) return t.skip('MongoDB not available');
    const { projectId, userId, seededAt } = await seedRow(7);
    mock.timers.enable({ apis: ['Date'], now: Date.now() });
    for (let i = 0; i < 5; i += 1) dfs.outcomes.push({ code: 40101 });
    const { task } = await service.requestTask({ keyword: 'eye hospital mumbai', locationCode: 1007785, languageCode: 'en', device: 'desktop', depth: 100, priority: 1,
      subscriber: { ...subscriberFor(projectId, userId), keyword: KW } });
    const depths = [];
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      await service.promoteRetries();
      const sub = await service.submitDue();
      assert.equal(sub.submitted, 1, `submission ${attempt}`);
      depths.push(dfs.calls.items.at(-1).depth);
      await pollNow(); await service.retrieveDue();
      const after = await SerpStandardTask.findById(task._id).lean();
      if (attempt < 5) {
        assert.equal(after.status, 'retry_scheduled');
        const wait = new Date(after.nextAttemptAt).getTime() - Date.now();
        assert.ok(wait >= 54_000 && wait <= 66_000, `~60 s, got ${wait}`);
        mock.timers.tick(30_000);
        assert.equal(await service.promoteRetries(), 0, 'not before the 60 s are up');
        mock.timers.tick(31_000);
      } else {
        assert.equal(after.status, 'failed');
      }
    }
    assert.deepEqual(depths, [100, 100, 100, 30, 10]);
    await service.deliverDue();
    const kw = await row(projectId);
    assert.equal(kw.current_rank, 7, 'rank kept');
    assert.equal(kw.desktop_scan.status, 'scan_error');
    assert.equal(kw.desktop_scan.rank_stale, true);
    assert.equal(new Date(kw.desktop_scan.last_successful_scan_at).getTime(), seededAt.getTime());
    assert.equal(kw.desktop_scan.scan_params.method, 'standard');
    assert.equal(kw.desktop_scan.scan_params.depth, 10);
    assert.deepEqual(emitted.map((e) => e.status), ['scan_error']);
  });
});

describe('restart safety', () => {
  test('a pending task posted before a restart is resumed by a NEW service instance and delivered to the row', async (t) => {
    if (!mongoAvailable) return t.skip('MongoDB not available');
    const { projectId, userId } = await seedRow(9);
    dfs.outcomes.push({ ready: organicItems(10, { 6: SITE }) });
    const before = makeService();
    const { task } = await before.requestTask({ keyword: KW, locationCode: 1007785, languageCode: 'en', device: 'desktop', depth: 10, priority: 2, subscriber: subscriberFor(projectId, userId) });
    await before.submitDue();
    // "restart": nothing of the old instance survives except MongoDB
    const after = makeService();
    await pollNow();
    const out = await after.tick();
    assert.equal(out.retrieve.completed, 1);
    assert.equal(out.deliver.delivered, 1);
    assert.equal((await row(projectId)).current_rank, 6);
    assert.equal((await SerpStandardTask.findById(task._id).lean()).deliveryPending, false);
  });

  test('an identical active request joins the running task (reused=active) and adds itself as a second subscriber', async (t) => {
    if (!mongoAvailable) return t.skip('MongoDB not available');
    const a = await seedRow(2), b = await seedRow(3);
    const first = await service.requestTask({ keyword: KW, locationCode: 1007785, languageCode: 'en', device: 'desktop', depth: 10, priority: 1, subscriber: subscriberFor(a.projectId, a.userId) });
    const second = await service.requestTask({ keyword: KW, locationCode: 1007785, languageCode: 'en', device: 'desktop', depth: 10, priority: 2, subscriber: subscriberFor(b.projectId, b.userId) });
    assert.equal(second.reused, 'active');
    assert.equal(String(second.task._id), String(first.task._id));
    assert.equal(second.task.subscribers.length, 2);
    assert.equal(second.task.priority, 2, 'a not-yet-submitted task is raised to high priority by a user request');
  });
});

describe('delivery shape', () => {
  test('a completed task becomes a Live-shaped scan with method=standard and the depth it really asked for', () => {
    const task = { _id: 'x', device: 'mobile', status: 'completed', depth: 100, stepDepth: 30, attempts: 4, cost: 0.0042, completedAt: new Date(), result: serpResponse({ items: organicItems(30, { 12: SITE }) }).data.tasks[0] };
    const s = deviceScanFromTask(task);
    assert.equal(buildDeviceResult(s, SITE).best_rank, 12);
    assert.deepEqual(s.scanParams, { method: 'standard', depth: 30, configured_depth: 100, location_mode: 'code', step: 4, attempts: 4, cost: 0.0042 });
    assert.equal(s.serpMeta.requested_depth, 30);
  });
});

describe('write ordering by request time (requested_at) and history points', () => {
  const T = (secondsAgo) => new Date(Date.now() - secondsAgo * 1000);
  const scanOf = (kw, device) => (device === 'desktop' ? kw.desktop_scan : kw.mobile.scan);
  const rankOf = (kw, device) => (device === 'desktop' ? kw.current_rank : kw.mobile.current_rank);
  const historyOf = (projectId, device) => KeywordRankingHistory.find({ project_id: projectId, ...(device === 'mobile' ? { device: 'mobile' } : { device: { $ne: 'mobile' } }) }).sort({ scanned_at: 1 }).lean();

  /** A Live answer saved the way Rescan saves it (one device), with its request time. */
  async function liveWrite({ projectId, userId, device, rank, requestedAt, scannedAt = new Date(), partial = false, awaiting = null }) {
    const r = buildDeviceResult({ device, serpData: serpResponse({ items: organicItems(10, rank ? { [rank]: SITE } : {}) }).data, serpError: null, attempts: 1,
      serpMeta: { outcome: partial ? 'partial' : 'complete', provider_code: partial ? 40106 : 20000, requested_depth: 10, returned_results: 10 },
      scanned_at: scannedAt, requested_at: requestedAt, ...(awaiting ? { awaiting_task_id: awaiting } : {}) }, SITE);
    const keywordResult = device === 'desktop'
      ? { keyword: KW, ranking_urls: r.ranking_urls, scan_error: r.scan_error, rank_state: r.rank_state, attempts: 1, scanned_at: r.scanned_at, serp: r.serp ?? null, requested_at: r.requested_at, awaiting_task_id: r.awaiting_task_id ?? null }
      : { keyword: KW, scan_error: 'not part of this delivery', mobile: r };
    await mergeSingleKeywordRescan({ projectId, userId, domain: SITE, scanSource: 'manual_rescan', keywordResult, onlyDevice: device });
  }
  /** A completed Standard task as the worker hands it to delivery; its one subscriber requested it at `requestedAt`. */
  const completedTask = ({ projectId, userId, device, rank, requestedAt, createdAt = requestedAt, completedAt = new Date(), id = new mongoose.Types.ObjectId(), count = 10 }) => ({
    _id: id, device, status: 'completed', depth: count > 10 ? 100 : 10, stepDepth: count > 10 ? 100 : 10, attempts: 1, cost: 0, createdAt, completedAt,
    result: serpResponse({ items: organicItems(count, rank ? { [rank]: SITE } : {}), depth: count > 10 ? 100 : 10 }).data.tasks[0],
    subscribers: [{ projectId, userId, keyword: KW, cleanDomain: SITE, scanSource: 'manual_rescan', ...(requestedAt ? { requestedAt } : {}) }],
  });
  const deliver = (task) => deliverStandardTask(task, { emit: (p) => emitted.push(p) });

  for (const device of ['desktop', 'mobile']) {
    test(`${device}: an OLDER request (T1) that finishes after a newer one (T2) is not written and adds no history point`, async (t) => {
      if (!mongoAvailable) return t.skip('MongoDB not available');
      const { projectId, userId } = await seedRow(5);
      const t2 = T(30);
      await liveWrite({ projectId, userId, device, rank: 3, requestedAt: t2 }); // result time: now (the seeded row is legacy: newest result time decides)
      const before = await historyOf(projectId, device);
      // T1 < T2, but the task completed later: the old rule (newest result time wins) would have written it.
      await deliver(completedTask({ projectId, userId, device, rank: 8, requestedAt: T(60), completedAt: new Date(Date.now() + 5_000) }));
      const kw = await row(projectId);
      assert.equal(rankOf(kw, device), 3, 'the newer request keeps the row');
      assert.equal(scanOf(kw, device).requested_at.getTime(), t2.getTime(), 'the stored request time is still T2');
      assert.equal((await historyOf(projectId, device)).length, before.length, 'no history point for a refused write');
    });

    test(`${device}: a NEWER request (T3 > T2) is written, even when its result time is earlier; its history point carries the scan's own time`, async (t) => {
      if (!mongoAvailable) return t.skip('MongoDB not available');
      const { projectId, userId } = await seedRow(5);
      const t2 = T(30), t3 = T(20), completedAt = T(25);
      await liveWrite({ projectId, userId, device, rank: 3, requestedAt: t2, scannedAt: new Date(Date.now() + 5_000) });
      const before = await historyOf(projectId, device);
      await deliver(completedTask({ projectId, userId, device, rank: 7, requestedAt: t3, completedAt }));
      const kw = await row(projectId);
      assert.equal(rankOf(kw, device), 7);
      assert.equal(scanOf(kw, device).requested_at.getTime(), t3.getTime());
      assert.equal(scanOf(kw, device).awaiting_task_id, null);
      const after = await historyOf(projectId, device);
      assert.equal(after.length, before.length + 1);
      const point = after.find((h) => h.current_rank === 7);
      assert.equal(point.scanned_at.getTime(), completedAt.getTime(), 'stamped with the scan time (task completedAt), not the write time');
    });

    test(`${device}: a subscriber stored without requestedAt is ordered by the task's creation time`, async (t) => {
      if (!mongoAvailable) return t.skip('MongoDB not available');
      const { projectId, userId } = await seedRow(5);
      await liveWrite({ projectId, userId, device, rank: 3, requestedAt: T(30) });
      await deliver(completedTask({ projectId, userId, device, rank: 8, requestedAt: null, createdAt: T(60) }));
      assert.equal(rankOf(await row(projectId), device), 3, 'task created before the stored request: refused');
      const created = T(5);
      await deliver(completedTask({ projectId, userId, device, rank: 8, requestedAt: null, createdAt: created }));
      const kw = await row(projectId);
      assert.equal(rankOf(kw, device), 8, 'task created after the stored request: written');
      assert.equal(scanOf(kw, device).requested_at.getTime(), created.getTime());
    });

    test(`${device}: partial live answer -> awaiting_task_id is stored; that task's complete answer replaces it even with an older request time, then the field is cleared`, async (t) => {
      if (!mongoAvailable) return t.skip('MongoDB not available');
      const { projectId, userId } = await seedRow(5);
      const taskId = new mongoose.Types.ObjectId();
      await liveWrite({ projectId, userId, device, rank: 4, requestedAt: T(30), partial: true, awaiting: String(taskId) });
      assert.equal(scanOf(await row(projectId), device).awaiting_task_id, String(taskId));
      // Another task with the same old request time is refused (the exception is for the awaited task only).
      await deliver(completedTask({ projectId, userId, device, rank: 9, requestedAt: T(40) }));
      assert.equal(rankOf(await row(projectId), device), 4);
      const oldReq = T(40);
      await deliver(completedTask({ projectId, userId, device, rank: 6, requestedAt: oldReq, id: taskId }));
      const kw = await row(projectId);
      assert.equal(rankOf(kw, device), 6, 'the awaited task replaced the partial answer');
      assert.equal(scanOf(kw, device).awaiting_task_id, null, 'cleared after that delivery');
      assert.equal(scanOf(kw, device).requested_at.getTime(), oldReq.getTime());
    });

    test(`${device}: partial -> full: exactly ONE history point for that scan (not ranked, 98 results); the full answer updates the partial's point`, async (t) => {
      if (!mongoAvailable) return t.skip('MongoDB not available');
      const { projectId, userId } = await seedRow(5);
      const base = (await historyOf(projectId, device)).length;
      const taskId = new mongoose.Types.ObjectId();
      await liveWrite({ projectId, userId, device, rank: null, requestedAt: T(30), partial: true, awaiting: String(taskId) });
      const afterPartial = await historyOf(projectId, device);
      assert.equal(afterPartial.length, base + 1);
      assert.equal(afterPartial.at(-1).standard_task_id, String(taskId), 'the partial point carries the task it waits on');
      const completedAt = new Date(Date.now() + 5_000);
      await deliver(completedTask({ projectId, userId, device, rank: null, requestedAt: T(30), completedAt, id: taskId, count: 98 }));
      const kw = await row(projectId);
      assert.equal(rankOf(kw, device), null);
      assert.equal(scanOf(kw, device).status, 'not_found', 'not ranked (complete answer)');
      if (device === 'mobile') assert.equal(kw.mobile.tracked_depth, 98);
      else assert.equal(kw.desktop_scan.returned_results, 98);
      const after = await historyOf(projectId, device);
      assert.equal(after.length, base + 1, 'exactly one point for the partial -> full scan');
      const point = after.find((h) => h.standard_task_id === String(taskId));
      assert.equal(point.current_rank, null);
      assert.equal(point.scanned_at.getTime(), completedAt.getTime(), 'the point now holds the full answer (its scan time), not the partial one');
    });

    test(`${device}: partial point skipped by the duplicate check -> the full answer adds a new point as usual`, async (t) => {
      if (!mongoAvailable) return t.skip('MongoDB not available');
      const { projectId, userId } = await seedRow(5);
      // A complete "not found" first: the partial "not found" right after is a duplicate of it and writes no point.
      await liveWrite({ projectId, userId, device, rank: null, requestedAt: T(40) });
      const base = await historyOf(projectId, device);
      const taskId = new mongoose.Types.ObjectId();
      await liveWrite({ projectId, userId, device, rank: null, requestedAt: T(30), partial: true, awaiting: String(taskId) });
      assert.equal((await historyOf(projectId, device)).length, base.length, 'partial point skipped');
      await deliver(completedTask({ projectId, userId, device, rank: 6, requestedAt: T(30), id: taskId }));
      const after = await historyOf(projectId, device);
      assert.equal(after.length, base.length + 1, 'nothing to update: one new point');
      assert.equal(after.at(-1).current_rank, 6);
      assert.equal(after.at(-1).standard_task_id, undefined);
      assert.deepEqual(after.slice(0, base.length).map((h) => String(h._id)), base.map((h) => String(h._id)), 'earlier points untouched');
    });

    test(`${device}: LEGACY row (no requested_at stored) keeps the previous rule: newest result time wins`, async (t) => {
      if (!mongoAvailable) return t.skip('MongoDB not available');
      const { projectId, userId, seededAt } = await seedRow(5);
      const scanPath = device === 'desktop' ? 'keywords.0.desktop_scan' : 'keywords.0.mobile.scan';
      await SeoRankingCurrent.collection.updateOne({ project_id: projectId }, { $unset: { [`${scanPath}.requested_at`]: '', [`${scanPath}.awaiting_task_id`]: '' } });
      assert.equal(scanOf(await row(projectId), device).requested_at, undefined, 'legacy shape');
      // Result time older than the stored one: refused, exactly as before (request time is not consulted on a legacy row).
      await deliver(completedTask({ projectId, userId, device, rank: 8, requestedAt: new Date(), completedAt: new Date(seededAt.getTime() - 60_000) }));
      assert.equal(rankOf(await row(projectId), device), 5);
      // Result time newer: written, and from now on the row has a request time.
      const req = new Date();
      await deliver(completedTask({ projectId, userId, device, rank: 2, requestedAt: req, completedAt: new Date() }));
      const kw = await row(projectId);
      assert.equal(rankOf(kw, device), 2);
      assert.equal(scanOf(kw, device).requested_at.getTime(), req.getTime());
    });
  }
});
