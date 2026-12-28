import '../../testing/testDbGuard.js'; // refuses odito_dev / remote MongoDB in tests (must stay first)
/**
 * N+1 regression guard (2026-12-16): each batched path below must issue a FIXED number of MongoDB commands, whatever
 * the number of items, and return what the old one-query-per-item code returned.
 * MongoDB: a throwaway database on MONGO_URI's server (default localhost), dropped afterwards.
 *   MONGO_URI=mongodb://127.0.0.1:27017 node --test src/services/tests/nPlusOneQueries.db.test.js
 */
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import GoogleAdsCampaign from '../../modules/app_user/model/GoogleAdsCampaign.js';
import GoogleAdsCampaignMetrics from '../../modules/app_user/model/GoogleAdsCampaignMetrics.js';
import { computeAllCampaignHealth, computeCampaignHealth } from '../google/ads/googleAdsHealthService.js';
import { getCampaignBudgetHealth, generateBudgetAlerts } from '../google/ads/googleAdsBudgetService.js';
import SocialContentCalendar from '../../modules/social_meta/model/SocialContentCalendar.js';
import SocialContentCalendarItem from '../../modules/social_meta/model/SocialContentCalendarItem.js';
import SocialAIUsage from '../../modules/social_meta/model/SocialAIUsage.js';
import { reconcileQuotaReservations } from '../../modules/social_meta/service/calendar/calendarQuotaService.js';
import { pruneHistory } from '../../modules/social_meta/service/calendar/calendarGenerationRunner.js';
import WeeklyTaskSettings, { settingsFor, settingsForMany } from '../../modules/weekly_tasks/model/WeeklyTaskSettings.js';
import { runOnce } from '../../modules/weekly_tasks/scheduler/weeklyPlanScheduler.js';
import '../../modules/ranking/standard/standardFirstScan.js'; // load order: registers the delivery handler before the delivery module is used
import { deliverStandardTask } from '../../modules/ranking/standard/serpStandardDelivery.js';
import SeoRankingCurrent from '../../modules/app_user/model/SeoRankingCurrent.js';

const DB = `odito_test_n_plus_one_${process.pid}_${Date.now()}`;
const CRUD = new Set(['find', 'aggregate', 'insert', 'update', 'delete', 'findAndModify', 'count', 'distinct', 'getMore']);
let mongoAvailable = false;
let counter = null;
const oid = () => new mongoose.Types.ObjectId();

async function countCommands(fn) {
  counter = {};
  const result = await fn();
  const byCommand = counter;
  counter = null;
  return { result, byCommand, total: Object.values(byCommand).reduce((a, b) => a + b, 0) };
}
const on = (byCommand, coll) => Object.entries(byCommand).filter(([k]) => k.endsWith(`:${coll}`)).reduce((a, [, n]) => a + n, 0);

before(async () => {
  const uri = process.env.MONGO_URI || 'mongodb://127.0.0.1:27017';
  try { await mongoose.connect(uri, { dbName: DB, monitorCommands: true, serverSelectionTimeoutMS: 1500 }); mongoAvailable = true; } catch { mongoAvailable = false; return; }
  mongoose.connection.getClient().on('commandStarted', (e) => {
    if (!counter || !CRUD.has(e.commandName)) return;
    const coll = e.command[e.commandName];
    const k = `${e.commandName}:${typeof coll === 'string' ? coll : 'cursor'}`;
    counter[k] = (counter[k] || 0) + 1;
  });
});
after(async () => {
  if (!mongoAvailable) return;
  await mongoose.connection.dropDatabase().catch(() => {});
  await mongoose.connection.close();
});

async function seedAds(n, { prefix = 'c', budget = (i) => 50 } = {}) {
  const projectId = oid(); const customerId = '123';
  const today = new Date(); today.setUTCHours(0, 0, 0, 0);
  const camps = Array.from({ length: n }, (_, i) => ({ project_id: projectId, google_ads_customer_id: customerId, campaign_id: `${prefix}${i}`, name: `${prefix.toUpperCase()}${i}`, is_removed: false, status: 'ENABLED', budget: { amount: budget(i) } }));
  await GoogleAdsCampaign.collection.insertMany(camps);
  const rows = [];
  // campaign 1 has no rows at all (the "no data yet" path); the rest have 5 days with uneven costs
  camps.forEach((c, i) => { if (i !== 1) for (let d = 0; d < 5; d += 1) rows.push({ project_id: projectId, google_ads_customer_id: customerId, campaign_id: c.campaign_id, date: new Date(today.getTime() - d * 864e5), cost: 7.1 * ((i % 5) + 1) + d * 0.3, impressions: 100 + i, clicks: 10 + d, conversions: i % 3, conversions_value: 20 * i, cost_micros: 0 }); });
  await GoogleAdsCampaignMetrics.collection.insertMany(rows);
  return { projectId, customerId, camps };
}

describe('Google Ads: campaign metrics are read once per list, not once per campaign', { skip: false }, () => {
  test('computeAllCampaignHealth: 7 queries for any N, identical to the single-campaign path', async (t) => {
    if (!mongoAvailable) return t.skip('MongoDB not available');
    for (const n of [3, 12]) {
      const { projectId, customerId, camps } = await seedAds(n);
      const { result, total, byCommand } = await countCommands(() => computeAllCampaignHealth(projectId, customerId));
      assert.equal(total, 7, JSON.stringify(byCommand));
      assert.equal(on(byCommand, 'google_ads_campaign_metrics'), 2);
      // oracle: computeCampaignHealth still uses the per-campaign getCampaignSeries + getCampaignAggregate
      for (const c of camps) assert.deepEqual(result.find((r) => r.campaignId === c.campaign_id), await computeCampaignHealth(projectId, customerId, c.campaign_id));
    }
  });

  test('getCampaignBudgetHealth and generateBudgetAlerts: 2 queries each for any N', async (t) => {
    if (!mongoAvailable) return t.skip('MongoDB not available');
    const { projectId, customerId, camps } = await seedAds(10, { prefix: 'b', budget: (i) => (i % 4 === 0 ? 0 : 25) });
    const health = await countCommands(() => getCampaignBudgetHealth(projectId, customerId));
    const alerts = await countCommands(() => generateBudgetAlerts(projectId, customerId));
    assert.equal(health.total, 2, JSON.stringify(health.byCommand));
    assert.equal(alerts.total, 2, JSON.stringify(alerts.byCommand));
    assert.deepEqual(health.result.map((r) => r.campaignId), camps.map((c) => c.campaign_id));
    // budget 0 -> no_budget_set; the campaign without metric rows -> no alert at all
    assert.deepEqual(alerts.result.filter((a) => a.alertType === 'no_budget_set').map((a) => a.campaignId), ['b0', 'b4', 'b8']);
    assert.equal(alerts.result.some((a) => a.campaignId === 'b1'), false);
  });

  test('getBulkCampaignSeries: empty id list issues no query', async (t) => {
    if (!mongoAvailable) return t.skip('MongoDB not available');
    const { total, result } = await countCommands(() => GoogleAdsCampaignMetrics.getBulkCampaignSeries(oid(), [], new Date(0), new Date()));
    assert.equal(total, 0);
    assert.equal(result.size, 0);
  });
});

describe('background sweeps', () => {
  test('reconcileQuotaReservations: one calendar-status read for N reservations', async (t) => {
    if (!mongoAvailable) return t.skip('MongoDB not available');
    const old = new Date(Date.now() - 7 * 864e5);
    const cals = Array.from({ length: 12 }, (_, i) => ({ _id: oid(), status: i % 2 ? 'generating' : 'ready' }));
    await SocialContentCalendar.collection.insertMany(cals);
    const missing = oid(); // a calendar deleted with its project: still released
    await SocialAIUsage.collection.insertOne({ scope: 'project', scope_id: oid(), period: '2026-12', reservations: [...cals, { _id: missing }].map((c) => ({ calendar_id: c._id, posts: 1, at: old })) });
    const { result, byCommand } = await countCommands(() => reconcileQuotaReservations({}));
    assert.deepEqual(result, { checked: 13, settled: 7 });
    // 1 batched status read; every other read on that collection belongs to settling (no per-reservation findById)
    assert.ok(on(byCommand, 'social_content_calendars') <= 1 + result.settled, JSON.stringify(byCommand));
  });

  test('pruneHistory: 4 commands for any number of old versions, linked versions kept', async (t) => {
    if (!mongoAvailable) return t.skip('MongoDB not available');
    const projectId = oid();
    const cals = Array.from({ length: 25 }, (_, i) => ({ _id: oid(), project_id: projectId, version: i + 1, status: 'archived' }));
    await SocialContentCalendar.collection.insertMany(cals);
    await SocialContentCalendarItem.collection.insertMany(cals.map((c, i) => ({ calendar_id: c._id, publicationIds: i % 3 === 0 ? [oid()] : [] })));
    const { total } = await countCommands(() => pruneHistory(projectId));
    assert.equal(total, 4);
    const left = await SocialContentCalendar.find({ project_id: projectId }).select('_id').lean();
    const keptOld = left.filter((c) => cals.findIndex((x) => String(x._id) === String(c._id)) < 25 - 10);
    assert.ok(keptOld.length > 0 && keptOld.every((c) => cals.findIndex((x) => String(x._id) === String(c._id)) % 3 === 0), 'only linked old versions survive');
    assert.equal(await SocialContentCalendarItem.countDocuments({ calendar_id: { $nin: left.map((c) => c._id) } }), 0, 'no orphaned items');
    assert.equal((await countCommands(() => pruneHistory(oid()))).total, 1, 'nothing to prune: one read only');
  });

  test('weekly scheduler runOnce: 5 reads for N projects, same refresh/generate decisions', async (t) => {
    if (!mongoAvailable) return t.skip('MongoDB not available');
    const db = mongoose.connection.db;
    const now = new Date('2026-12-16T12:00:00Z'); // Wednesday
    const owner = { _id: oid(), subscription: { status: 'active' } };
    await db.collection('users').insertOne(owner);
    const projects = Array.from({ length: 10 }, () => ({ _id: oid(), user_id: owner._id, status: 'active', last_active_at: now }));
    await db.collection('seoprojects').insertMany(projects);
    await WeeklyTaskSettings.collection.insertMany(projects.filter((_, i) => i % 2).map((p) => ({ projectId: p._id, dayOfWeek: 3, localTime: '13:00', timezone: 'UTC' })));
    await WeeklyTaskSettings.collection.insertOne({ projectId: projects[2]._id, enabled: false });
    await db.collection('googleconnections').insertMany([{ project_id: projects[1]._id, status: 'active', purpose: 'search_console' }, { project_id: projects[3]._id, status: 'active', purpose: 'business_profile', business_location_id: 'x' }]);
    await db.collection('weekly_plans').insertOne({ projectId: projects[4]._id, weekKey: '2026-W51', status: 'ready' });
    const calls = [];
    const { result, total, byCommand } = await countCommands(() => runOnce({
      now, db,
      generator: { generatePlan: async (a) => { calls.push(['gen', a.projectId]); return { created: false }; } },
      preRefresh: { refreshProject: async (a) => { calls.push(['refresh', a.projectId, a.connections]); return true; } },
      notifier: { planReady: async () => 'sent' },
    }));
    assert.equal(total, 5, JSON.stringify(byCommand));
    assert.deepEqual(result, { projects: 10, refreshed: 5, generated: 0, emailed: 0, skipped: 1, failed: 0 });
    const idx = (id) => projects.findIndex((p) => String(p._id) === id);
    assert.deepEqual(calls.filter((c) => c[0] === 'gen').map((c) => idx(c[1])), [0, 6, 8], 'disabled (2) and already-planned (4) projects are not generated');
    assert.deepEqual(calls.filter((c) => c[0] === 'refresh').map((c) => [idx(c[1]), c[2]]), [
      [1, { gbp: false, searchConsole: true }], [3, { gbp: true, searchConsole: false }], [5, { gbp: false, searchConsole: false }], [7, { gbp: false, searchConsole: false }], [9, { gbp: false, searchConsole: false }],
    ]);
  });

  test('settingsForMany matches settingsFor for every project', async (t) => {
    if (!mongoAvailable) return t.skip('MongoDB not available');
    const ids = [oid(), oid()];
    await WeeklyTaskSettings.collection.insertOne({ projectId: ids[0], maxTasks: 3 });
    const many = await settingsForMany(ids);
    for (const id of ids) assert.deepEqual(many.get(String(id)), await settingsFor(id));
    assert.equal((await settingsForMany([])).size, 0);
  });

  test('deliverStandardTask: one ranking-row read for N subscribers', async (t) => {
    if (!mongoAvailable) return t.skip('MongoDB not available');
    const subs = Array.from({ length: 8 }, (_, i) => ({ projectId: oid(), userId: oid(), keyword: `kw ${i}`, cleanDomain: 'a.test' }));
    await SeoRankingCurrent.collection.insertMany(subs.map((s) => ({ project_id: s.projectId, domain: 'a.test', keywords: [{ keyword: 'not tracked here' }] })));
    const { byCommand } = await countCommands(() => deliverStandardTask({ _id: oid(), status: 'failed', device: 'desktop', subscribers: subs }, { emit: () => {} }));
    assert.equal(on(byCommand, 'seo_rankings_current'), 1, JSON.stringify(byCommand));
  });
});
