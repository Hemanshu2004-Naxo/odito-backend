import { describe, test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { describePage, refreshPage, attemptsOf, assertPage, collectOnCreate } from '../service/pageDataService.js';
import { startScan } from '../service/seoScanService.js';
import { lastErrorOf } from '../service/freshnessService.js';
import { freshMsOf, freshnessPolicy } from '../service/freshnessPolicy.js';
import { createScanWorker } from '../worker/seoScanWorker.js';
import { PAGE_DATASETS, PAGE_NAMES, DATASETS, MANUAL_REFRESH_COOLDOWN_MS } from '../config.js';

/**
 * A report page's saved data, against a small simulated world: an in-memory scan queue with the same atomic contract as the MongoDB one, and a fake
 * "stored data + provider". Every provider purchase is counted, so the rules can be asserted exactly:
 *   viewing a page (any state) -> 0 scans, 0 purchases; an explicit refresh -> one coordinated scan, joined while it runs.
 */

const HOUR = 3_600_000;
const MIN = 60_000;

function memoryRunStore() {
  const runs = new Map();
  let seq = 0;
  const activeFor = (projectId) => [...runs.values()].find((r) => String(r.projectId) === String(projectId) && r.lockKey);
  const clone = (r) => structuredClone(r);
  return {
    runs,
    async tryAcquire(doc) {
      await Promise.resolve();
      if (activeFor(doc.projectId)) return null;
      seq += 1;
      const run = clone({ ...doc, _id: `run${seq}`, status: 'queued', lockKey: String(doc.projectId), createdAt: new Date(clock.getTime() + seq), datasetsCompleted: 0, datasetsFailed: 0, providerRequestsCount: 0, reportedCost: 0 });
      runs.set(run._id, run);
      return clone(run);
    },
    async findActive(projectId) { const r = activeFor(projectId); return r ? clone(r) : null; },
    async claimNext({ workerId, now, leaseMs }) {
      await Promise.resolve();
      const due = [...runs.values()].filter((r) => r.lockKey && ((r.status === 'queued' && (!r.nextAttemptAt || r.nextAttemptAt <= now)) || (r.status === 'running' && r.leaseUntil < now))).sort((a, b) => a.createdAt - b.createdAt)[0];
      if (!due) return null;
      Object.assign(due, { status: 'running', workerId, leaseUntil: new Date(now.getTime() + leaseMs), startedAt: due.startedAt ?? now, attempts: (due.attempts ?? 0) + 1 });
      due.datasets.forEach((d) => { if (d.status === 'running') d.status = 'pending'; });
      return clone(due);
    },
    async heartbeat(id, workerId, leaseUntil) { const r = runs.get(id); if (!r?.lockKey || r.workerId !== workerId || r.status !== 'running') return false; r.leaseUntil = leaseUntil; return true; },
    async requeue(id, workerId, { nextAttemptAt }) { const r = runs.get(id); if (!r || r.workerId !== workerId || r.status !== 'running') return false; Object.assign(r, { status: 'queued', nextAttemptAt, leaseUntil: null }); delete r.workerId; return true; },
    async updateDataset(id, dsId, patch, inc = {}) { const r = runs.get(id); Object.assign(r.datasets.find((d) => d.id === dsId), patch); for (const [k, v] of Object.entries(inc)) r[k] = (r[k] ?? 0) + v; },
    async finish(id, { status, error, now }) { const r = runs.get(id); Object.assign(r, { status, error, finishedAt: now, leaseUntil: null }); delete r.lockKey; delete r.workerId; return clone(r); },
    async get(projectId, id) { const r = runs.get(id); return r && String(r.projectId) === String(projectId) ? clone(r) : null; },
    async getById(id) { const r = runs.get(id); return r ? clone(r) : null; },
    async list(projectId, limit = 10) { return [...runs.values()].filter((r) => String(r.projectId) === String(projectId)).sort((a, b) => b.createdAt - a.createdAt).slice(0, limit).map(clone); },
  };
}

const project = { _id: 'p1', main_url: 'https://www.example.com', country: 'IN', language: 'en' };
const other = { _id: 'p2', main_url: 'https://other.com', country: 'IN', language: 'en' };
let store; let clock; let stored; let purchases; let behaviour;

/** The simulated provider + database: `stored` maps `${projectId}:${datasetId}` -> fetchedAt of the stored answer. */
const worldKey = (projectId, id) => `${projectId}:${id}`;
const sectionToIds = (section) => Object.entries(DATASETS).filter(([, d]) => d.section === section && !d.collector).map(([id]) => id);

/** Stand-in for getDomainOverviewSection: a read-only call never buys; a purchase writes the stored answer unless the provider fails. */
const fakeFetch = async ({ project: p, section, providerAllowed, query, refresh }) => {
  if (providerAllowed === false) return { section, missing: false, result: section === 'tp-counts' ? { errors: behaviour.errors ?? 0 } : { ok: true }, cached: true };
  // Which dataset this request stands for: the scan passes the dataset's own section (+ params); match by section (datasets sharing a section are bought separately).
  purchases.push({ project: p._id, section, refresh: Boolean(refresh), variant: query?.variant ?? '' });
  await new Promise((r) => setTimeout(r, 1));
  const failure = behaviour.failWith?.(section);
  if (failure) throw Object.assign(new Error('provider'), { code: failure });
  for (const id of sectionToIds(section)) stored.set(worldKey(p._id, id), new Date(clock));
  return { section, result: section === 'tp-counts' ? { errors: behaviour.errors ?? 0 } : { ok: true }, cached: false, cost: 0.01, fetchedAt: new Date(clock) };
};

/** getDatasetFreshness, but over the simulated world (same shape; fresh/stale from the dataset's own policy). */
const describe_ = async ({ project: p, ids, runs, now }) => ({
  datasets: ids.map((id) => {
    const at = stored.get(worldKey(p._id, id)) ?? null;
    const state = !at ? 'missing' : now.getTime() - at.getTime() >= freshMsOf(id) ? 'stale' : 'fresh';
    return { id, section: DATASETS[id].section, kind: 'section', state, lastSuccessfulAt: at, rows: null, truncated: null, lastError: lastErrorOf(id, runs, at) };
  }),
});

const deps = (over = {}) => ({ store, describe: describe_, canBuy: () => true, start: (input) => startScan(input, { store, now: () => clock }), ...over });
const view = (page, p = project, over = {}) => describePage({ project: p, userId: 'u1', page, now: clock }, deps(over));
const refresh = (page = 'traffic', over = {}) => refreshPage({ project, userId: 'u1', page, now: clock }, deps(over));
const makeWorker = (over = {}) => createScanWorker({ store, loadProject: async (id) => (id === 'p2' ? other : project), pollMs: 10, now: () => clock, run: { fetchSection: fakeFetch, retry: { attempts: 1, baseMs: 0 }, sleep: async () => {}, heartbeatMs: 10_000, ...over } });
const drain = async (w = makeWorker()) => { await w.drain(); };
const advance = (ms) => { clock = new Date(clock.getTime() + ms); };
const storeAt = (id, at) => stored.set(worldKey('p1', id), at);
const storePage = (page, at = new Date(clock)) => PAGE_DATASETS[page].forEach((id) => storeAt(id, at));

beforeEach(() => { store = memoryRunStore(); clock = new Date('2026-11-05T10:00:00Z'); stored = new Map(); purchases = []; behaviour = {}; });

describe('page requirements', () => {
  test('every page lists known datasets, once each, and the freshness policy covers all of them', () => {
    assert.deepEqual([...PAGE_NAMES].sort(), ['anchors', 'backlinks', 'competitors', 'domain-overview', 'offpage-overview', 'organic-keywords', 'referring-domains', 'top-pages', 'traffic']);
    for (const [page, ids] of Object.entries(PAGE_DATASETS)) {
      assert.equal(new Set(ids).size, ids.length, page);
      for (const id of ids) assert.ok(DATASETS[id], `${page}: ${id}`);
    }
    const policy = freshnessPolicy();
    for (const id of Object.keys(DATASETS)) assert.ok(policy[id] > 0, id);
    assert.throws(() => assertPage('nope'), { field: 'page' });
    assert.throws(() => assertPage(undefined), { field: 'page' });
  });
});

describe('viewing a report only reads', () => {
  test('nothing saved: every page reports "missing" and queues nothing', async () => {
    for (const page of PAGE_NAMES) {
      const out = await view(page);
      assert.equal(out.state, 'missing', page);
      assert.equal(out.activity, 'idle', page);
      assert.equal(out.hasData, false, page);
      assert.equal(out.lastUpdatedAt, null, page);
    }
    assert.equal(store.runs.size, 0);
    assert.equal(purchases.length, 0);
  });

  test('out-of-date data of any age: described with its real date, nothing queued, however often it is opened', async () => {
    const at = new Date(clock.getTime() - 90 * 24 * HOUR);
    for (const page of PAGE_NAMES) storePage(page, at);
    for (let i = 0; i < 5; i += 1) {
      for (const page of PAGE_NAMES) {
        const out = await view(page);
        assert.equal(out.state, 'stale', page);
        assert.equal(out.hasData, true, page);
        assert.deepEqual(new Date(out.lastUpdatedAt), at, page);
      }
    }
    assert.equal(store.runs.size, 0);
    assert.equal(purchases.length, 0);
  });

  test('many simultaneous opens create no scan', async () => {
    await Promise.all(Array.from({ length: 30 }, () => view('domain-overview')));
    assert.equal(store.runs.size, 0);
  });

  test('the date shown is the OLDEST collection among the datasets of the page', async () => {
    storeAt('rank-overview', new Date(clock.getTime() - 3 * HOUR));
    storeAt('history', new Date(clock.getTime() - 40 * HOUR));
    const out = await view('traffic');
    assert.deepEqual(new Date(out.lastUpdatedAt), new Date(clock.getTime() - 40 * HOUR));
    assert.deepEqual(new Date(out.newestAt), new Date(clock.getTime() - 3 * HOUR));
  });

  test('a running scan is reported on the pages it covers and not on the others', async () => {
    await refresh('traffic');
    assert.equal((await view('traffic')).activity, 'queued');
    assert.equal((await view('offpage-overview')).activity, 'idle');
    assert.equal(store.runs.size, 1);
  });

  test('a failed collection keeps the saved data and is reported until a later success', async () => {
    const at = new Date(clock.getTime() - 10 * 24 * HOUR);
    storePage('traffic', at);
    behaviour.failWith = () => 'PROVIDER_REQUEST_REJECTED';
    await refresh('traffic'); await drain();
    const out = await view('traffic');
    assert.equal(out.hasData, true);
    assert.equal(out.lastError.code, 'PROVIDER_REQUEST_REJECTED');
    assert.equal(store.runs.size, 1, 'viewing the failure does not retry it');
    behaviour.failWith = null; advance(MIN);
    assert.equal((await refresh('traffic')).accepted, true, 'the user may retry at once');
    await drain();
    assert.equal((await view('traffic')).lastError, null);
  });

  test('a dataset the scan skipped on purpose (no error pages) is "not needed", not missing', async () => {
    behaviour.errors = 0;
    await startScan({ project, userId: 'u1', scope: 'dataset', datasets: ['tp-fix-first'], triggerType: 'manual' }, { store, now: () => clock });
    await drain();
    assert.equal(attemptsOf('tp-fix-first', await store.list('p1'))[0].status, 'skipped');
    const out = await view('domain-overview');
    assert.equal(out.datasets.find((d) => d.id === 'tp-fix-first').action, 'not_needed');
  });

  test('a scan that ended without running a dataset counts as a failed attempt', async () => {
    const q = await startScan({ project, userId: 'u1', scope: 'dataset', datasets: ['history'], triggerType: 'manual' }, { store, now: () => clock });
    await store.finish(q.run._id, { status: 'failed', error: { code: 'SCAN_ATTEMPTS_EXHAUSTED' }, now: clock });
    const attempts = attemptsOf('history', await store.list('p1'));
    assert.equal(attempts[0].status, 'failed');
    assert.equal(attempts[0].errorCode, 'SCAN_ATTEMPTS_EXHAUSTED');
  });
});

describe('explicit refresh', () => {
  test('collects what is missing or out of date, in one scan, and buys nothing on the request', async () => {
    storeAt('rank-overview', new Date(clock)); // fresh
    const out = await refresh('traffic');
    assert.equal(out.accepted, true);
    const run = store.runs.get(out.scan.id);
    assert.equal(run.force, false);
    assert.equal(run.triggerType, 'manual');
    assert.deepEqual(run.datasets.map((d) => d.id), ['history']);
    assert.equal(purchases.length, 0);
    await drain();
    assert.deepEqual(purchases.map((p) => p.section), ['history']);
  });

  test('a running scan of the same page is joined, never duplicated', async () => {
    const first = await refresh('traffic');
    const again = await Promise.all([refresh('traffic'), refresh('traffic')]);
    for (const r of again) { assert.equal(r.accepted, true); assert.equal(r.joined, true); assert.equal(r.scan.id, first.scan.id); }
    assert.equal(store.runs.size, 1);
    await drain();
    assert.equal(purchases.length, 2, 'rank-overview and history, once each');
  });

  test('simultaneous first refreshes create ONE scan', async () => {
    const out = await Promise.all(Array.from({ length: 12 }, () => refresh('domain-overview')));
    assert.equal(store.runs.size, 1);
    assert.ok(out.every((r) => r.accepted));
  });

  test('a scan collecting a page that shares a dataset is joined; one that shares none is reported', async () => {
    await refresh('offpage-overview');
    assert.equal((await refresh('backlinks')).joined, true, 'both need the backlink summary');
    const out = await refresh('traffic');
    assert.equal(out.accepted, false);
    assert.equal(out.reason, 'SCAN_IN_PROGRESS');
    assert.equal(store.runs.size, 1);
  });

  test('refreshing data that is all still fresh is limited to one per window; missing data on another page is not', async () => {
    storePage('traffic');
    const forced = await refresh('traffic');
    assert.equal(store.runs.get(forced.scan.id).force, true);
    await drain();
    storePage('traffic');
    const limited = await refresh('traffic');
    assert.equal(limited.reason, 'COOLDOWN');
    assert.ok(limited.retryAt > clock);
    assert.equal((await refresh('offpage-overview')).accepted, true, 'nothing saved there yet: collecting it is not a re-buy');
    await drain();
    advance(MANUAL_REFRESH_COOLDOWN_MS + 1000);
    storePage('traffic');
    assert.equal((await refresh('traffic')).accepted, true);
  });

  test('not configured: refused, nothing queued', async () => {
    const out = await refresh('traffic', { canBuy: () => false });
    assert.equal(out.accepted, false);
    assert.equal(out.reason, 'UNAVAILABLE');
    assert.equal(store.runs.size, 0);
  });

  test('another project has its own scan (the lock is per project)', async () => {
    await refresh('traffic');
    const out = await refreshPage({ project: other, userId: 'u1', page: 'traffic', now: clock }, deps());
    assert.equal(out.accepted, true);
    assert.equal(store.runs.size, 2);
  });
});

describe('collection when a project is created', () => {
  const ON = { enabled: true, page: 'domain-overview' };
  const create = (over = {}, p = project) => collectOnCreate({ project: p, userId: 'u1', now: clock }, deps({ config: ON, ...over }));

  test('queues ONE automatic scan of exactly the Domain Overview datasets, buys nothing on the request, never forced', async () => {
    const out = await create();
    assert.equal(out.accepted, true);
    const run = store.runs.get(out.scan.id);
    assert.equal(run.triggerType, 'auto');
    assert.equal(run.force, false);
    assert.deepEqual(run.datasets.map((d) => d.id).sort(), [...PAGE_DATASETS['domain-overview']].sort());
    assert.equal(purchases.length, 0);
    await drain();
    assert.equal(purchases.length, PAGE_DATASETS['domain-overview'].length - 1, 'tp-fix-first is skipped when there are no error pages');
    const page = await view('domain-overview');
    assert.equal(page.state, 'fresh');
    assert.equal(page.hasData, true);
  });

  test('the page shows it as collecting while it is queued', async () => {
    await create();
    const page = await view('domain-overview');
    assert.equal(page.activity, 'queued');
    assert.ok(page.scan);
    assert.equal(page.hasData, false);
  });

  test('"Collect data" clicked while it runs joins it: every dataset is bought once', async () => {
    const auto = await create();
    const clicks = await Promise.all([refresh('domain-overview'), refresh('domain-overview')]);
    for (const c of clicks) { assert.equal(c.accepted, true); assert.equal(c.joined, true); assert.equal(c.scan.id, auto.scan.id); }
    assert.equal(store.runs.size, 1);
    await drain();
    const bought = purchases.map((p) => p.section);
    assert.equal(new Set(bought.map((s, i) => `${s}:${purchases[i].variant}`)).size, bought.length, 'no section bought twice');
  });

  test('a replayed create is idempotent: one scan while it runs, nothing new once the data is fresh', async () => {
    const results = await Promise.all([create(), create(), create()]);
    assert.equal(store.runs.size, 1);
    assert.equal(results.filter((r) => r.accepted && !r.joined).length, 1);
    await drain();
    const after = await create();
    assert.equal(after.accepted, false);
    assert.equal(after.reason, 'UP_TO_DATE');
    assert.equal(store.runs.size, 1);
  });

  test('a domain whose data is already saved and fresh costs nothing; only what is missing is queued', async () => {
    storePage('domain-overview');
    assert.equal((await create()).reason, 'UP_TO_DATE');
    stored.delete(worldKey('p1', 'history'));
    const out = await create();
    assert.deepEqual(store.runs.get(out.scan.id).datasets.map((d) => d.id), ['history']);
  });

  test('leaves a running scan alone', async () => {
    await refresh('offpage-overview');
    const out = await create();
    assert.equal(out.accepted, false);
    assert.equal(out.reason, 'SCAN_IN_PROGRESS');
    assert.equal(store.runs.size, 1);
  });

  test('switched off or not configured: nothing queued', async () => {
    assert.equal((await create({ config: { ...ON, enabled: false } })).reason, 'DISABLED');
    assert.equal((await create({ canBuy: () => false })).reason, 'UNAVAILABLE');
    assert.equal(store.runs.size, 0);
  });
});
