import '../../../../testing/testDbGuard.js'; // refuses odito_dev / remote MongoDB in tests (must stay first)
import { describe, test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import dotenv from 'dotenv';
import mongoose from 'mongoose';
import express from 'express';

dotenv.config();
delete process.env.SEO_DB_FIRST_READS;
process.env.DATAFORSEO_LOGIN = 'test-login';
process.env.DATAFORSEO_PASSWORD = 'test-password';

import User from '../../../user/model/User.js';
import SeoProject from '../../../app_user/model/SeoProject.js';
import { signAuthToken } from '../../../user/service/tokenService.js';
import DataForSeoCacheEntry from '../../shared/DataForSeoCacheEntry.js';
import { __resetInFlightForTests } from '../../shared/apiCache.js';
import SeoSnapshot from '../model/SeoSnapshot.js';
import SeoScanRun from '../model/SeoScanRun.js';
import SeoKeywordRanking from '../model/SeoKeywordRanking.js';
import SeoBacklink from '../model/SeoBacklink.js';
import SeoReferringDomain from '../model/SeoReferringDomain.js';
import SeoProviderRequest from '../model/SeoProviderRequest.js';
import domainOverviewRoutes from '../../domain_overview/routes/domainOverviewRoutes.js';
import seoScanRoutes from '../routes/seoScanRoutes.js';
import { __setTransportForTests } from '../../domain_overview/provider/domainOverviewProvider.js';
import { SECTION_NAMES } from '../../domain_overview/config.js';
import { createScanWorker } from '../worker/seoScanWorker.js';
import { envelope, historyResult, historyItem, rankOverviewResult, competitorsResult, competitorItem, rankedKeywordItem } from '../../domain_overview/tests/fixtures.js';

/**
 * Report pages through the REAL routers, queue, lock, worker and a REAL MongoDB (skipped when unreachable). Only the provider transport is
 * replaced - for EVERY section - and every call is counted: an endpoint nobody stubbed throws, so no test can buy anything.
 */

const MARK = `seo-page-${Date.now()}`;
let mongoAvailable = false;
let server; let baseUrl; let calls; let seq = 0;
let userA; let userB; let tokenA; let tokenB; let project; let domain;
let workers = [];

const KW_TOTAL = 120;
const STUBS = {
  'rank-overview': () => envelope(rankOverviewResult()),
  'history': () => envelope(historyResult([historyItem(2026, 10, 1000, 100)]), { cost: 0.13 }),
  'competitors': (body) => envelope(competitorsResult([competitorItem(body.target), competitorItem('rival.com')])),
  'ranked-keywords': (body) => {
    const start = body.offset ?? 0;
    const count = Math.max(0, Math.min(body.limit, KW_TOTAL - start));
    const items = Array.from({ length: count }, (_, i) => rankedKeywordItem({
      keyword_data: { keyword: `Keyword ${start + i}`, keyword_info: { search_volume: 100 + i, cpc: 1 }, keyword_properties: { keyword_difficulty: i % 100 }, search_intent_info: { main_intent: 'informational' }, serp_info: { serp_item_types: ['organic'] } },
      ranked_serp_element: { last_updated_time: '2026-11-01 00:00:00 +00:00', serp_item: { type: 'organic', rank_group: ((start + i) % 20) + 1, rank_absolute: ((start + i) % 20) + 1, etv: 500 - (start + i), relative_url: '/p/', url: `https://www.${domain}/p/`, rank_changes: { previous_rank_absolute: 9 } } },
    }));
    return envelope({ total_count: KW_TOTAL, items_count: count, items: count ? items : null, metrics: { organic: { count: KW_TOTAL, etv: 5000, pos_1: 5, pos_2_3: 6, pos_4_10: 7, is_new: 1, is_up: 2, is_down: 3 } } });
  },
};

before(async () => {
  const transport = {};
  for (const section of SECTION_NAMES) {
    transport[section] = async (body) => {
      calls.push({ section, body });
      if (!STUBS[section]) throw new Error(`UNSTUBBED provider call: ${section}`);
      return STUBS[section](body);
    };
  }
  __setTransportForTests(transport);
  try {
    await mongoose.connect(process.env.MONGO_URI, { serverSelectionTimeoutMS: 1500 });
    mongoAvailable = true;
  } catch { return; }
  await Promise.all([DataForSeoCacheEntry, SeoSnapshot, SeoScanRun, SeoKeywordRanking, SeoBacklink, SeoReferringDomain].map((m) => m.init()));
  const app = express();
  app.use(express.json());
  app.use('/api/projects', domainOverviewRoutes);
  app.use('/api/projects', seoScanRoutes);
  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}/api/projects`;
});

after(async () => {
  await Promise.all(workers.map((w) => w.stop({ timeoutMs: 3000 })));
  __setTransportForTests(null);
  if (mongoAvailable) {
    const re = new RegExp(MARK);
    await DataForSeoCacheEntry.deleteMany({ target: re });
    await SeoSnapshot.deleteMany({ domain: re });
    await SeoScanRun.deleteMany({ domain: re });
    for (const m of [SeoKeywordRanking, SeoBacklink, SeoReferringDomain]) await m.deleteMany({ domain: re });
    await SeoProviderRequest.deleteMany({ target: re });
    await SeoProject.deleteMany({ project_name: re });
    await User.deleteMany({ email: re });
    await mongoose.connection.close();
  }
  if (server) await new Promise((resolve) => server.close(resolve));
});

beforeEach(async () => {
  calls = [];
  __resetInFlightForTests();
  await Promise.all(workers.map((w) => w.stop({ timeoutMs: 3000 })));
  workers = [];
  if (!mongoAvailable) return;
  seq += 1;
  domain = `s${seq}-${MARK}.example.com`;
  userA = await User.create({ firstName: 'Ann', lastName: 'Owner', email: `a${seq}-${MARK}@example.com`, password: 'Passw0rd!long', roleId: 5 });
  userB = await User.create({ firstName: 'Bob', lastName: 'Other', email: `b${seq}-${MARK}@example.com`, password: 'Passw0rd!long', roleId: 5 });
  tokenA = signAuthToken(userA); tokenB = signAuthToken(userB);
  project = await SeoProject.create({ user_id: userA._id, project_name: `${MARK}-A${seq}`, main_url: `https://www.${domain}/`, seo_scope: 'local', keywords: ['k'], country: 'IN', language: 'en' });
});

async function call(path, { token = tokenA, method = 'GET', body } = {}) {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  let json = null;
  try { json = await res.json(); } catch { /* empty */ }
  return { status: res.status, json };
}
const status = (page, opts) => call(`/${project._id}/seo-data/status?page=${page}`, opts);
const refresh = (page, opts) => call(`/${project._id}/seo-data/refresh`, { method: 'POST', body: { page }, ...opts });
const compare = (range, parts = 'rank-overview') => call(`/${project._id}/seo-data/comparison?parts=${parts}&range=${range}`);
const snap = (daysAgo, organic, over = {}) => SeoSnapshot.create({ projectId: project._id, domain, datasetType: 'domain_overview', part: 'rank-overview', variant: '', market: { location: 'India', language: 'English' }, data: { organic }, capturedAt: new Date(Date.parse('2026-11-25T12:00:00Z') - daysAgo * 86_400_000), source: 'scan', ...over });
const section = (name, q = '') => call(`/${project._id}/domain-overview/${name}${q}`);
const startWorker = (id) => { const w = createScanWorker({ workerId: id, pollMs: 30, run: { retry: { attempts: 1, baseMs: 0 }, heartbeatMs: 500 } }); w.start(); workers.push(w); return w; };
const settle = async () => {
  for (let i = 0; i < 200; i += 1) {
    if (!(await SeoScanRun.exists({ projectId: project._id, status: { $in: ['queued', 'running'] } }))) return;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error('scan did not finish');
};
/** Makes everything collected so far `ms` older: the stored answers' deadlines AND the history of the scans that collected them (as real time would). */
async function ageEverything(ms) {
  const shift = (d) => new Date(new Date(d).getTime() - ms);
  for (const e of await DataForSeoCacheEntry.find({ target: domain }).lean()) {
    await DataForSeoCacheEntry.updateOne({ _id: e._id }, { $set: { fetchedAt: shift(e.fetchedAt), expiresAt: shift(e.expiresAt) } });
  }
  for (const r of await SeoScanRun.find({ projectId: project._id }).lean()) {
    await SeoScanRun.updateOne({ _id: r._id }, { $set: { createdAt: shift(r.createdAt), finishedAt: r.finishedAt ? shift(r.finishedAt) : null, datasets: r.datasets.map((d) => ({ ...d, finishedAt: d.finishedAt ? shift(d.finishedAt) : null, fetchedAt: d.fetchedAt ? shift(d.fetchedAt) : null })) } }, { timestamps: false });
  }
}
const scanCount = () => SeoScanRun.countDocuments({ projectId: project._id });

describe('report pages (real routers + worker + MongoDB, stubbed provider)', () => {
  test('viewing: every page, every section and every range is read-only - zero scans and zero provider calls, saved or not', async (t) => {
    if (!mongoAvailable) return t.skip('MongoDB not available');
    const { PAGE_NAMES } = await import('../config.js');
    for (let i = 0; i < 2; i += 1) {
      for (const page of PAGE_NAMES) assert.equal((await status(page)).status, 200, page);
      for (const s of ['rank-overview', 'history', 'ranked-keywords', 'competitors', 'backlinks']) assert.equal((await section(s)).json.data.missing, true, s);
      for (const r of ['7d', '30d', '90d', '12m']) assert.equal((await compare(r, 'rank-overview,backlinks')).json.data.parts['rank-overview'].latest, null, r);
    }
    startWorker('w1');
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(await scanCount(), 0);
    assert.equal(calls.length, 0);
    assert.equal(await SeoProviderRequest.countDocuments({ projectId: project._id }), 0);
  });

  test('the old "ensure on open" route no longer exists', async (t) => {
    if (!mongoAvailable) return t.skip('MongoDB not available');
    assert.equal((await call(`/${project._id}/seo-data/ensure`, { method: 'POST', body: { page: 'traffic' } })).status, 404);
    assert.equal(await scanCount(), 0);
  });

  test('explicit refresh: queues one scan, the worker collects it, the page then reads the saved data; out-of-date data stays readable', async (t) => {
    if (!mongoAvailable) return t.skip('MongoDB not available');
    const r = await refresh('traffic');
    assert.equal(r.status, 202);
    assert.equal(calls.length, 0, 'the request itself buys nothing');
    assert.equal((await refresh('traffic')).json.data.joined, true);
    assert.equal(await scanCount(), 1);
    startWorker('w1'); await settle();
    assert.deepEqual(calls.map((c) => c.section).sort(), ['history', 'rank-overview']);
    await ageEverything(200 * 86_400_000);
    const s = (await status('traffic')).json.data;
    assert.equal(s.state, 'stale');
    assert.equal(s.hasData, true);
    const read = (await section('rank-overview')).json.data;
    assert.equal(read.stale, true);
    assert.ok(read.result);
    await status('traffic');
    assert.equal(await scanCount(), 1);
    assert.equal(calls.length, 2);
  });

  test('a saved history stays visible after the month window has moved on, with its own dates', async (t) => {
    if (!mongoAvailable) return t.skip('MongoDB not available');
    await DataForSeoCacheEntry.create({
      key: `labs/historical_rank_overview/v2|${domain}|india|english|2020-01-01..2021-01-01`, endpoint: 'labs/historical_rank_overview/v2', target: domain, location: 'India', language: 'English',
      variant: '2020-01-01..2021-01-01', payload: { items: [{ year: 2021, month: 1, etv: 5 }] }, fetchedAt: new Date('2021-01-05'), expiresAt: new Date('2021-01-12'),
    });
    for (const q of ['', '?months=6', '?months=24']) {
      const out = (await section('history', q)).json.data;
      assert.equal(out.missing, false, q);
      assert.equal(out.stale, true, q);
      assert.equal(out.range.date_to, '2021-01-01', q);
      assert.equal(out.result.items[0].etv, 5, q);
    }
    assert.equal(calls.length, 0);
  });

  test('changing the exclude list keeps the saved competitors, without the newly excluded domain', async (t) => {
    if (!mongoAvailable) return t.skip('MongoDB not available');
    await refresh('competitors'); startWorker('w1'); await settle();
    const before = (await section('competitors')).json.data.result;
    assert.ok(before.items.some((i) => i.domain === 'rival.com'));
    const bought = calls.length;
    await SeoProject.updateOne({ _id: project._id }, { $set: { excluded_competitors: ['rival.com'] } });
    const out = (await section('competitors')).json.data;
    assert.equal(out.missing, false);
    assert.ok(!out.result.items.some((i) => i.domain === 'rival.com'));
    assert.equal(out.result.totalCount, before.totalCount - 1);
    assert.equal(calls.length, bought);
  });

  test('comparison: the closest snapshot AT OR BEFORE the comparison day; none that old = no baseline', async (t) => {
    if (!mongoAvailable) return t.skip('MongoDB not available');
    await snap(0, { etv: 100, count: 10 });
    await snap(5, { etv: 90, count: 9 });
    await snap(9, { etv: 80, count: 8 });
    await snap(12, { etv: 70, count: 7 });
    const week = (await compare('7d')).json.data.parts['rank-overview'];
    assert.equal(week.baseline.values.etv, 80, 'not the 5-day-old one, not the 12-day-old one');
    assert.equal(week.comparisonDate.slice(0, 10), '2026-11-18');
    assert.deepEqual(week.series.map((p) => p.values.etv), [80, 90, 100], 'from the baseline to now');
    const month = (await compare('30d')).json.data.parts['rank-overview'];
    assert.equal(month.baseline, null);
    assert.deepEqual(month.series.map((p) => p.values.etv), [70, 80, 90, 100], 'the points inside the window');
    assert.equal((await compare('12m')).json.data.parts['rank-overview'].baseline, null);
  });

  test('comparison: same calendar day counts, whatever the time of day; several scans in a day are one point', async (t) => {
    if (!mongoAvailable) return t.skip('MongoDB not available');
    await snap(0, { etv: 100 });
    await snap(7, { etv: 60 }, { capturedAt: new Date('2026-11-18T18:30:00Z') });
    await snap(3, { etv: 70 }, { capturedAt: new Date('2026-11-22T08:00:00Z') });
    await snap(3, { etv: 75 }, { capturedAt: new Date('2026-11-22T20:00:00Z') });
    const week = (await compare('7d')).json.data.parts['rank-overview'];
    assert.equal(week.baseline.values.etv, 60);
    assert.deepEqual(week.series.map((p) => p.values.etv), [60, 75, 100]);
  });

  test('comparison: another market, website or project is never the baseline; an old shape gives no figure, not zero', async (t) => {
    if (!mongoAvailable) return t.skip('MongoDB not available');
    await snap(0, { etv: 100, count: 10 });
    await snap(8, { etv: 1 }, { market: { location: 'United States', language: 'English' } });
    await snap(8, { etv: 2 }, { domain: `old-${domain}` });
    await snap(8, { etv: 3 }, { projectId: new mongoose.Types.ObjectId() });
    assert.equal((await compare('7d')).json.data.parts['rank-overview'].baseline, null);
    await snap(10, { count: 8 });
    const week = (await compare('7d')).json.data.parts['rank-overview'];
    assert.equal(week.baseline.values.count, 8);
    assert.equal('etv' in week.baseline.values, false);
  });

  test('input and access: unknown page / range / part are 400, another user is refused, no token is 401', async (t) => {
    if (!mongoAvailable) return t.skip('MongoDB not available');
    assert.equal((await status('nope')).status, 400);
    assert.equal((await compare('8d')).status, 400);
    assert.equal((await compare('7d', 'secret')).status, 400);
    assert.equal((await compare('7d', '')).status, 400);
    const denied = await status('traffic', { token: tokenB });
    assert.ok([403, 404].includes(denied.status));
    assert.equal((await refresh('traffic', { token: tokenB })).status, denied.status);
    assert.equal((await status('traffic', { token: null })).status, 401);
    assert.equal(await scanCount(), 0);
  });

  test('twelve months is a calendar year, including 29 February', async () => {
    const { comparisonDateOf } = await import('../service/reportComparisonService.js');
    assert.equal(comparisonDateOf(new Date('2028-02-29T10:00:00Z'), '12m').toISOString().slice(0, 10), '2027-02-28');
    assert.equal(comparisonDateOf(new Date('2026-11-25T10:00:00Z'), '12m').toISOString().slice(0, 10), '2025-11-25');
    assert.equal(comparisonDateOf(new Date('2026-03-01T10:00:00Z'), '30d').toISOString().slice(0, 10), '2026-01-30');
  });
});
