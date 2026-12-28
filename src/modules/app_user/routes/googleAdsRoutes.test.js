import '../../../testing/testDbGuard.js'; // refuses odito_dev / remote MongoDB in tests (must stay first)
import { openDatabase, closeDatabase, addProject, startServer, blockedConnections, newId } from '../../../testing/routeTestKit.js';
import { describe, test, before, after, beforeEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import { GoogleAdsApi } from 'google-ads-api';

/**
 * Google Ads (27) routes: real routes, login, project access, controllers, services and database.
 * Fake: the Google Ads library. The fake account can only be read: any other use of it (create, update, remove, pause) fails the test.
 */
const CUSTOMER = '1112223333';
let ids; let project; let api; let google; let writes; let answer;
const col = (name) => mongoose.connection.db.collection(name);
const call = async (method, path, as, body) => {
  const res = await api.request(method, `/api/projects/${path}`, { as, body });
  return { status: res.status, body: await res.json().catch(() => null) };
};
const googleAnswer = (query) => {
  if (/FROM customer_client/.test(query)) return [{ customer_client: { level: 0, manager: false, descriptive_name: 'Shop Ads', status: 2, currency_code: 'INR', time_zone: 'Asia/Kolkata' } }];
  if (/FROM customer\b/.test(query) && /customer\.descriptive_name/.test(query)) return [{ customer: { id: CUSTOMER, descriptive_name: 'Shop Ads', manager: false, status: 2, currency_code: 'INR', time_zone: 'Asia/Kolkata' } }];
  return [];
};

before(async () => {
  Object.assign(process.env, { GOOGLE_TOKEN_ENCRYPTION_KEY: 'ab'.repeat(32), GOOGLE_CLIENT_ID: 'fake', GOOGLE_CLIENT_SECRET: 'fake', GOOGLE_ADS_DEVELOPER_TOKEN: 'fake' });
  google = []; writes = []; answer = googleAnswer;
  mock.method(GoogleAdsApi.prototype, 'listAccessibleCustomers', async () => { google.push('list'); return { resource_names: [`customers/${CUSTOMER}`] }; });
  mock.method(GoogleAdsApi.prototype, 'Customer', () => new Proxy({}, {
    get: (_, name) => {
      if (name === 'query') return async (sql) => { google.push(sql); return answer(sql); };
      writes.push(String(name));
      throw new Error(`The fake Google Ads account is read-only: ${String(name)}`);
    },
  }));
  ids = await openDatabase({ owner: {}, other: {} });
  api = await startServer({ '/api/projects': (await import('./googleAdsRoutes.js')).default });
});
after(async () => {
  await api?.close();
  await closeDatabase();
  mock.restoreAll();
  assert.deepEqual(blockedConnections, [], 'nothing may try to reach the outside network');
  assert.deepEqual(writes, [], 'nothing may change the Google Ads account');
});

async function connect(projectId, fields = { google_ads_customer_id: CUSTOMER }) {
  const { default: GoogleConnection } = await import('../model/GoogleConnection.js');
  await GoogleConnection.create({
    user_id: ids.owner, project_id: projectId, purpose: 'google_ads', service_type: fields.google_ads_customer_id ? ['google_ads'] : [], refresh_token: 'fake-refresh', access_token: 'fake-access',
    token_expires_at: new Date(Date.now() + 3600000), google_email: 'g@test.local', google_name: 'G', status: 'active', ...fields,
  });
}
beforeEach(async () => {
  project = await addProject(ids.owner);
  await connect(project);
  google = []; answer = googleAnswer;
});

const GETS = ['accounts', 'overview', 'campaigns', 'campaigns/health', 'campaigns/health/summary', 'campaigns/77', 'trends', 'sync-status', 'keywords', 'keywords/1/2', 'search-terms',
  'optimization-score', 'recommendations', 'device-performance', 'geo-performance?level=country', 'audience-performance?dimensionType=AGE_RANGE', 'ads', 'budget/overview', 'budget/forecast', 'attribution', 'capabilities', 'activity'];
const POSTS = ['select', 'validate', 'refresh', 'keywords/refresh', 'recommendations/refresh'];

describe('access', () => {
  for (const [method, path] of [...GETS.map((p) => ['GET', p]), ...POSTS.map((p) => ['POST', p])]) {
    test(`${method} google-ads/${path}`, async () => {
      const body = method === 'POST' ? { customerId: CUSTOMER } : undefined;
      assert.equal((await call(method, `${project}/google-ads/${path}`, null, body)).status, 401, 'signed out');
      assert.equal((await call(method, `${project}/google-ads/${path}`, ids.other, body)).status, 403, "another user's project");
      assert.equal((await call(method, `${newId()}/google-ads/${path}`, ids.owner, body)).status, 404, 'unknown project');
      assert.deepEqual(google, [], 'a refused request never reaches Google');
      assert.equal(await col('jobs').countDocuments({ project_id: project }), 0);
    });
  }
});

describe('pages read saved data', () => {
  test('every page answers for the owner without asking Google', async () => {
    const seen = {};
    for (const path of GETS.filter((p) => p !== 'accounts')) seen[path] = (await call('GET', `${project}/google-ads/${path}`, ids.owner)).status;
    const missing = ['campaigns/77', 'keywords/1/2'];
    assert.deepEqual(Object.entries(seen).filter(([p, s]) => s !== (missing.includes(p) ? 404 : 200)), []);
    assert.deepEqual(google, []);
  });

  test('the campaign list shows only the chosen account', async () => {
    const campaign = (fields) => ({ project_id: project, user_id: ids.owner, google_ads_customer_id: CUSTOMER, status: 'ENABLED', is_removed: false, ...fields });
    const { default: GoogleAdsCampaign } = await import('../model/GoogleAdsCampaign.js');
    await GoogleAdsCampaign.collection.insertMany([campaign({ campaign_id: '77', name: 'Brand' }), campaign({ campaign_id: '88', name: 'Other', google_ads_customer_id: '999' })]);
    const res = await call('GET', `${project}/google-ads/campaigns`, ids.owner);
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.data.map((c) => [c.campaign_id, c.name]), [['77', 'Brand']]);
    assert.equal((await call('GET', `${project}/google-ads/campaigns/77`, ids.owner)).status, 200);
    assert.deepEqual(google, []);
  });

  test('without a connection or a chosen account the page says so', async () => {
    const none = await addProject(ids.owner);
    assert.equal((await call('GET', `${none}/google-ads/campaigns`, ids.owner)).status, 400);
    const unchosen = await addProject(ids.owner);
    await connect(unchosen, {});
    const res = await call('GET', `${unchosen}/google-ads/campaigns`, ids.owner);
    assert.equal(res.status, 400);
    assert.match(res.body.message, /No Google Ads account has been selected/);
  });
});

describe('accounts and sync', () => {
  test('the account list maps the Google answer', async () => {
    const res = await call('GET', `${project}/google-ads/accounts`, ids.owner);
    assert.equal(res.status, 200);
    assert.ok(JSON.stringify(res.body).includes('"name":"Shop Ads"'));
    assert.equal(google.length, 2);
  });

  test('choosing an account checks it first and then saves it', async () => {
    const fresh = await addProject(ids.owner);
    await connect(fresh, {});
    assert.equal((await call('POST', `${fresh}/google-ads/select`, ids.owner, { customerId: 'abc' })).status, 400);
    assert.equal((await call('POST', `${fresh}/google-ads/validate`, ids.owner)).status, 400, 'nothing chosen yet');
    const res = await call('POST', `${fresh}/google-ads/select`, ids.owner, { customerId: CUSTOMER });
    assert.deepEqual([res.status, res.body.data.accountName, res.body.data.currencyCode], [200, 'Shop Ads', 'INR']);
    const saved = await col('googleconnections').findOne({ project_id: fresh });
    assert.equal(saved.google_ads_customer_id, CUSTOMER);
    assert.equal((await call('POST', `${fresh}/google-ads/validate`, ids.owner)).body.data.valid, true);
    assert.ok(!String(saved.refresh_token).includes('fake-refresh'), 'the token stays encrypted');
  });

  for (const path of ['refresh', 'keywords/refresh', 'recommendations/refresh']) {
    test(`POST ${path} queues one job and only reads from Google`, async () => {
      const res = await call('POST', `${project}/google-ads/${path}`, ids.owner);
      assert.equal(res.status, 202);
      const id = new mongoose.Types.ObjectId(String(res.body.data.jobId));
      let job;
      for (let i = 0; i < 100; i += 1) {
        job = await col('jobs').findOne({ _id: id });
        if (/^(completed|failed)$/i.test(job?.status)) break;
        await new Promise((r) => { setTimeout(r, 50); });
      }
      assert.match(job.status, /^completed$/i);
      assert.equal(await col('jobs').countDocuments({ project_id: project }), 1);
      assert.ok(google.length > 0 && google.every((sql) => /^\s*SELECT/.test(sql)));
    });
  }
});
