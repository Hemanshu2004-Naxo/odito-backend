import '../../../testing/testDbGuard.js'; // refuses odito_dev / remote MongoDB in tests (must stay first)
import { describe, test, before, after, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import axios from 'axios';
import mongoose from 'mongoose';
import { DataForSeoService, serpPathFor } from './DataForSeoService.js';
import { scanKeywordDevices, buildDeviceResult } from './deviceSerpScan.js';
import { buildStepDownPlan, runStepDown, resolveKeywordDepth, formatLocationCoordinate, toScanParams } from './serpStepDown.js';
import { createDataForSeoOrganicProvider, setOrganicProvider } from './serpProvider.js';
import { fetchSerpViaStandard } from '../standard/serpStandardFetcher.js';
import { __setStandardServiceForTests, SerpTaskError } from '../standard/serpStandardService.js';
import { serpResponse, organicItems, organicItem, localPack, aiOverview } from './fixtures/organicSerpFixtures.js';
import { nextChannelScan, guardShortCoverage, saveCanonicalRanking, mergeSingleKeywordRescan } from '../../../services/ranking/rankingHistoryService.js';
import SeoRankingCurrent from '../../app_user/model/SeoRankingCurrent.js';


/**
 * Step-down on transient provider errors (40101 / 50401 / timeouts), effective scan params, the stale flag, the provider interface and the
 * Standard path. DataForSEO is mocked throughout (axios / an injected Standard service): no network, no paid calls.
 * Run from odito_backend/:  node --test src/modules/ranking/services/serpStepDown.test.js
 * The persistence case uses a THROWAWAY database (dropped afterwards) on MONGO_URI's server, default localhost; skipped without MongoDB.
 */

const SITE = 'krishnaeyecentre.com';
const KW = 'asg krishna eye center near me';
const fail = (code) => serpResponse({ code, items: null });
const ok = (items, extra = {}) => serpResponse({ items, ...extra });

afterEach(() => {
  mock.restoreAll();
  for (const k of ['DATAFORSEO_SERP_LOCAL_DEPTH', 'DATAFORSEO_SERP_DEPTH', 'DATAFORSEO_MAX_ATTEMPTS', 'DATAFORSEO_SERP_COORDINATE_STEP', 'DATAFORSEO_SERP_MODE']) delete process.env[k];
  setOrganicProvider(null);
  __setStandardServiceForTests(null);
});

/** Drive the inter-step delays with fake timers instead of waiting. */
async function settle(promise) {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    let done = false, out;
    promise.then((v) => { done = true; out = v; }, (e) => { done = true; out = e; });
    for (let i = 0; i < 60 && !done; i++) { await new Promise((r) => setImmediate(r)); mock.timers.tick(10_000); }
    await new Promise((r) => setImmediate(r));
    return out;
  } finally { mock.timers.reset(); }
}

/** axios answering from a list (the last answer repeats); records every request body. */
function scriptAxios(answers) {
  const bodies = [];
  mock.method(axios, 'post', async (_url, payload) => {
    bodies.push(payload[0]);
    const a = answers[Math.min(bodies.length - 1, answers.length - 1)];
    if (a instanceof Error) throw a;
    return typeof a === 'function' ? a() : a;
  });
  return bodies;
}

describe('plan and depth (pure)', () => {
  test('never two attempts with identical params; coordinates replace location_code only on the shallowest step', () => {
    const c = '19.0176,72.8424,2000';
    assert.deepEqual(buildStepDownPlan({ depth: 100 }).map((s) => [s.depth, s.locationMode]), [[100, 'code'], [30, 'code'], [10, 'code']]);
    assert.deepEqual(buildStepDownPlan({ depth: 100, coordinate: c }).map((s) => [s.depth, s.locationMode]), [[100, 'code'], [30, 'code'], [10, 'coordinate']]);
    assert.deepEqual(buildStepDownPlan({ depth: 30, coordinate: c }).map((s) => [s.depth, s.locationMode]), [[30, 'code'], [10, 'code'], [10, 'coordinate']]);
    assert.deepEqual(buildStepDownPlan({ depth: 100, coordinate: c, maxLiveSteps: 2 }).map((s) => [s.depth, s.locationMode]), [[100, 'code'], [10, 'coordinate']]);
    assert.deepEqual(buildStepDownPlan({ depth: 100, maxLiveSteps: 1 }).map((s) => s.depth), [100]);
    assert.deepEqual(buildStepDownPlan({ depth: 10, coordinate: c }).map((s) => [s.depth, s.locationMode]), [[10, 'code'], [10, 'coordinate']]);
    assert.deepEqual(buildStepDownPlan({ depth: 10 }).map((s) => s.depth), [10]);
    assert.deepEqual(buildStepDownPlan({ depth: 100, standard: true }).map((s) => s.method), ['live', 'live', 'live', 'standard']);
    assert.equal(buildStepDownPlan({ depth: 100, maxLiveSteps: 2, standard: true }).length, 3, 'the cap applies to live steps; standard stays last');
  });

  test('every keyword starts at the configured depth (100): "near me", branded and generic alike; DATAFORSEO_SERP_LOCAL_DEPTH no longer lowers it', () => {
    const brand = 'ASG Krishna Eye Centre | An ASG Eye Hospital';
    assert.equal(resolveKeywordDepth(KW, 100, {}), 100, '"near me" + branded');
    assert.equal(resolveKeywordDepth('asg krishna eye centre', 100, {}, { brandName: brand }), 100, 'branded, no "near me"');
    assert.equal(resolveKeywordDepth('krishna eye clinic parel', 100, {}, { brandName: brand }), 100);
    assert.equal(resolveKeywordDepth('eye hospital mumbai', 100, {}, { brandName: brand }), 100);
    assert.equal(resolveKeywordDepth('krishnaeyecentre reviews', 100, {}, { brandName: 'Krishnaeyecentre-Com' }), 100);
    assert.equal(resolveKeywordDepth('eye hospital mumbai', 100, {}), 100);
    assert.equal(resolveKeywordDepth(KW, 100, { DATAFORSEO_SERP_LOCAL_DEPTH: '10' }), 100, 'the old local-depth variable has no effect');
    assert.equal(resolveKeywordDepth(KW, 20, {}), 20, 'the configured depth (DATAFORSEO_SERP_DEPTH) is what decides');
    // The step-down plan itself is unchanged (a depth-10 configuration: 10 -> 10 with coordinates -> Standard).
    assert.deepEqual(buildStepDownPlan({ depth: 10, coordinate: '19,72,2000', standard: true }).map((st) => `${st.method}:${st.depth}:${st.locationMode}`),
      ['live:10:code', 'live:10:coordinate', 'standard:10:code']);
  });

  test('a "near me" keyword is requested at depth 100', () => {
    assert.equal(resolveKeywordDepth('best eyecare center near me', 100, {}), 100);
  });

  test('a keyword sharing a word with the business name ("lasik") is requested at depth 100', () => {
    const brandName = 'ASG Eye Hospital LASIK & FEMTO Laser Center jodhpur';
    assert.equal(resolveKeywordDepth('best eye care center for lasik surgery', 100, {}, { brandName }), 100);
    assert.equal(resolveKeywordDepth('best eye care center for lasik sergery', 100, {}, { brandName }), 100);
  });

  test('coordinates are formatted for location_coordinate and rejected when invalid', () => {
    assert.equal(formatLocationCoordinate({ lat: 19.0176147, lng: 72.84239 }), '19.0176147,72.84239,2000');
    assert.equal(formatLocationCoordinate({ lat: null, lng: 72 }), null);
    assert.equal(formatLocationCoordinate({ lat: 0, lng: 0 }), null);
    assert.equal(formatLocationCoordinate({ lat: 95, lng: 10 }), null);
  });

  test('a permanent error stops the plan at once', async () => {
    const live = mock.fn(async () => { throw Object.assign(new Error('Invalid Field: depth'), { isApiError: true, isTaskError: true, taskStatusCode: 40501 }); });
    const err = await runStepDown(buildStepDownPlan({ depth: 100 }), { runLive: live, sleep: async () => {} }).catch((e) => e);
    assert.equal(live.mock.callCount(), 1);
    assert.equal(err.attempts, 1);
    assert.equal(err.retryExhausted, undefined);
  });
});

describe('getSerpOrganic: step-down through the real client (axios mocked)', () => {
  test('success: one request, effective params recorded (live_regular, depth 100 for a "near me" keyword too, code, step 1, cost)', async () => {
    const bodies = scriptAxios([ok(organicItems(10, { 4: SITE }), { cost: 0.002 })]);
    const data = await DataForSeoService.getSerpOrganic(KW, 1007785, 'en', { device: 'desktop' });
    assert.equal(bodies.length, 1);
    assert.equal(bodies[0].depth, 100);
    assert.equal(bodies[0].location_code, 1007785);
    assert.deepEqual(data.dfsScanParams, { method: 'live_regular', depth: 100, configured_depth: 100, location_mode: 'code', step: 1, attempts: 1, cost: 0.002 });
    assert.equal(data.dfsSerpMeta.requested_depth, 100);
  });

  test('40101 then success on a step-down: the retry asks for LESS, never the same params', async () => {
    const bodies = scriptAxios([fail(40101), ok(organicItems(30, { 7: SITE }))]);
    const data = await settle(DataForSeoService.getSerpOrganic('eye hospital mumbai', 1007785, 'en', { device: 'mobile' }));
    assert.deepEqual(bodies.map((b) => b.depth), [100, 30]);
    assert.equal(data.dfsAttempts, 2);
    assert.equal(data.dfsScanParams.depth, 30);
    assert.equal(data.dfsScanParams.configured_depth, 100);
    assert.equal(data.dfsSerpMeta.requested_depth, 30, 'the page can say "checked top 30", not "top 100"');
  });

  test('40101 at 100, 30 and 10, then the 3rd retry is depth 10 WITH coordinates (location_code replaced) and succeeds', async () => {
    const bodies = scriptAxios([fail(40101), fail(40101), fail(40101), ok(organicItems(8, { 3: SITE }))]);
    const data = await settle(DataForSeoService.getSerpOrganic('eye hospital mumbai', 1007785, 'en', { device: 'desktop', context: { coordinate: { lat: 19.0176, lng: 72.8424 } } }));
    assert.equal(bodies.length, 4);
    assert.deepEqual(bodies.map((b) => b.depth), [100, 30, 10, 10]);
    assert.equal(bodies[3].location_coordinate, '19.0176,72.8424,2000');
    assert.equal('location_code' in bodies[3], false);
    assert.equal(data.dfsScanParams.location_mode, 'coordinate');
    assert.equal(data.dfsScanParams.step, 4);
  });

  test('50401 (provider timeout) and an HTTP timeout both step down', async () => {
    const timeout = Object.assign(new Error('timeout of 90000ms exceeded'), { code: 'ECONNABORTED' });
    const bodies = scriptAxios([fail(50401), timeout, ok(organicItems(10))]);
    const data = await settle(DataForSeoService.getSerpOrganic('eye hospital mumbai', 1007785, 'en'));
    assert.deepEqual(bodies.map((b) => b.depth), [100, 30, 10]);
    assert.equal(data.dfsAttempts, 3);
  });

  test('every step fails: the error carries attempts, the steps tried and the effective params of the last step', async () => {
    const bodies = scriptAxios([fail(40101)]);
    const err = await settle(DataForSeoService.getSerpOrganic('eye hospital mumbai', 1007785, 'en'));
    assert.equal(bodies.length, 4, '1 request + 3 retries; no Standard step');
    assert.match(err.message, /Internal SE Server Error/);
    assert.equal(err.retryExhausted, true);
    assert.deepEqual(err.stepsTried.map((s) => `${s.depth}:${s.outcome}`), ['100:provider_transient', '30:provider_transient', '10:provider_transient', '10:provider_transient']);
    assert.equal(err.scanParams.depth, 10);
    assert.equal(err.scanParams.attempts, 4);
    assert.equal(err.scanParams.cost, 0);
  });

  test('a 40106 without the site is NOT re-requested: a completed answer is exactly one request', async () => {
    const partial = serpResponse({ code: 40106, items: organicItems(9) });
    const bodies = scriptAxios([partial]);
    const { desktop } = await settle(scanKeywordDevices({ keyword: 'eye hospital mumbai', locationCode: 1007785, languageCode: 'en', mobileEnabled: false, cleanDomain: SITE }));
    assert.equal(bodies.length, 1);
    assert.equal(desktop.attempts, 1);
  });
});

describe('partial and unreadable results (8 of 100)', () => {
  const scanOf = (data, meta) => ({ device: 'desktop', serpData: data, serpError: null, attempts: 1, serpMeta: meta, scanned_at: new Date() });

  test('40106 with 8 organic results: "not in the 8 returned (partial)", never a verified not-found, depth recorded honestly', async () => {
    scriptAxios([serpResponse({ code: 40106, items: organicItems(8) })]);
    const data = await DataForSeoService.getSerpOrganic('eye hospital mumbai', 1007785, 'en', { context: { maxSteps: 1 } });
    const r = buildDeviceResult(scanOf(data, data.dfsSerpMeta), SITE);
    assert.equal(r.rank_state, 'not_ranked_partial');
    assert.equal(r.ranking_status, 'unknown');
    assert.equal(r.tracked_depth, 8);
    assert.equal(r.serp.requested_depth, 100);
    assert.equal(r.serp.returned_results, 8);
  });

  test('20000 with 11 items of which 8 organic at depth 10 (local pack + AI overview): the depth WAS read (coverage full)', async () => {
    const items = [localPack(1, 'other.example'), aiOverview(2), ...organicItems(8), organicItem(9, 'x.example')].slice(0, 11);
    scriptAxios([ok(items)]);
    process.env.DATAFORSEO_SERP_DEPTH = '10';
    const data = await DataForSeoService.getSerpOrganic('eye hospital mumbai', 1007785, 'en');
    assert.equal(data.dfsSerpMeta.result_completeness, 'full');
  });

  test('a step-down answer cannot clear a previous rank deeper than it looked (rank preserved as an unverified scan)', () => {
    const incoming = { ranking_urls: [], scan_error: null, serp: { result_completeness: 'full', deepest_organic_rank: 8, returned_results: 8, requested_depth: 10 },
      scan_params: { method: 'live_regular', depth: 10, configured_depth: 100, location_mode: 'code', step: 3, attempts: 3, cost: 0.002 } };
    assert.match(guardShortCoverage(12, incoming).scan_error, /Only the top 10 results could be checked/);
    assert.equal(guardShortCoverage(5, incoming).scan_error, null, 'a previous rank inside the checked range that is now absent is a real change');
    assert.equal(guardShortCoverage(12, { ...incoming, scan_params: { ...incoming.scan_params, depth: 100 } }).scan_error, null, 'no step-down: a full answer stands');
  });

  test('unreadable (opaque Google redirect) organic results are counted and make "not found" uncertain', () => {
    const opaque = (rank) => ({ type: 'organic', rank_group: rank, rank_absolute: rank, domain: 'google.com', url: 'https://google.com/goto?url=CAESigEBxCJF1zFG', title: 'Some clinic' });
    const data = ok([opaque(1), ...organicItems(9).slice(1), opaque(10)]).data;
    const r = buildDeviceResult(scanOf(data, { outcome: 'complete', provider_code: 20000, requested_depth: 10, returned_results: 10 }), SITE);
    assert.equal(r.unreadable_count, 2);
    assert.equal(r.rank_state, 'not_ranked_uncertain');
    assert.equal(r.best_rank, null);
  });
});

describe('organic rank counts type "organic" items ONLY', () => {
  // The tracked site appears in every non-organic block (local pack, Maps, knowledge graph, AI overview reference, featured snippet,
  // people also ask) and NOT in any organic result: the organic rank must be null.
  const SITE_URL = `https://${SITE}/`;
  const nonOrganicOnly = () => [
    { type: 'local_pack', rank_group: 1, rank_absolute: 1, title: 'ASG Krishna Eye Centre | An ASG Eye Hospital', domain: SITE, url: SITE_URL },
    { type: 'local_pack', rank_group: 2, rank_absolute: 2, title: 'ASG Krishna Eye Centre', domain: SITE, url: SITE_URL },
    { type: 'maps_search', rank_group: 1, rank_absolute: 3, title: 'ASG Krishna Eye Centre', domain: SITE, url: SITE_URL },
    { type: 'knowledge_graph', rank_group: 1, rank_absolute: 4, title: 'ASG Krishna Eye Centre', url: SITE_URL, items: [{ type: 'knowledge_graph_row_item', url: SITE_URL, domain: SITE }] },
    { type: 'ai_overview', rank_group: 1, rank_absolute: 5, items: [], references: [{ type: 'ai_overview_reference', domain: SITE, url: SITE_URL, title: 'ASG Krishna' }] },
    { type: 'featured_snippet', rank_group: 1, rank_absolute: 6, domain: SITE, url: SITE_URL, breadcrumb: SITE_URL },
    { type: 'people_also_ask', rank_group: 1, rank_absolute: 7, items: [{ type: 'people_also_ask_element', items: [{ domain: SITE, url: SITE_URL }] }] },
    ...organicItems(8).map((it, i) => ({ ...it, rank_absolute: 8 + i })),
  ];

  test('site only in local pack / Maps / knowledge graph / AI overview / featured snippet: organic rank is null, ranking_urls empty', () => {
    const data = ok(nonOrganicOnly()).data;
    const r = buildDeviceResult({ device: 'mobile', serpData: data, serpError: null, attempts: 1,
      serpMeta: { outcome: 'complete', provider_code: 20000, requested_depth: 10, returned_results: 8 }, scanned_at: new Date() }, SITE,
      { brandName: 'ASG Krishna Eye Centre | An ASG Eye Hospital' });
    assert.equal(r.best_rank, null);
    assert.deepEqual(r.ranking_urls, []);
    assert.equal(r.rank_state, 'not_ranked');
    assert.equal(r.ranking_status, 'not_found');
  });

  test('a directory listing titled with the brand but displayed under another host is not the site', () => {
    const items = [{ ...organicItem(1, 'google.com'), url: 'https://google.com/goto?url=CAESx', domain: 'google.com', breadcrumb: 'https://magicpin.in › Mumbai', title: 'ASG Krishna Eye Centre - Sion, Mumbai' }];
    const r = buildDeviceResult({ device: 'mobile', serpData: ok(items).data, serpError: null, attempts: 1, serpMeta: null, scanned_at: new Date() }, SITE,
      { brandName: 'ASG Krishna Eye Centre' });
    assert.equal(r.best_rank, null);
  });
});

describe('stale flag (pure)', () => {
  test('a failed scan keeps the last known rank, marks it stale, keeps last_successful_scan_at, and records the effective params', () => {
    const t0 = new Date('2026-11-29T05:32:57Z'), t1 = new Date('2026-11-30T07:17:02Z');
    const params = toScanParams({ step: { method: 'live', depth: 10, locationMode: 'coordinate', step: 3 }, attempts: 3, cost: 0, configuredDepth: 30 });
    const s = nextChannelScan({ existingScan: { current_rank: 1, last_successful_scan_at: t0 }, existingRank: 1, status: 'scan_error', error: 'Internal SE Server Error', attempts: 3, at: t1, scanParams: params });
    assert.equal(s.current_rank, 1);
    assert.equal(s.rank_stale, true);
    assert.equal(s.last_successful_scan_at.getTime(), t0.getTime());
    assert.deepEqual(s.scan_params, { method: 'live_regular', depth: 10, configured_depth: 30, location_mode: 'coordinate', step: 3, attempts: 3, cost: 0 });
    const ok2 = nextChannelScan({ existingScan: s, existingRank: 1, status: 'success', attempts: 1, observedRank: 2, at: t1 });
    assert.equal(ok2.rank_stale, false);
    assert.equal(nextChannelScan({ existingScan: undefined, existingRank: null, status: 'scan_error', error: 'x', attempts: 1, at: t1 }).rank_stale, false, 'nothing kept, nothing stale');
  });
});

describe('provider interface and path selection', () => {
  test('getOrganic(keyword, device, location, options) maps onto the DataForSEO call; a replacement provider is used by scans', async () => {
    const calls = [];
    const fake = { getSerpOrganic: async (...a) => { calls.push(a); return ok(organicItems(3, { 2: SITE })).data; } };
    await createDataForSeoOrganicProvider({ service: fake }).getOrganic('kw', 'mobile', { locationCode: 1, languageCode: 'en', coordinate: { lat: 1, lng: 2 } }, { trigger: 'manual_rescan', context: { projectId: 'p' } });
    assert.deepEqual(calls[0], ['kw', 1, 'en', { device: 'mobile', context: { projectId: 'p', trigger: 'manual_rescan', coordinate: { lat: 1, lng: 2 } } }]);

    const seen = [];
    setOrganicProvider({ name: 'backup', getOrganic: async (kw, device, loc, opts) => { seen.push([kw, device, loc.locationCode, opts.trigger]); return ok(organicItems(5, { 3: SITE })).data; } });
    const { desktop } = await scanKeywordDevices({ keyword: 'kw', locationCode: 9, languageCode: 'en', mobileEnabled: false, context: { trigger: 'manual_rescan' } });
    assert.deepEqual(seen, [['kw', 'desktop', 9, 'manual_rescan']]);
    assert.equal(buildDeviceResult(desktop, SITE).best_rank, 3);
  });

  test('manual Rescan is always Live, background is always Standard, the rest follow DATAFORSEO_SERP_MODE', () => {
    const k = { keyword: 'k', locationCode: 1, languageCode: 'en' };
    process.env.DATAFORSEO_SERP_MODE = 'standard';
    assert.equal(serpPathFor('manual_rescan', k), 'live');
    assert.equal(serpPathFor(undefined, k), 'standard');
    delete process.env.DATAFORSEO_SERP_MODE;
    assert.equal(serpPathFor('background', k), 'standard');
    assert.equal(serpPathFor('manual_add', k), 'live');
  });
});

describe('Standard (task_post / task_get) polling', () => {
  const doneTask = { _id: 'T1', status: 'completed', attempts: 1, cost: 0.0012, result: { id: 'dfs-1', status_code: 20000, cost: 0.0012, result: [{ items: organicItems(30, { 6: SITE }) }] } };

  test('polling success: a pending task is awaited, the result is Live-shaped, and a background scan records method=standard', async () => {
    const awaited = [];
    const service = { requestTask: async (spec) => ({ task: { _id: 'T1', status: 'submitted', ...spec }, reused: null }), awaitTask: async (id, opts) => { awaited.push([id, opts]); return doneTask; } };
    const data = await fetchSerpViaStandard({ keyword: KW, locationCode: 1007785, languageCode: 'en', device: 'desktop', depth: 30 }, { service, waitMs: 5_000 });
    assert.deepEqual(awaited, [['T1', { timeoutMs: 5_000 }]]);
    assert.equal(data.dfsProvider, 'standard');
    assert.equal(data.dfsSerpMeta.requested_depth, 30);

    __setStandardServiceForTests(service);
    const post = mock.method(axios, 'post', async () => { throw new Error('Live must not be called'); });
    const bg = await DataForSeoService.getSerpOrganic(KW, 1007785, 'en', { device: 'desktop', context: { trigger: 'background' } });
    assert.equal(post.mock.callCount(), 0);
    assert.equal(bg.dfsScanParams.method, 'standard');
    assert.equal(bg.dfsScanParams.depth, 100, '"near me" keywords request depth 100 on the Standard path too');
  });

  test('polling timeout: the task is still running -> a scan error (previous rank kept downstream), never a rank', async () => {
    const service = {
      requestTask: async (spec) => ({ task: { _id: 'T2', status: 'submitted', ...spec }, reused: null }),
      awaitTask: async () => { throw new SerpTaskError('The ranking task is still running at DataForSEO; the result will be used by the next check.', { code: 'SERP_TASK_PENDING' }); },
    };
    __setStandardServiceForTests(service);
    const post = mock.method(axios, 'post', async () => { throw new Error('Live must not be called'); });
    const { desktop } = await scanKeywordDevices({ keyword: KW, locationCode: 1007785, languageCode: 'en', mobileEnabled: false, cleanDomain: SITE, context: { trigger: 'background' } });
    assert.equal(post.mock.callCount(), 0);
    const r = buildDeviceResult(desktop, SITE);
    assert.equal(r.rank_state, 'scan_error');
    assert.match(r.scan_error, /still running/);
    assert.equal(r.scan_params.method, 'standard');
  });
});

describe('every step fails -> scan_error persisted with the rank preserved and marked stale (throwaway MongoDB)', () => {
  const DB = `odito_test_serp_stepdown_${process.pid}_${Date.now()}`;
  let mongoAvailable = false;
  before(async () => {
    const uri = process.env.MONGO_URI || 'mongodb://localhost:27017';
    if (/oditoai\.com/i.test(uri)) return; // never production
    try { await mongoose.connect(uri, { dbName: DB, serverSelectionTimeoutMS: 1500 }); mongoAvailable = true; } catch { mongoAvailable = false; }
  });
  after(async () => { if (mongoAvailable) { await mongoose.connection.dropDatabase(); await mongoose.connection.close(); } });

  test('40106 (page 1 only) is saved as a SUCCESSFUL scan with depth_reached, never a scan_error', async (t) => {
    if (!mongoAvailable) return t.skip('MongoDB not reachable');
    const projectId = new mongoose.Types.ObjectId(), userId = new mongoose.Types.ObjectId();
    const seedAt = new Date(Date.now() - 3_600_000);
    await saveCanonicalRanking({ projectId, userId, domain: SITE, location: 'Mumbai', locationCode: 1007785, country: 'IN', language: 'en', seoScope: 'local', scanSource: 'onboarding',
      keywords: [{ keyword: 'eye hospital mumbai', ranking_urls: [], scan_error: null, attempts: 1, scanned_at: seedAt }] });
    // desktop: 40106 with 9 organic results and the site at 3; mobile: 40106 with 9 results and no site
    mock.method(axios, 'post', async (_u, body) => serpResponse({ code: 40106, items: organicItems(9, (body[0].device ?? 'desktop') === 'desktop' ? { 3: SITE } : {}), device: body[0].device ?? 'desktop' }));
    const { desktop, mobile } = await settle(scanKeywordDevices({ keyword: 'eye hospital mumbai', locationCode: 1007785, languageCode: 'en', mobileEnabled: true, cleanDomain: SITE }));
    const d = buildDeviceResult(desktop, SITE), m = buildDeviceResult(mobile, SITE);
    await mergeSingleKeywordRescan({ projectId, userId, domain: SITE, scanSource: 'manual_rescan',
      keywordResult: { keyword: 'eye hospital mumbai', ranking_urls: d.ranking_urls, scan_error: d.scan_error, rank_state: d.rank_state, attempts: d.attempts, scanned_at: d.scanned_at, serp: d.serp, scan_params: d.scan_params, mobile: m } });
    const kw = (await SeoRankingCurrent.findOne({ project_id: projectId }).lean()).keywords[0];
    assert.equal(kw.current_rank, 3);
    assert.equal(kw.desktop_scan.status, 'partial_success');
    assert.equal(kw.desktop_scan.error, null);
    assert.equal(kw.desktop_scan.rank_stale, false);
    assert.equal(kw.desktop_scan.depth_reached, 9);
    assert.equal(kw.desktop_scan.requested_depth, 100);
    assert.ok(new Date(kw.desktop_scan.last_successful_scan_at) > seedAt, 'a completed (partial) check advances last_successful_scan_at');
    assert.equal(kw.mobile.scan.status, 'not_found_partial', 'not in the returned page: a completed check, not a scan_error');
    assert.equal(kw.mobile.scan.error, null);
    assert.equal(kw.mobile.scan.depth_reached, 9);
  });

  test('desktop + mobile: 40101 on every step', async (t) => {
    if (!mongoAvailable) return t.skip('MongoDB not reachable');
    assert.equal(mongoose.connection.db.databaseName, DB);
    const projectId = new mongoose.Types.ObjectId(), userId = new mongoose.Types.ObjectId();
    const seedAt = new Date(Date.now() - 3_600_000);
    const seedDevice = (rank) => buildDeviceResult({ device: 'x', serpData: ok(organicItems(30, { [rank]: SITE })).data, serpError: null, attempts: 1,
      serpMeta: { outcome: 'complete', provider_code: 20000, requested_depth: 30, returned_results: 30 }, scanned_at: seedAt }, SITE);
    const seedD = seedDevice(1), seedM = seedDevice(1);
    await saveCanonicalRanking({ projectId, userId, domain: SITE, location: 'Mumbai', locationCode: 1007785, country: 'IN', language: 'en', seoScope: 'local', scanSource: 'onboarding',
      keywords: [{ keyword: KW, ranking_urls: seedD.ranking_urls, scan_error: null, attempts: 1, scanned_at: seedAt, serp: seedD.serp, mobile: seedM }] });

    scriptAxios([fail(40101)]);
    const { desktop, mobile } = await settle(scanKeywordDevices({ keyword: KW, locationCode: 1007785, languageCode: 'en', mobileEnabled: true, cleanDomain: SITE, context: { trigger: 'manual_rescan' } }));
    const d = buildDeviceResult(desktop, SITE), m = buildDeviceResult(mobile, SITE);
    assert.equal(d.rank_state, 'scan_error');
    assert.equal(d.attempts, 4, '1 request + 3 retries: 100 -> 30 -> 10 -> 10 (no coordinate known)');

    await mergeSingleKeywordRescan({ projectId, userId, domain: SITE, scanSource: 'manual_rescan',
      keywordResult: { keyword: KW, ranking_urls: d.ranking_urls, scan_error: d.scan_error, attempts: d.attempts, scanned_at: d.scanned_at, scan_params: d.scan_params, mobile: m } });
    const kw = (await SeoRankingCurrent.findOne({ project_id: projectId }).lean()).keywords[0];
    assert.equal(kw.current_rank, 1, 'desktop rank preserved');
    assert.equal(kw.desktop_scan.status, 'scan_error');
    assert.equal(kw.desktop_scan.rank_stale, true);
    assert.equal(new Date(kw.desktop_scan.last_successful_scan_at).getTime(), seedAt.getTime());
    assert.deepEqual(kw.desktop_scan.scan_params, { method: 'live_regular', depth: 10, configured_depth: 100, location_mode: 'code', step: 4, attempts: 4, cost: 0 });
    assert.equal(kw.mobile.current_rank, 1, 'mobile rank preserved');
    assert.equal(kw.mobile.scan.rank_stale, true);
    assert.equal(kw.mobile.scan.status, 'scan_error');
  });
});
