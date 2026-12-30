import '../../../testing/testDbGuard.js'; // refuses odito_dev / remote MongoDB in tests (must stay first)
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import { addProject, blockedConnections, closeDatabase, newId, openDatabase, startServer, tokenFor } from '../../../testing/routeTestKit.js';

/** Worker, store and routes on a real MongoDB (ROUTE_TEST_MONGO_URI, or the local server's own throwaway database). Google is a fake. */
process.env.GOOGLE_TOKEN_ENCRYPTION_KEY ||= 'a'.repeat(64);
const SITE = 'https://site.test/';
let owner; let other; let projectId; let server; let W; let S; let Url; let Scan; let Daily; let Property; let Store; let Failure; let collectUrls; let addUrls; let R;
const config = { workerEnabled: true, dailyLimit: 1900, perMinute: 6_000_000, concurrency: 3, maxSites: 3, sliceMs: 60_000, leaseMs: 60_000, maxUrls: 1000, maxSitemaps: 10, maxAttempts: 5, backoffBaseMs: 0 };
const answer = (over = {}) => ({ inspectionResultLink: 'https://search.google.com/x', indexStatusResult: { verdict: 'NEUTRAL', coverageState: 'Excluded by ‘noindex’ tag', robotsTxtState: 'ALLOWED', indexingState: 'BLOCKED_BY_META_TAG', pageFetchState: 'SUCCESSFUL', lastCrawlTime: '2026-12-01T00:00:00Z', referringUrls: ['https://site.test/'], ...over } });
const fakeGoogle = (reply = () => answer()) => { const calls = []; return { calls, inspect: async (url) => { calls.push(url); return reply(url, calls.length); } }; };
const collectOf = (...urls) => async (scope, { config: c }) => { const r = await addUrls(scope, urls, 'sitemap', { maxUrls: c.maxUrls }); return [{ source: 'sitemap', status: 'ok', found: r.found, kept: r.kept }]; };
const start = () => S.startScan({ projectId, userId: owner, siteUrl: SITE });
const scanDoc = () => Scan.findOne({ project_id: projectId }).lean();
const run = async (google, opts = {}) => W.runScan(await scanDoc(), { config: { ...config, ...opts.config }, google, collect: opts.collect ?? collectOf(`${SITE}a`, `${SITE}b`) });
const connect = (over = {}) => mongoose.connection.db.collection('googleconnections').insertOne({ user_id: owner, project_id: projectId, purpose: 'search_console', service_type: ['search_console'], status: 'active', search_console_site_url: SITE, refresh_token: 'never-shown-refresh', access_token: 'never-shown-access', google_email: 'a@b.c', google_name: 'A', ...over });

before(async () => {
  ({ owner, other } = await openDatabase({ owner: {}, other: {} }));
  W = await import('../worker/pageIndexingWorker.js');
  S = await import('../service/scanStore.js');
  Store = await import('../service/propertyStore.js');
  R = await import('../service/readService.js');
  ({ default: Url } = await import('../model/PageIndexUrl.js'));
  ({ default: Scan } = await import('../model/PageIndexScan.js'));
  ({ default: Daily } = await import('../model/PageIndexDaily.js'));
  ({ default: Property } = await import('../model/PageIndexProperty.js'));
  ({ GoogleFailure: Failure } = await import('../service/googleClient.js'));
  ({ collectUrls } = await import('../service/urlCollector.js'));
  ({ addUrls } = await import('../service/urlStore.js'));
  const { default: router } = await import('../routes/pageIndexingRoutes.js');
  server = await startServer({ '/api/projects': router });
  await Promise.all([Url, Scan, Daily, Property].map((m) => m.init()));
});
beforeEach(async () => {
  await Promise.all([Url, Scan, Daily, Property].map((m) => m.deleteMany({})));
  await mongoose.connection.db.collection('googleconnections').deleteMany({});
  projectId = await addProject(owner);
  await connect();
});
after(async () => { await server?.close(); await closeDatabase(); });

test('a scan collects, inspects every URL once, stores all fields and a daily count', async () => {
  await start();
  const google = fakeGoogle((url) => (url.endsWith('/a') ? answer() : answer({ verdict: 'PASS', coverageState: 'Submitted and indexed' })));
  assert.equal(await run(google), 'done');
  assert.deepEqual(google.calls.sort(), [`${SITE}a`, `${SITE}b`]);
  const a = await Url.findOne({ url: `${SITE}a` }).lean();
  assert.equal(a.reason, 'noindex');
  assert.deepEqual(a.referring_urls, ['https://site.test/']);
  assert.equal(a.raw.inspectionResultLink, 'https://search.google.com/x');
  assert.equal(a.last_crawl_time.toISOString(), '2026-12-01T00:00:00.000Z');
  const scan = await scanDoc();
  assert.equal(scan.status, 'completed');
  assert.deepEqual((await Daily.findOne({ project_id: projectId }).lean()).counts.sort((x, y) => x.key.localeCompare(y.key)), [{ key: 'indexed', count: 1 }, { key: 'noindex', count: 1 }]);
  assert.equal(await Store.usedToday(SITE), 2);
  assert.equal((await Property.findOne({ site_url: SITE }).lean()).lease_owner, null);
});

test('it stops at the daily limit and continues the next day without repeating a URL', async () => {
  await start();
  const urls = ['a', 'b', 'c', 'd', 'e'].map((x) => SITE + x);
  const google = fakeGoogle();
  assert.equal(await run(google, { config: { dailyLimit: 3 }, collect: collectOf(...urls) }), 'waiting_quota');
  assert.equal(google.calls.length, 3);
  assert.equal(await Store.usedToday(SITE), 3);
  assert.ok((await scanDoc()).resume_at > new Date());
  assert.equal((await S.dueScans()).length, 0);
  assert.equal((await S.dueScans(new Date(Date.now() + 26 * 3600_000))).length, 1);
  await Property.updateOne({ site_url: SITE }, { $set: { quota_day: '2000-01-01' } });
  await Scan.updateOne({ project_id: projectId }, { $set: { resume_at: new Date(0) } });
  let collectedAgain = false;
  assert.equal(await run(google, { config: { dailyLimit: 3 }, collect: async () => { collectedAgain = true; return []; } }), 'done');
  assert.equal(collectedAgain, false);
  assert.deepEqual([...google.calls].sort(), urls);
});

test('parallel reservations never pass the limit', async () => {
  await Store.acquireLease(SITE, 'x', 1000);
  const got = await Promise.all(Array.from({ length: 40 }, () => Store.reserveCall(SITE, 10)));
  assert.equal(got.filter(Boolean).length, 10);
});

test('two workers never work on the same site at once, and a dead worker loses the lease', async () => {
  await start();
  const google = fakeGoogle(async () => { await new Promise((r) => setTimeout(r, 60)); return answer(); });
  const outcomes = await Promise.all([run(google), run(google), run(google)]);
  assert.deepEqual(outcomes.sort(), ['busy', 'busy', 'done']);
  assert.equal(google.calls.length, 2);
  assert.equal(await Store.acquireLease(SITE, 'dead', 20), true);
  assert.equal(await Store.acquireLease(SITE, 'next', 20), false);
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(await Store.acquireLease(SITE, 'next', 20), true);
});

test('starting twice keeps one open scan', async () => {
  const results = await Promise.all([start(), start(), start()]);
  assert.equal(results.filter((r) => r.started).length, 1);
  assert.equal(await Scan.countDocuments({ project_id: projectId }), 1);
});

test('429 and 5xx are retried and every try counts against the quota', async () => {
  await start();
  const google = fakeGoogle((url, n) => { if (n === 1) throw new Failure('rate', 'HTTP_429', 'slow down'); if (n === 2) throw new Failure('transient', 'HTTP_503', 'down'); return answer(); });
  assert.equal(await run(google, { collect: collectOf(`${SITE}a`) }), 'done');
  assert.equal(google.calls.length, 3);
  assert.equal(await Store.usedToday(SITE), 3);
  assert.equal((await Url.findOne().lean()).last_error, null);
});

test('a failed call is not a page issue: the last answer stays and the error is kept apart', async () => {
  await start(); await run(fakeGoogle(), { collect: collectOf(`${SITE}a`) });
  await start(); await run(fakeGoogle(() => { throw new Failure('transient', 'HTTP_500', 'down'); }), { collect: collectOf(`${SITE}a`) });
  const doc = await Url.findOne().lean();
  assert.equal(doc.reason, 'noindex');
  assert.equal(doc.last_error.code, 'HTTP_500');
  const summary = await R.getSummary(projectId, SITE);
  assert.equal(summary.failedChecks, 1);
  assert.equal(summary.reasons[0].pages, 1);
});

test('a revoked Google grant pauses the scan until the owner reconnects', async () => {
  await start();
  const google = fakeGoogle(() => { throw new Failure('auth', 'TOKEN_REVOKED', 'Reconnect Google'); });
  assert.equal(await run(google), 'reconnect_google');
  assert.equal(google.calls.length <= config.concurrency, true);
  assert.equal(await Url.countDocuments({ last_attempt_at: { $ne: null } }), 0);
  assert.equal((await start()).started, false);
  assert.equal(await run(fakeGoogle()), 'done');
  assert.equal((await scanDoc()).status, 'completed');
});

test('uploaded and new URLs go first, then known issues, then the oldest checks', async () => {
  const old = (days) => new Date(Date.now() - days * 86400_000);
  const add = (name, over) => Url.create({ project_id: projectId, site_url: SITE, url: SITE + name, url_hash: name, sources: ['sitemap'], last_attempt_at: over.last_inspected_at, ...over });
  await add('indexed-new', { reason: 'indexed', last_inspected_at: old(1) });
  await add('indexed-old', { reason: 'indexed', last_inspected_at: old(9) });
  await add('issue', { reason: 'not_found', last_inspected_at: old(2) });
  await add('never', {});
  await add('csv', { sources: ['gsc_export'], reason: 'indexed', last_inspected_at: old(1) });
  await start();
  const google = fakeGoogle();
  await run(google, { config: { concurrency: 1 }, collect: async () => [] });
  assert.deepEqual(google.calls.map((u) => u.slice(SITE.length)), ['csv', 'never', 'issue', 'indexed-old', 'indexed-new']);
});

test('the sources are merged, one URL remembers all of them, and one broken source does not stop the rest', async () => {
  const db = mongoose.connection.db;
  await db.collection('seo_internal_links').insertOne({ projectId, url: `${SITE}a` });
  await db.collection('seo_audit_url_pool').insertOne({ project_id: projectId, url: `${SITE}gone`, status_code: 404, qualified: false });
  await db.collection('seo_page_data').insertOne({ projectId, url: `${SITE}a`, broken_links: [{ url: `${SITE}broken`, status_code: 404 }, { url: 'https://elsewhere.test/x' }] });
  const google = { submittedSitemaps: async () => [], async* searchPages() { yield [`${SITE}a`, `${SITE}a?x=1`]; } };
  const report = await collectUrls({ projectId, siteUrl: SITE, projectUrl: SITE }, { google, config, fetchImpl: async (u) => (u.endsWith('/sitemap.xml') ? { status: 200, body: `<urlset><url><loc>${SITE}a</loc></url></urlset>` } : { status: 404 }), wordPress: async () => { throw new Error('WordPress is down'); } });
  assert.deepEqual(report.map((r) => [r.source, r.status]), [['sitemap', 'ok'], ['crawler', 'ok'], ['search_analytics', 'ok'], ['wordpress', 'failed']]);
  assert.deepEqual((await Url.find().sort({ url: 1 }).lean()).map((u) => u.url), ['a', 'a?x=1', 'broken', 'gone'].map((x) => SITE + x));
  assert.deepEqual((await Url.findOne({ url: `${SITE}a` }).lean()).sources, ['sitemap', 'crawler', 'search_analytics']);
});

test('routes: login, ownership and input are checked on every one', async () => {
  const id = newId();
  const routes = [['POST', '/scan'], ['GET', '/progress'], ['GET', '/summary'], ['GET', '/urls?reason=noindex'], ['POST', `/urls/${id}/recheck`], ['PUT', `/urls/${id}/fixed`], ['POST', '/import'], ['GET', '/export']];
  for (const [method, path] of routes) {
    const url = `/api/projects/${projectId}/page-indexing${path}`;
    assert.equal((await server.request(method, url)).status, 401, `${method} ${path}`);
    assert.equal((await server.request(method, url, { as: other })).status, 403, `${method} ${path}`);
  }
  const get = (path) => server.request('GET', `/api/projects/${projectId}/page-indexing${path}`, { as: owner });
  assert.equal((await get('/urls')).status, 400);
  assert.equal((await get('/urls?reason=$ne')).status, 400);
  assert.equal((await get('/urls?reason[$ne]=x')).status, 400);
});

test('routes: scan, summary, search, re-check, fixed, CSV; no token in any answer', async () => {
  const call = async (method, path, body) => { const r = await server.request(method, `/api/projects/${projectId}/page-indexing${path}`, { as: owner, body }); const text = await r.text(); assert.ok(!/never-shown|refresh_token|access_token/.test(text)); return { status: r.status, text, json: () => JSON.parse(text) }; };
  assert.equal((await call('POST', '/scan')).status, 202);
  await run(fakeGoogle((u) => (u.endsWith('b') ? answer({ indexingState: 'INDEXING_ALLOWED', coverageState: 'URL is unknown to Google' }) : answer())), { collect: collectOf(`${SITE}a`, `${SITE}a2`, `${SITE}b`) });
  const summary = (await call('GET', '/summary')).json().data;
  assert.deepEqual(summary.reasons.map((r) => [r.label, r.pages]), [["Excluded by 'noindex' tag", 2], ['URL is unknown to Google', 1]]);
  const progress = (await call('GET', '/progress')).json().data;
  assert.deepEqual([progress.total, progress.done, progress.remaining, progress.quotaUsedToday, progress.quotaLimit], [3, 3, 0, 3, 1900]);
  assert.equal((await call('GET', '/urls?reason=noindex&search=A2')).json().pagination.total, 1);
  assert.equal((await call('GET', '/urls?reason=noindex&search=.*')).json().pagination.total, 0);
  assert.equal((await call('GET', `/urls?reason=other&coverage=${encodeURIComponent('URL is unknown to Google')}`)).json().data.length, 1);
  const [row] = (await call('GET', '/urls?reason=noindex&limit=1')).json().data;
  assert.equal(row.raw, undefined);
  assert.equal((await call('PUT', `/urls/${row.id}/fixed`, { fixed: true })).json().data.fixState, 'waiting');
  assert.equal((await call('PUT', `/urls/${row.id}/fixed`, { fixed: 'yes' })).status, 400);
  assert.equal((await call('POST', `/urls/${row.id}/recheck`)).json().data.recheckPending, true);
  assert.equal((await S.dueScans()).length, 1);
  const google = fakeGoogle(() => answer({ lastCrawlTime: new Date(Date.now() + 1000).toISOString() }));
  await run(google);
  assert.deepEqual(google.calls, [row.url]); // only that one
  assert.equal(R.toRow(await Url.findById(row.id).lean()).fixState, 'recrawled');
  assert.equal((await S.dueScans()).length, 0);
  const csv = (await call('GET', '/export')).text.trim().split('\r\n');
  assert.equal(csv.length, 4);
  assert.match(csv[0], /URL,Reason/);
});

test('import: a CSV is added and queued; another site and an expired connection are refused', async () => {
  const { default: router } = await import('../routes/pageIndexingRoutes.js');
  const { default: express } = await import('express');
  const app = express(); app.use('/api/projects', router);
  const s = await new Promise((r) => { const x = app.listen(0, '127.0.0.1', () => r(x)); });
  const post = async (text, name) => { const form = new FormData(); form.append('file', new Blob([text]), name); const r = await fetch(`http://127.0.0.1:${s.address().port}/api/projects/${projectId}/page-indexing/import`, { method: 'POST', headers: { Authorization: `Bearer ${tokenFor(owner)}` }, body: form }); return { status: r.status, body: await r.json() }; };
  try {
    const ok = await post(`URL,Last crawled\n${SITE}x,2026-12-01\nhttps://elsewhere.test/,2026-12-01\n`, 'Table.csv');
    assert.equal(ok.status, 202);
    assert.deepEqual([ok.body.data.added, ok.body.data.skipped, ok.body.data.started], [1, 1, true]);
    assert.deepEqual((await Url.findOne({ url: `${SITE}x` }).lean()).sources, ['gsc_export']);
    assert.equal((await post('URL\nhttps://elsewhere.test/\n', 'Table.csv')).body.code, 'WRONG_PROPERTY');
    assert.equal((await post('x', 'notes.pdf')).body.code, 'BAD_FILE_TYPE');
    await mongoose.connection.db.collection('googleconnections').updateOne({ project_id: projectId }, { $set: { status: 'expired' } });
    assert.equal((await post(`URL\n${SITE}x\n`, 'Table.csv')).body.code, 'RECONNECT_GOOGLE');
  } finally { s.closeAllConnections(); s.close(); }
});

test('a changed property ends the old scan, and nothing left this computer', async () => {
  await start();
  await mongoose.connection.db.collection('googleconnections').updateOne({ project_id: projectId }, { $set: { search_console_site_url: 'https://new.test/' } });
  const google = fakeGoogle();
  await run(google);
  assert.equal(google.calls.length, 0);
  assert.equal((await scanDoc()).status, 'idle');
  assert.deepEqual(blockedConnections, []);
});
