import { describe, test, before, after, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import SerpStandardTask, { SerpStandardControl } from './SerpStandardTask.js';
import { createStandardService } from './serpStandardService.js';
import { readStandardConfig } from './config.js';
import { buildTaskPostItem, directPollDelayMs, nextStepDepth } from './serpStandardCore.js';
import { scanDeviceStandardFirst } from './standardFirstScan.js';
import { deliverStandardTask, deviceScanFromTask } from './serpStandardDelivery.js';
import { buildDeviceResult } from '../services/deviceSerpScan.js';
import { classifyDataForSeoError } from '../services/dataForSeoRetry.js';
import { serpResponse, organicItems } from '../services/fixtures/organicSerpFixtures.js';
import { saveCanonicalRanking, mergeSingleKeywordRescan } from '../../../services/rankingHistoryService.js';
import SeoRankingCurrent from '../../app_user/model/SeoRankingCurrent.js';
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
    assert.equal(dfs.calls.items[0].depth, 10, '"near me": page 1');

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
