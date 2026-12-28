import '../../../testing/testDbGuard.js'; // refuses odito_dev / remote MongoDB in tests (must stay first)
import { openDatabase, closeDatabase, addProject, startServer, blockedConnections, newId } from '../../../testing/routeTestKit.js';
import { describe, test, before, after, beforeEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import axios from 'axios';
import mongoose from 'mongoose';

/**
 * Search Console (9) and Analytics (13) routes: real routes, login, project access, controllers, services and database.
 * Fake: Google itself (the HTTP client the services create). A page view must never reach it.
 */
const SITE = 'https://site.test/';
const PROPERTY = '123456';
const DAY = new Date(Date.now() - 2 * 86400000).toISOString().slice(0, 10);

let ids; let project; let empty; let api; let google; let answer;
const col = (name) => mongoose.connection.db.collection(name);
const call = async (method, path, as, body) => {
  const res = await api.request(method, `/api/projects/${path}`, { as, body });
  return { status: res.status, body: await res.json().catch(() => null) };
};

/** Minimal Google answers, by address. */
function googleAnswer(url, body) {
  if (url === '/sites') return { siteEntry: [{ siteUrl: SITE, permissionLevel: 'siteOwner' }] };
  if (url.endsWith('/sitemaps')) return { sitemap: [{ path: `${SITE}sitemap.xml`, errors: '0', warnings: '1' }] };
  if (url.endsWith('/searchAnalytics/query')) {
    const key = { page: `${SITE}a`, date: DAY, query: 'shoes', country: 'ind', device: 'MOBILE', searchAppearance: 'VIDEO' }[body.dimensions[0]];
    return { rows: [{ keys: [key], clicks: 5, impressions: 50, ctr: 0.1, position: 3.5 }] };
  }
  if (url === '/urlInspection/index:inspect') return { inspectionResult: { indexStatusResult: { verdict: 'PASS', coverageState: 'Indexed' } } };
  if (url === '/accountSummaries') return { accountSummaries: [{ propertySummaries: [{ property: `properties/${PROPERTY}`, displayName: 'Shop' }] }] };
  if (url.endsWith(':runReport') && body.dimensions?.[0]?.name === 'pagePath') {
    return { rows: [{ dimensionValues: [{ value: '/a' }], metricValues: ['12', '10', '30', '0.5'].map((value) => ({ value })) }] };
  }
  return { rows: [], reports: [] };
}

before(async () => {
  Object.assign(process.env, { GOOGLE_TOKEN_ENCRYPTION_KEY: 'ab'.repeat(32), GOOGLE_CLIENT_ID: 'fake', GOOGLE_CLIENT_SECRET: 'fake', GBP_DEBUG: 'false' });
  const send = async (method, base, url, body) => {
    google.push({ method, url, base, dimension: body?.dimensions?.[0]?.name || body?.dimensions?.[0] || null });
    return { data: answer(url, body) };
  };
  mock.method(axios, 'create', ({ baseURL } = {}) => ({
    get: (url) => send('GET', baseURL, url), post: (url, body) => send('POST', baseURL, url, body),
  }));
  for (const verb of ['get', 'post', 'request']) mock.method(axios, verb, async () => { throw new Error('Unexpected direct request'); });
  google = []; answer = googleAnswer;

  ids = await openDatabase({ owner: {}, other: {} });
  api = await startServer({
    '/api/projects': (await import('./searchConsoleRoutes.js')).default,
    '/api/projects/': (await import('./analyticsRoutes.js')).default,
  });
});
after(async () => {
  await api?.close();
  await closeDatabase();
  mock.restoreAll();
  assert.deepEqual(blockedConnections, [], 'nothing may try to reach the outside network');
});

async function connect(projectId, purpose, fields) {
  const { default: GoogleConnection } = await import('../model/GoogleConnection.js');
  await GoogleConnection.create({
    user_id: ids.owner, project_id: projectId, purpose, service_type: [purpose], refresh_token: 'fake-refresh', access_token: 'fake-access',
    token_expires_at: new Date(Date.now() + 3600000), google_email: 'g@test.local', google_name: 'G', status: 'active', ...fields,
  });
}
beforeEach(async () => {
  project = await addProject(ids.owner); // its own project, so the services' memory cache never carries over
  empty = await addProject(ids.owner);
  await connect(project, 'search_console', { search_console_site_url: SITE });
  await connect(project, 'analytics', { analytics_property_id: PROPERTY });
  google = []; answer = googleAnswer;
});

const SC = [['POST', 'sync'], ['GET', 'status'], ['GET', 'data'], ['GET', 'sites'], ['POST', 'select-site'], ['GET', 'trends'],
  ['GET', 'breakdown?dimension=query'], ['GET', 'sitemaps'], ['POST', 'inspect-url', { url: `${SITE}a` }]].map(([m, p, b]) => [m, `search-console/${p}`, b]);
const GA = [['POST', 'sync'], ['GET', 'status'], ['GET', 'data'], ['GET', 'properties'], ['POST', 'select-property'], ['GET', 'trends'], ['GET', 'property'],
  ['GET', 'breakdowns'], ['GET', 'events'], ['GET', 'conversions'], ['GET', 'realtime'], ['GET', 'health'], ['GET', 'activity']].map(([m, p, b]) => [m, `analytics/${p}`, b]);
const names = (list) => list.map((c) => `${c.method} ${c.url}`);

describe('access', () => {
  for (const [method, path, body] of [...SC, ...GA]) {
    test(`${method} ${path}`, async () => {
      assert.equal((await call(method, `${project}/${path}`, null, body)).status, 401, 'signed out');
      assert.equal((await call(method, `${project}/${path}`, ids.other, body)).status, 403, "another user's project");
      assert.equal((await call(method, `${newId()}/${path}`, ids.owner, body)).status, 404, 'unknown project');
      assert.deepEqual(google, [], 'a refused request never reaches Google');
    });
  }
});

describe('Search Console', () => {
  test('a sync asks Google once per report and saves what the page then reads without Google', async () => {
    const sync = await call('POST', `${project}/search-console/sync`, ids.owner);
    assert.equal(sync.status, 200);
    assert.equal(sync.body.data.synced_pages, 1);
    const queries = google.filter((c) => c.url.endsWith('/searchAnalytics/query')).map((c) => c.dimension).sort();
    assert.deepEqual(queries, ['country', 'date', 'device', 'page', 'query', 'searchAppearance']);
    assert.equal(google.filter((c) => c.url.endsWith('/sitemaps')).length, 1);
    assert.equal(google.length, 7);
    assert.ok(google.every((c) => c.base === 'https://www.googleapis.com/webmasters/v3'));

    google = [];
    const trends = await call('GET', `${project}/search-console/trends?range=30`, ids.owner);
    assert.deepEqual(trends.body.data.series, [{ date: DAY, clicks: 5, impressions: 50, ctr: 0.1, position: 3.5 }]);
    const rows = await call('GET', `${project}/search-console/breakdown?dimension=query`, ids.owner);
    assert.deepEqual(rows.body.data.rows, [{ dimension_value: 'shoes', clicks: 5, impressions: 50, ctr: 0.1, position: 3.5 }]);
    const maps = await call('GET', `${project}/search-console/sitemaps`, ids.owner);
    assert.equal(maps.body.data[0].path, `${SITE}sitemap.xml`);
    assert.equal(maps.body.data[0].warnings, 1);
    const data = await call('GET', `${project}/search-console/data`, ids.owner);
    assert.equal(data.status, 200);
    assert.ok(JSON.stringify(data.body).includes(`${SITE}a`));
    assert.equal((await call('GET', `${project}/search-console/status`, ids.owner)).status, 200);
    assert.deepEqual(google, [], 'viewing a page never asks Google');
  });

  test('a Google failure is reported and saves nothing', async () => {
    answer = () => { throw Object.assign(new Error('denied'), { response: { status: 403, data: {} } }); };
    const res = await call('POST', `${project}/search-console/sync`, ids.owner);
    assert.equal(res.status, 400);
    assert.match(res.body.message, /Access denied/);
    assert.equal(await col('search_console_trends').countDocuments({ project_id: project }), 0);
  });

  test('sites, choosing a site and inspecting an address', async () => {
    const sites = await call('GET', `${project}/search-console/sites`, ids.owner);
    assert.equal(sites.status, 200);
    assert.ok(JSON.stringify(sites.body).includes(SITE));
    assert.equal((await call('POST', `${project}/search-console/select-site`, ids.owner, {})).status, 400);
    assert.equal((await call('POST', `${project}/search-console/select-site`, ids.owner, { siteUrl: 'https://not-mine.test/' })).status, 400);
    assert.equal((await call('POST', `${project}/search-console/select-site`, ids.owner, { siteUrl: SITE })).status, 200);
    google = [];
    const seen = await call('POST', `${project}/search-console/inspect-url`, ids.owner, { url: `${SITE}a` });
    assert.equal(seen.body.data.verdict, 'PASS');
    assert.deepEqual(names(google), ['POST /urlInspection/index:inspect']);
    assert.equal((await call('POST', `${project}/search-console/inspect-url`, ids.owner, { url: 'ftp://x' })).status, 400);
  });

  test('bad input and a project without a connection', async () => {
    assert.equal((await call('GET', `${project}/search-console/trends?range=31`, ids.owner)).status, 400);
    assert.equal((await call('GET', `${project}/search-console/breakdown`, ids.owner)).status, 400);
    for (const path of ['data', 'sites', 'trends', 'breakdown?dimension=query', 'sitemaps']) {
      assert.equal((await call('GET', `${empty}/search-console/${path}`, ids.owner)).status, 400, path);
    }
    assert.equal((await call('POST', `${empty}/search-console/sync`, ids.owner)).status, 400);
    assert.deepEqual(google, []);
  });
});

describe('Analytics', () => {
  test('before the first sync the reports answer NOT_SYNCED and Google is not asked', async () => {
    for (const path of ['trends', 'property', 'breakdowns', 'events', 'conversions', 'health']) {
      const res = await call('GET', `${project}/analytics/${path}`, ids.owner);
      assert.equal(res.status, 404, path);
      assert.equal(res.body.code, 'NOT_SYNCED', path);
    }
    assert.deepEqual(google, []);
  });

  test('saved reports come back without asking Google, only for the chosen property', async () => {
    const at = new Date('2026-12-01T00:00:00Z');
    const save = (report, range, payload, resource = PROPERTY) => col('google_saved_reports').insertOne({ project_id: project, service: 'analytics', resource_id: resource, report, range, payload, fetched_at: at });
    await save('trends', '30', { series: [{ date: DAY, users: 4 }], totals: { users: 4 }, dateRange: null });
    await save('trends', '7', { series: [], totals: {}, dateRange: null }, '999');
    await save('property', '', { propertyName: 'Shop', websiteUrl: SITE, measurementId: 'G-1', timezone: 'UTC' });
    await save('events', '30', { events: { events: [{ name: 'click' }], dateRange: null }, conversions: { conversions: [{ name: 'buy' }], totalConversions: 1, dateRange: null } });
    const trends = await call('GET', `${project}/analytics/trends`, ids.owner);
    assert.deepEqual(trends.body.data.totals, { users: 4 });
    assert.equal(trends.body.meta.lastSyncAt, at.toISOString());
    assert.equal((await call('GET', `${project}/analytics/trends?range=7`, ids.owner)).status, 404, "another property's report is not shown");
    assert.equal((await call('GET', `${project}/analytics/property`, ids.owner)).body.data.propertyName, 'Shop');
    assert.deepEqual((await call('GET', `${project}/analytics/events`, ids.owner)).body.data.events, [{ name: 'click' }]);
    assert.equal((await call('GET', `${project}/analytics/conversions`, ids.owner)).body.data.totalConversions, 1);
    assert.equal((await call('GET', `${project}/analytics/health`, ids.owner)).status, 200);
    assert.equal((await call('GET', `${project}/analytics/activity`, ids.owner)).status, 200);
    assert.equal((await call('GET', `${project}/analytics/trends?range=31`, ids.owner)).status, 400);
    assert.deepEqual(google, []);
  });

  test('a sync asks for the page report once and saves the rows', async () => {
    const res = await call('POST', `${project}/analytics/sync`, ids.owner);
    assert.equal(res.status, 200);
    assert.equal(res.body.data.syncedPages, 1);
    assert.equal(google.filter((c) => c.dimension === 'pagePath').length, 1);
    const row = await col('analytics_data').findOne({ project_id: project });
    assert.deepEqual([row.page_path, row.sessions, row.active_users, row.page_views, row.engagement_rate], ['/a', 12, 10, 30, 0.5]);
    google = [];
    const data = await call('GET', `${project}/analytics/data`, ids.owner);
    assert.ok(JSON.stringify(data.body).includes('"/a"'));
    assert.equal((await call('GET', `${project}/analytics/status`, ids.owner)).status, 200);
    assert.deepEqual(google, []);
  });

  test('properties, choosing one, and realtime', async () => {
    const list = await call('GET', `${project}/analytics/properties`, ids.owner);
    assert.ok(JSON.stringify(list.body).includes(PROPERTY));
    assert.equal((await call('POST', `${project}/analytics/select-property`, ids.owner, { propertyId: '999' })).status, 400);
    assert.equal((await call('POST', `${project}/analytics/select-property`, ids.owner, { propertyId: PROPERTY })).status, 200);
    google = [];
    assert.equal((await call('GET', `${project}/analytics/realtime`, ids.owner)).status, 200);
    assert.deepEqual(names(google), Array(3).fill(`POST properties/${PROPERTY}:runRealtimeReport`));
  });

  test('a project without a connection is told so', async () => {
    for (const path of ['data', 'properties', 'trends', 'property', 'breakdowns', 'events', 'conversions', 'realtime', 'health', 'activity']) {
      assert.equal((await call('GET', `${empty}/analytics/${path}`, ids.owner)).status, 400, path);
    }
    assert.equal((await call('POST', `${empty}/analytics/sync`, ids.owner)).status, 400);
    assert.deepEqual(google, []);
  });
});
