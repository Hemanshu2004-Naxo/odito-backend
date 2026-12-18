import '../testing/testDbGuard.js'; // refuses odito_dev / remote MongoDB in tests (must stay first)
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import mongoose from 'mongoose';

import cache from './cache.js';
import RecommendationTemplate from '../modules/recommendations/model/RecommendationTemplate.js';
import templateService from '../modules/recommendations/service/templateService.js';
import SeoProject from '../modules/app_user/model/SeoProject.js';
import { getDomainLists, applyDomainListChange } from '../modules/dataforseo-api/domain_overview/service/domainListService.js';
import WeeklyTaskSettings from '../modules/weekly_tasks/model/WeeklyTaskSettings.js';
import { getSettings as getWeeklySettings, putSettings as putWeeklySettings } from '../modules/weekly_tasks/controller/weeklyTaskController.js';
import { unsubscribe, unsubscribeToken } from '../modules/weekly_tasks/service/notify.js';

// Cached reads (src/utils/cache.js) against a throwaway local MongoDB (random odito_test_caching_* name, dropped at the end):
// a hit costs no query, and the read right after a write returns the new value.
const DB_NAME = `odito_test_caching_${crypto.randomBytes(4).toString('hex')}`;
let mongoAvailable = false;
let queries = 0;

before(async () => {
  try {
    await mongoose.connect(process.env.MONGO_URI || 'mongodb://127.0.0.1:27017', { dbName: DB_NAME, serverSelectionTimeoutMS: 1500 });
    await Promise.all([RecommendationTemplate.init(), WeeklyTaskSettings.init(), SeoProject.init()]);
    // Count reads/writes only: Mongoose's own background createIndex calls are not the code under test.
    mongoose.set('debug', (_collection, method) => { if (!/index/i.test(method)) queries += 1; });
    mongoAvailable = true;
  } catch { /* skipped below */ }
});
after(async () => {
  mongoose.set('debug', false);
  if (mongoAvailable) await mongoose.connection.dropDatabase().catch(() => {});
  await mongoose.disconnect().catch(() => {});
});
beforeEach(() => cache.clear());

const counted = async (fn) => { const start = queries; const value = await fn(); return { value, queries: queries - start }; };
const skip = (t) => { if (!mongoAvailable) { t.skip('no local MongoDB'); return true; } return false; };
const fakeRes = () => { const r = { statusCode: 200, body: null, status(c) { r.statusCode = c; return r; }, json(b) { r.body = b; return r; } }; return r; };

const templateDoc = (fix) => ({
  ruleId: 'R-CACHE-1', pageType: '_default', framework: '_default', version: 1,
  sections: { whyThisMatters: 'Because {{pageType}}', recommendedFix: fix, implementationExample: { type: 'text', content: 'x' } },
});

test('recommendation template: second resolve hits the cache, and a model update is visible on the next read', async (t) => {
  if (skip(t)) return;
  await RecommendationTemplate.create(templateDoc('Old fix'));

  const first = await counted(() => templateService.resolve('R-CACHE-1', { pageType: 'Blog', framework: 'next' }));
  assert.equal(first.value.sections.recommendedFix, 'Old fix');
  assert.equal(first.value.sections.whyThisMatters, 'Because Blog');
  assert.equal(first.queries, 3); // exact, rule+pageType, rule+_default+_default
  const second = await counted(() => templateService.resolve('R-CACHE-1', { pageType: 'Blog', framework: 'next' }));
  assert.equal(second.queries, 0);
  assert.deepEqual(second.value, first.value);
  assert.equal((await counted(() => templateService.getTemplateVersion('R-CACHE-1'))).value, 1);
  assert.equal((await counted(() => templateService.getTemplateVersion('R-CACHE-1'))).queries, 0);

  await RecommendationTemplate.updateOne({ ruleId: 'R-CACHE-1' }, { $set: { 'sections.recommendedFix': 'New fix', version: 2 } });
  const fresh = await templateService.resolve('R-CACHE-1', { pageType: 'Blog', framework: 'next' });
  assert.equal(fresh.sections.recommendedFix, 'New fix');
  assert.equal(fresh.templateVersion, 2);
  assert.equal(await templateService.getTemplateVersion('R-CACHE-1'), 2);

  // A template created after a cached "none" shows up at once (create goes through the model -> save hook).
  assert.equal(await templateService.resolve('R-CACHE-NEW', {}), null);
  await RecommendationTemplate.create({ ...templateDoc('Brand new'), ruleId: 'R-CACHE-NEW' });
  assert.equal((await templateService.resolve('R-CACHE-NEW', {})).sections.recommendedFix, 'Brand new');

  await RecommendationTemplate.deleteOne({ ruleId: 'R-CACHE-NEW' });
  assert.equal(await templateService.resolve('R-CACHE-NEW', {}), null);
});

test('referring-domain lists: cached per project, PATCH path invalidates, other projects never see the data', async (t) => {
  if (skip(t)) return;
  const a = new mongoose.Types.ObjectId(); const b = new mongoose.Types.ObjectId();
  await SeoProject.collection.insertMany([
    { _id: a, user_id: new mongoose.Types.ObjectId(), project_name: 'A', disavowed_domains: ['spam-a.com'], reviewed_domains: [] },
    { _id: b, user_id: new mongoose.Types.ObjectId(), project_name: 'B', disavowed_domains: ['spam-b.com'], reviewed_domains: [] },
  ]);

  const first = await counted(() => getDomainLists(a));
  assert.deepEqual(first.value, { disavowed: ['spam-a.com'], reviewed: [] });
  assert.equal(first.queries, 1);
  assert.equal((await counted(() => getDomainLists(a))).queries, 0);
  assert.deepEqual(await getDomainLists(b), { disavowed: ['spam-b.com'], reviewed: [] });

  const saved = await applyDomainListChange({ projectId: a, change: { disavowed: { add: ['bad.com'], remove: [] }, reviewed: { add: ['spam-a.com'], remove: [] } } });
  assert.deepEqual(saved, { disavowed: ['bad.com'], reviewed: ['spam-a.com'] });
  assert.deepEqual(await getDomainLists(a), { disavowed: ['bad.com'], reviewed: ['spam-a.com'] });
  assert.deepEqual(await getDomainLists(b), { disavowed: ['spam-b.com'], reviewed: [] });
});

test('weekly settings: GET cached per project; PUT and the unsubscribe link are visible on the next GET', async (t) => {
  if (skip(t)) return;
  const pid = new mongoose.Types.ObjectId(); const owner = new mongoose.Types.ObjectId();
  await SeoProject.collection.insertOne({ _id: pid, user_id: owner, project_name: 'Weekly' });
  const get = async () => { const res = fakeRes(); await getWeeklySettings({ projectId: pid }, res); return res.body.settings; };

  const first = await counted(get);
  assert.equal(first.value.maxTasks, 7); // defaults (no document yet)
  assert.equal(first.queries, 1);
  assert.equal((await counted(get)).queries, 0);

  const put = fakeRes();
  await putWeeklySettings({ projectId: pid, user: { _id: owner }, body: { maxTasks: 5, includeDev: true } }, put);
  assert.equal(put.statusCode, 200, JSON.stringify(put.body));
  const afterPut = await get();
  assert.equal(afterPut.maxTasks, 5);
  assert.equal(afterPut.includeDev, true);

  const prevSecret = process.env.JWT_SECRET;
  process.env.JWT_SECRET = 'test-secret-for-cache-test';
  try {
    assert.equal((await get()).emailEnabled, true);
    const out = await unsubscribe(unsubscribeToken(pid, owner));
    assert.equal(out.ok, true);
    assert.equal((await get()).emailEnabled, false);
  } finally {
    if (prevSecret === undefined) delete process.env.JWT_SECRET; else process.env.JWT_SECRET = prevSecret;
  }

  // Another project's GET never returns this project's cached settings.
  const other = new mongoose.Types.ObjectId();
  assert.equal((await (async () => { const res = fakeRes(); await getWeeklySettings({ projectId: other }, res); return res.body.settings; })()).maxTasks, 7);
});
