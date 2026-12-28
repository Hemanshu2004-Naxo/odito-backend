import '../../../testing/testDbGuard.js'; // refuses odito_dev / remote MongoDB in tests (must stay first)
import { describe, test, before, after, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import axios from 'axios';
import mongoose from 'mongoose';
import { DataForSeoService } from './DataForSeoService.js';
import { scanKeywordDevices, buildDeviceResult } from './deviceSerpScan.js';
import { RankingParserService } from './RankingParserService.js';
import { createStandardClient } from '../standard/serpStandardClient.js';
import { createStandardService, __setStandardServiceForTests } from '../standard/serpStandardService.js';
import { readStandardConfig } from '../standard/config.js';
import { saveCanonicalRanking, mergeSingleKeywordRescan } from '../../../services/ranking/rankingHistoryService.js';
import SeoRankingCurrent from '../../app_user/model/SeoRankingCurrent.js';


/**
 * Keyword rank checks on DataForSEO's REGULAR SERP format (2026-12-02): Live = serp/google/organic/live/regular (every step-down step),
 * Standard = task_post -> tasks_ready -> task_get/regular/{id}; Google AI Overview Visibility stays on live/advanced.
 * Everything is mocked (axios / an injected http client): no network, no paid calls. The Standard and persistence cases use a THROWAWAY
 * database on MONGO_URI's server (default localhost), dropped afterwards; they are skipped when MongoDB is not reachable.
 * Run from odito_backend/:  node --test src/modules/ranking/services/serpRegular.test.js
 */

const SITE = 'regular-site.example';
const KW = 'cataract surgery cost';
const LIVE_REGULAR = 'https://api.dataforseo.com/v3/serp/google/organic/live/regular';
const LIVE_ADVANCED = 'https://api.dataforseo.com/v3/serp/google/organic/live/advanced';

/** A documented Regular organic item: no is_* flags, no xpath, no highlighted. */
const regOrganic = (rank, domain, path = `/p${rank}`) => ({
  type: 'organic', rank_group: rank, rank_absolute: rank, page: Math.ceil(rank / 10), domain,
  title: `Result ${rank}`, description: 'd', url: `https://${domain}${path}`, breadcrumb: `https://${domain} › p${rank}`,
});
const regItems = (count, at = {}) => Array.from({ length: count }, (_, i) => (at[i + 1] ? regOrganic(i + 1, at[i + 1]) : regOrganic(i + 1, `rival${i + 1}.example`)));

/** A Regular task: result[0].item_types lists every feature Google showed, items carry only organic / paid / featured_snippet. */
function regularTask({ code = 20000, items = [], itemTypes = ['organic'], depth = 100, id = 'task-regular-1' } = {}) {
  const hasResult = Array.isArray(items);
  return {
    id, status_code: code, status_message: code === 20000 ? 'Ok.' : code === 40101 ? 'Internal SE Server Error.' : 'x', time: '3 sec.',
    cost: code === 20000 ? 0.002 : 0, result_count: hasResult ? 1 : 0, path: ['v3', 'serp', 'google', 'organic', 'live', 'regular'],
    data: { api: 'serp', function: 'live', se: 'google', se_type: 'organic', keyword: KW, location_code: 2356, language_code: 'en', device: 'desktop', os: 'windows', depth },
    result: hasResult ? [{
      keyword: KW, type: 'organic', se_domain: 'google.co.in', location_code: 2356, language_code: 'en', check_url: 'https://www.google.co.in/search?q=x',
      datetime: '2026-12-02 08:00:00 +00:00', spell: null, refinement_chips: null, item_types: itemTypes, se_results_count: 1000000,
      pages_count: Math.ceil(depth / 10), items_count: items.length, items,
    }] : null,
  };
}
/** The top-level envelope is ALWAYS 20000 here: the task carries the real status. */
const envelope = (task) => ({ status: 200, data: { version: '0.1', status_code: 20000, status_message: 'Ok.', time: '3 sec.', cost: task.cost, tasks_count: 1, tasks_error: task.status_code === 20000 ? 0 : 1, tasks: [task] } });

const ENV_KEYS = ['DATAFORSEO_SERP_MODE', 'DATAFORSEO_SERP_STEPDOWN_STANDARD', 'DATAFORSEO_RETRY_BASE_DELAY_MS', 'DATAFORSEO_SERP_STANDARD_WORKER_EMBEDDED', 'DATAFORSEO_SERP_STEPDOWN_STANDARD_WAIT_MS', 'DATAFORSEO_SERP_COORDINATE_STEP'];
afterEach(() => { mock.restoreAll(); for (const k of ENV_KEYS) delete process.env[k]; __setStandardServiceForTests(null); });

describe('Live rank check -> live/regular', () => {
  test('manual Rescan posts ONE request to live/regular with only Regular-documented fields, and the organic rank + URL come from rank_group / url', async () => {
    const post = mock.method(axios, 'post', async () => envelope(regularTask({ items: [
      { type: 'featured_snippet', rank_group: 1, rank_absolute: 1, domain: SITE, url: `https://${SITE}/snippet`, title: 's', description: 'd', breadcrumb: null },
      ...regItems(20, { 7: SITE }),
    ], itemTypes: ['featured_snippet', 'organic', 'people_also_ask'] })));
    const { desktop } = await scanKeywordDevices({ keyword: KW, locationCode: 2356, languageCode: 'en', mobileEnabled: false, cleanDomain: SITE, context: { trigger: 'manual_rescan' } });
    assert.equal(post.mock.callCount(), 1);
    const [url, body] = post.mock.calls[0].arguments;
    assert.equal(url, LIVE_REGULAR);
    // No device / os: DataForSEO's default is desktop, the single tracked position.
    assert.deepEqual(Object.keys(body[0]).sort(), ['depth', 'keyword', 'language_code', 'location_code']);
    assert.equal(body[0].depth, 100);
    const r = buildDeviceResult(desktop, SITE);
    assert.equal(r.rank_state, 'ranked');
    assert.equal(r.best_rank, 7, 'rank_group of the organic item; the featured snippet never counts as organic');
    assert.equal(r.ranking_urls[0].url, `https://${SITE}/p7`);
    assert.equal(r.scan_params.method, 'live_regular');
  });

  test('every step-down step goes to live/regular too (task-level 40101 under a top-level 20000 is retried, not parsed)', async () => {
    process.env.DATAFORSEO_RETRY_BASE_DELAY_MS = '1';
    let n = 0;
    const post = mock.method(axios, 'post', async () => (++n < 3 ? envelope(regularTask({ code: 40101, items: null })) : envelope(regularTask({ items: regItems(10, { 4: SITE }), depth: 10 }))));
    const data = await DataForSeoService.getSerpOrganic(KW, 2356, 'en', { device: 'desktop', context: { trigger: 'manual_rescan' } });
    assert.equal(post.mock.callCount(), 3);
    assert.deepEqual(post.mock.calls.map((c) => c.arguments[0]), [LIVE_REGULAR, LIVE_REGULAR, LIVE_REGULAR]);
    assert.deepEqual(post.mock.calls.map((c) => c.arguments[1][0].depth), [100, 30, 10]);
    assert.deepEqual(data.dfsScanParams, { method: 'live_regular', depth: 10, configured_depth: 100, location_mode: 'code', step: 3, attempts: 3, cost: 0.002 });
  });

  test('task-level 40101 on every step: a scan_error with the provider code, never "not found"', async () => {
    process.env.DATAFORSEO_RETRY_BASE_DELAY_MS = '1';
    mock.method(axios, 'post', async () => envelope(regularTask({ code: 40101, items: null })));
    const { desktop } = await scanKeywordDevices({ keyword: KW, locationCode: 2356, languageCode: 'en', mobileEnabled: false, cleanDomain: SITE, context: { trigger: 'manual_rescan' } });
    const r = buildDeviceResult(desktop, SITE);
    assert.equal(r.rank_state, 'scan_error');
    assert.equal(r.best_rank, null);
    assert.match(r.scan_error, /40101/);
    assert.equal(r.scan_params.method, 'live_regular');
  });
});

describe('missing SERP feature fields (Regular returns no local pack / AI overview items)', () => {
  test('a local pack listed in item_types but not returned -> local_pack_observed false, maps_rank null as UNKNOWN; organic parsing unaffected', () => {
    const data = envelope(regularTask({ items: regItems(10, { 2: SITE }), itemTypes: ['local_pack', 'ai_overview', 'organic'] })).data;
    const p = RankingParserService.parseOrganic(data, SITE);
    assert.equal(p.best_rank, 2);
    assert.equal(p.maps_rank, null);
    assert.equal(p.local_pack_observed, false);
    const r = buildDeviceResult({ device: 'desktop', serpData: data, serpError: null, attempts: 1, serpMeta: null, scanned_at: new Date() }, SITE);
    assert.equal(r.best_rank, 2);
    assert.equal(r.local_pack_rank, null);
  });

  test('no local pack on the page (item_types without it), or an older response without item_types -> observed (null is a real absence)', () => {
    assert.equal(RankingParserService.localPackObserved(envelope(regularTask({ items: regItems(3), itemTypes: ['organic'] })).data), true);
    const noTypes = envelope(regularTask({ items: regItems(3) })).data;
    delete noTypes.tasks[0].result[0].item_types;
    assert.equal(RankingParserService.localPackObserved(noTypes), true);
    // An Advanced-shaped answer that carries the local pack item is still read as before.
    const adv = envelope(regularTask({ items: [{ type: 'local_pack', rank_group: 1, rank_absolute: 1, items: [] }, ...regItems(3)], itemTypes: ['local_pack', 'organic'] })).data;
    assert.equal(RankingParserService.localPackObserved(adv), true);
  });

  test('items with no breadcrumb / no extra flags and a result without items_count never throw', () => {
    const bare = { type: 'organic', rank_group: 1, rank_absolute: 1, domain: SITE, url: `https://${SITE}/` };
    const data = envelope(regularTask({ items: [bare] })).data;
    delete data.tasks[0].result[0].items_count;
    const r = buildDeviceResult({ device: 'desktop', serpData: data, serpError: null, attempts: 1, serpMeta: null, scanned_at: new Date() }, SITE);
    assert.equal(r.best_rank, 1);
    assert.equal(r.ranking_urls[0].type, 'homepage');
  });
});

describe('Google AI Overview Visibility stays on live/advanced', () => {
  test('postGoogleOrganicLiveAdvanced posts to live/advanced', async () => {
    const post = mock.method(axios, 'post', async () => envelope(regularTask({ items: [] })));
    await DataForSeoService.postGoogleOrganicLiveAdvanced({ keyword: 'q', location_code: 2356, language_code: 'en', load_async_ai_overview: true });
    assert.equal(post.mock.calls[0].arguments[0], LIVE_ADVANCED);
    assert.equal(post.mock.calls[0].arguments[1][0].load_async_ai_overview, true);
  });
});

describe('Standard queue -> task_get/regular (throwaway MongoDB)', () => {
  const DB = `odito_test_serp_regular_${process.pid}_${Date.now()}`;
  let mongoAvailable = false;
  before(async () => {
    const uri = process.env.MONGO_URI || 'mongodb://localhost:27017';
    if (/oditoai\.com/i.test(uri)) return; // never production
    try { await mongoose.connect(uri, { dbName: DB, serverSelectionTimeoutMS: 1500 }); mongoAvailable = true; } catch { mongoAvailable = false; }
  });
  after(async () => { if (mongoAvailable) { await mongoose.connection.dropDatabase(); await mongoose.connection.close(); } });

  /** A simulated provider behind the REAL client: every task is ready at once; records every URL. */
  function provider(answer) {
    const urls = [];
    let n = 0;
    const http = {
      post: async (url, items) => { urls.push(url); return { data: { status_code: 20000, cost: 0.002 * items.length, tasks: items.map((it) => ({ id: `dfs-${++n}`, status_code: 20100, cost: 0.002, data: { tag: it.tag } })) } }; },
      get: async (url) => {
        urls.push(url);
        if (url.endsWith('/tasks_ready')) return { data: { status_code: 20000, tasks: [{ result: Array.from({ length: n }, (_, i) => ({ id: `dfs-${i + 1}`, tag: null })) }] } };
        if (url.includes('/task_get/advanced/')) throw new Error('task_get/advanced must not be called for rank checks');
        const id = url.split('/').pop();
        return { data: { status_code: 20000, tasks: [{ ...answer(), id }] } };
      },
    };
    return { http, urls };
  }
  const fastCfg = () => ({ ...readStandardConfig({}), workerPollMs: 10, awaitPollMs: 10, waitMs: 4000, pollBaseMs: 1, pollMaxMs: 10, directPollAfterMs: 5, directPollMaxMs: 20, retryBaseMs: 40, retryMaxMs: 200 });
  /** Runs worker ticks until the promise settles. */
  async function driveUntil(service, promise) {
    let done = false;
    promise.then(() => { done = true; }, () => { done = true; });
    for (let i = 0; i < 300 && !done; i++) {
      await mongoose.connection.collection('serpstandardcontrols').updateOne({ _id: 'poller' }, { $set: { nextPollAt: null } }).catch(() => {});
      await service.tick();
      await new Promise((r) => setTimeout(r, 10));
    }
    return promise;
  }

  test('a scheduled (background) scan posts task_post, then reads tasks_ready and task_get/regular/{id}; never Live', async (t) => {
    if (!mongoAvailable) return t.skip('MongoDB not reachable');
    const p = provider(() => regularTask({ items: regItems(20, { 5: SITE }) }));
    const service = createStandardService({ client: createStandardClient({ http: p.http }), config: fastCfg });
    __setStandardServiceForTests(service);
    const live = mock.method(axios, 'post', async () => { throw new Error('Live must not be called'); });
    const data = await driveUntil(service, DataForSeoService.getSerpOrganic(KW, 2356, 'en', { device: 'desktop', context: { trigger: 'background' } }));
    assert.equal(live.mock.callCount(), 0);
    assert.ok(p.urls.includes('https://api.dataforseo.com/v3/serp/google/organic/task_post'));
    assert.ok(p.urls.some((u) => /\/task_get\/regular\/dfs-1$/.test(u)), p.urls.join(' '));
    assert.equal(data.dfsScanParams.method, 'standard');
    const r = buildDeviceResult({ device: 'desktop', serpData: data, serpError: null, attempts: 1, serpMeta: data.dfsSerpMeta, scanned_at: new Date() }, SITE);
    assert.equal(r.best_rank, 5);
    assert.equal(r.ranking_urls[0].url, `https://${SITE}/p5`);
  });

  test('opt-in (DATAFORSEO_SERP_STEPDOWN_STANDARD=true): a Live Rescan that fails (40101) on every Live step falls back to the queue via task_get/regular', async (t) => {
    if (!mongoAvailable) return t.skip('MongoDB not reachable');
    process.env.DATAFORSEO_SERP_STEPDOWN_STANDARD = 'true'; // off by default since 2026-12-04 (one Live call per keyword)
    process.env.DATAFORSEO_RETRY_BASE_DELAY_MS = '1';
    process.env.DATAFORSEO_SERP_STANDARD_WORKER_EMBEDDED = 'false'; // "a worker runs elsewhere": the Standard step is part of the plan
    process.env.DATAFORSEO_SERP_STEPDOWN_STANDARD_WAIT_MS = '4000';
    const p = provider(() => regularTask({ items: regItems(10, { 3: SITE }), depth: 10 }));
    const service = createStandardService({ client: createStandardClient({ http: p.http }), config: fastCfg });
    __setStandardServiceForTests(service);
    const live = mock.method(axios, 'post', async () => envelope(regularTask({ code: 40101, items: null })));
    // A different keyword: the previous test's completed task for KW would be REUSED (no second purchase, no new task_get).
    const data = await driveUntil(service, DataForSeoService.getSerpOrganic('cataract surgery price', 2356, 'en', { device: 'desktop', context: { trigger: 'manual_rescan' } }));
    assert.ok(live.mock.callCount() >= 1);
    assert.ok(live.mock.calls.every((c) => c.arguments[0] === LIVE_REGULAR));
    assert.ok(p.urls.some((u) => /\/task_get\/regular\//.test(u)), p.urls.join(' '));
    assert.equal(data.dfsScanParams.method, 'standard');
    const r = buildDeviceResult({ device: 'desktop', serpData: data, serpError: null, attempts: 1, serpMeta: data.dfsSerpMeta, scanned_at: new Date() }, SITE);
    assert.equal(r.best_rank, 3);
  });

  test('persistence: a Regular answer that cannot show the local pack keeps the stored maps_rank; the organic rank + URL are stored', async (t) => {
    if (!mongoAvailable) return t.skip('MongoDB not reachable');
    assert.equal(mongoose.connection.db.databaseName, DB);
    const projectId = new mongoose.Types.ObjectId(), userId = new mongoose.Types.ObjectId();
    await saveCanonicalRanking({ projectId, userId, domain: SITE, location: 'Nashik', locationCode: 2356, country: 'IN', language: 'en', seoScope: 'local', scanSource: 'onboarding',
      keywords: [{ keyword: KW, ranking_urls: [{ rank: 9, url: `https://${SITE}/old`, type: 'internal_page' }], maps_rank: 2, scan_error: null, attempts: 1, scanned_at: new Date(Date.now() - 3_600_000) }] });
    const data = envelope(regularTask({ items: regItems(20, { 4: SITE }), itemTypes: ['local_pack', 'organic'] })).data;
    const d = buildDeviceResult({ device: 'desktop', serpData: data, serpError: null, attempts: 1, serpMeta: null, scanned_at: new Date() }, SITE);
    await mergeSingleKeywordRescan({ projectId, userId, domain: SITE, scanSource: 'manual_rescan',
      keywordResult: { keyword: KW, ranking_urls: d.ranking_urls, maps_rank: null, maps_listing: null, maps_rank_unknown: true, scan_error: null, attempts: 1, scanned_at: d.scanned_at, scan_params: { method: 'live_regular', depth: 100, configured_depth: 100, location_mode: 'code', step: 1, attempts: 1, cost: 0.002 } } });
    const kw = (await SeoRankingCurrent.findOne({ project_id: projectId }).lean()).keywords[0];
    assert.equal(kw.current_rank, 4);
    assert.equal(kw.ranking_urls[0].url, `https://${SITE}/p4`);
    assert.equal(kw.maps_rank, 2, 'Maps position kept: the Regular answer could not show the local pack');
    assert.equal(kw.desktop_scan.scan_params.method, 'live_regular');

    // Without the flag (the local pack WAS observable and the site was not in it) the old behaviour stands: cleared.
    await mergeSingleKeywordRescan({ projectId, userId, domain: SITE, scanSource: 'manual_rescan',
      keywordResult: { keyword: KW, ranking_urls: d.ranking_urls, maps_rank: null, maps_listing: null, scan_error: null, attempts: 1, scanned_at: new Date() } });
    assert.equal((await SeoRankingCurrent.findOne({ project_id: projectId }).lean()).keywords[0].maps_rank, null);
  });
});
