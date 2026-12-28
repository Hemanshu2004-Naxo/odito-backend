import '../../testing/testDbGuard.js'; // refuses odito_dev / remote MongoDB in tests (must stay first)
/**
 * N+1 regression guard, round 2 (2026-12-16): agent author-fix overview, Google Ads account snapshots, WordPress form
 * sync, agent change counts and the batched author-fix plan GET. Each must issue a FIXED number of MongoDB commands and
 * answer exactly what the old one-query-per-item code answers (the old code paths are used as the oracle).
 *   MONGO_URI=mongodb://127.0.0.1:27017 node --test src/services/tests/nPlusOneQueries.round2.db.test.js
 */
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import Task from '../../modules/tasks/model/Task.js';
import AuthorSchemaFixPlan from '../../modules/author_schema_fix/model/AuthorSchemaFixPlan.js';
import { latestPlan, latestPlans, latestPageStatuses } from '../../modules/author_schema_fix/service/fixPlanService.js';
import { createAuthorFixTools } from '../../modules/agent/tools/definitions/authorFixTools.js';
import GoogleAdsCampaignMetrics from '../../modules/app_user/model/GoogleAdsCampaignMetrics.js';
import WordPressForm from '../../modules/external_integration/model/WordPressForm.js';
import wordPressFormService from '../../modules/external_integration/service/wordPressFormService.js';
import AgentChange, { CHANGE_STATUSES } from '../../modules/agent/model/AgentChange.js';
import { countChanges } from '../../modules/agent/controller/agentChangeController.js';
import { getAuthorSchemaFix, getAuthorSchemaFixes } from '../../modules/tasks/controller/taskAuthorSchemaFix.js';
import SeoProject from '../../modules/app_user/model/SeoProject.js';

const DB = `odito_test_n_plus_one_r2_${process.pid}_${Date.now()}`;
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
const json = (v) => JSON.parse(JSON.stringify(v));
const fakeRes = () => { const r = { code: null, body: null }; r.status = (c) => { r.code = c; return r; }; r.json = (b) => { r.body = b; return r; }; return r; };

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

/** N author-fix tasks with a mix of plan states (and an older superseded plan for some), in one project. */
async function seedAuthorFix(n, { projectId = oid(), userId = oid() } = {}) {
  await SeoProject.collection.insertOne({ _id: projectId, user_id: userId, is_deleted: false });
  const tasks = Array.from({ length: n }, () => ({ _id: oid(), projectId, issueKey: 'author_photo', isDeleted: false, pageUrl: 'https://a.test/x' }));
  await Task.collection.insertMany(tasks);
  const kinds = [
    { status: 'previewed', issues: [{ key: 'k1', rule_id: 'R1', status: 'manual_required', reasons: ['Edit the theme.'], ops: [] }] },
    { status: 'planning', issues: [], job: { kind: 'preview', state: 'running', startedAt: new Date() } },
    { status: 'previewed', issues: [{ key: 'k2', rule_id: 'R2', status: 'needs_input', reasons: ['Add a bio.'], ops: [] }] },
    { status: 'verified', issues: [], results: [{ issueKey: 'k3', status: 'verified', message: 'ok' }] },
    null, // never previewed
  ];
  const plans = [];
  tasks.forEach((t, i) => {
    const k = kinds[i % kinds.length];
    if (!k) return;
    const base = { projectId, connectionId: oid(), taskId: t._id, postId: 7, pageUrl: t.pageUrl, fingerprint: `f${i}` };
    if (i % 2) plans.push({ ...base, _id: oid(), status: 'superseded', issues: [], createdAt: new Date(Date.now() - 864e5) });
    plans.push({ ...base, _id: oid(), ...k, createdAt: new Date(Date.now() - i * 1000) });
  });
  if (plans.length) await AuthorSchemaFixPlan.collection.insertMany(plans);
  return { projectId, userId, tasks };
}

describe('author-fix: plan reads batched across tasks', () => {
  test('latestPlans / latestPageStatuses equal latestPlan per task, in ONE query each', async (t) => {
    if (!mongoAvailable) return t.skip('MongoDB not available');
    const { projectId, tasks } = await seedAuthorFix(12);
    const ids = tasks.map((x) => x._id);
    const many = await countCommands(() => latestPlans({ projectId, taskIds: ids }));
    const statuses = await countCommands(() => latestPageStatuses({ projectId, taskIds: ids }));
    assert.equal(many.total, 1);
    assert.equal(statuses.total, 1);
    for (const task of tasks) {
      const one = await latestPlan({ projectId, taskId: task._id });
      assert.deepEqual(json(many.result.get(String(task._id))), json(one));
      assert.equal(statuses.result.get(String(task._id)), one?.pageStatus ?? 'pending');
    }
    assert.equal((await countCommands(() => latestPlans({ projectId, taskIds: [] }))).total, 0);
  });

  test('agent author_fix_status: page overview is 2 queries for any number of pages, same text as per page', async (t) => {
    if (!mongoAvailable) return t.skip('MongoDB not available');
    const { projectId, tasks } = await seedAuthorFix(10);
    const fix = { issueCode: 'author_photo', pages: [...tasks.map((x, i) => ({ url: `https://a.test/p${i}`, taskId: String(x._id) })), { url: 'https://a.test/gone', taskId: String(oid()) }] };
    const ctx = { projectId, runId: oid(), userId: oid() };
    const loadFix = async () => fix;
    // oracle: the old per-page path (per-page deps keep it)
    const perPage = createAuthorFixTools({
      loadFix,
      loadTask: async (c, taskId) => Task.findOne({ _id: taskId, projectId: c.projectId, isDeleted: { $ne: true } }),
      latestPlan: async (task) => latestPlan({ projectId: task.projectId, taskId: task._id }),
    }).find((x) => x.name === 'author_fix_status');
    const batched = createAuthorFixTools({ loadFix }).find((x) => x.name === 'author_fix_status');
    const old = await countCommands(() => perPage.handler(ctx, {}));
    const now = await countCommands(() => batched.handler(ctx, {}));
    assert.deepEqual(json(now.result), json(old.result));
    assert.equal(old.total, 2 + 2 * fix.pages.length - (fix.pages.length - tasks.length)); // a missing task skips its plan read
    assert.equal(now.total, 4, JSON.stringify(now.byCommand)); // the page's own task + plan, then 1 task read + 1 plan read for the overview
  });

  test('GET /tasks/author-schema-fix?taskIds=: one answer per task, identical to the single GET', async (t) => {
    if (!mongoAvailable) return t.skip('MongoDB not available');
    const { userId, tasks } = await seedAuthorFix(8);
    const stranger = await seedAuthorFix(1); // another user's project
    const wrongIssue = { _id: oid(), projectId: tasks[0].projectId, issueKey: 'meta_title', isDeleted: false };
    const deleted = { _id: oid(), projectId: tasks[0].projectId, issueKey: 'author_photo', isDeleted: true };
    await Task.collection.insertMany([wrongIssue, deleted]);
    const ids = [...tasks.map((x) => String(x._id)), String(stranger.tasks[0]._id), String(wrongIssue._id), String(deleted._id), String(oid()), 'not-an-id'];
    const user = { _id: userId };
    const batch = fakeRes();
    const { total, byCommand } = await countCommands(() => getAuthorSchemaFixes({ query: { taskIds: ids.join(',') }, params: {}, user }, batch));
    assert.equal(batch.code, 200);
    // 1 task read + 1 project check per project (2) + 1 plan query for the one allowed project
    assert.equal(total, 4, JSON.stringify(byCommand));
    for (const id of ids) {
      const single = fakeRes();
      await getAuthorSchemaFix({ params: { taskId: id }, user, query: {} }, single);
      const r = batch.body.data.results[id];
      if (single.code === 200) assert.deepEqual(json(r), json({ plan: single.body.data.plan }), id);
      else assert.equal(r.error.status, single.code, id);
    }
    const tooMany = fakeRes();
    await getAuthorSchemaFixes({ query: { taskIds: Array.from({ length: 51 }, () => String(oid())).join(',') }, params: {}, user }, tooMany);
    assert.equal(tooMany.code, 400);
  });
});

describe('Google Ads account snapshots', () => {
  test('getAccountAggregatesForRanges: ONE aggregation, equal to getAccountAggregate per range', async (t) => {
    if (!mongoAvailable) return t.skip('MongoDB not available');
    const projectId = oid(); const customerId = '9';
    const day = (n) => new Date(Date.UTC(2026, 9, 1 + n));
    const rows = [];
    for (let d = 0; d < 70; d += 1) for (let c = 0; c < 4; c += 1) rows.push({ project_id: projectId, google_ads_customer_id: customerId, campaign_id: `c${c}`, date: day(d), impressions: 100 + d, clicks: d % 7, cost_micros: 1_000_000 * (d % 5), cost: 0.1 * d + 0.07 * c, conversions: (d + c) % 3, conversions_value: 12.5 * (c + 1) });
    await GoogleAdsCampaignMetrics.collection.insertMany(rows);
    const ranges = [];
    for (let w = 0; w < 10; w += 1) ranges.push({ startDate: day(w * 7), endDate: day(w * 7 + 6) });
    ranges.push({ startDate: day(0), endDate: day(30) }, { startDate: day(31), endDate: day(69) }, { startDate: day(200), endDate: day(210) }); // last: no rows
    const { result, total } = await countCommands(() => GoogleAdsCampaignMetrics.getAccountAggregatesForRanges(projectId, customerId, ranges));
    assert.equal(total, 1);
    for (const [i, r] of ranges.entries()) {
      const { campaignCount, ...expected } = await GoogleAdsCampaignMetrics.getAccountAggregate(projectId, customerId, r.startDate, r.endDate);
      assert.deepEqual(result[i], expected, `range ${i}`);
    }
    assert.deepEqual(await GoogleAdsCampaignMetrics.getAccountAggregatesForRanges(projectId, customerId, []), []);
  });
});

describe('WordPress form sync', () => {
  test('4 commands for any number of forms; ids, counts and deactivation as before', async (t) => {
    if (!mongoAvailable) return t.skip('MongoDB not available');
    const projectId = oid();
    const installation = { _id: oid(), project_id: projectId, plugin_id: 'p' };
    await WordPressForm.collection.insertMany([
      { project_id: projectId, provider: 'divi', external_id: 'f0', is_active: true, fields: [] },
      { project_id: projectId, provider: 'divi', external_id: 'gone', is_active: true, fields: [] },
    ]);
    const forms = Array.from({ length: 30 }, (_, i) => ({ provider: i % 2 ? 'contact_form_7' : 'divi', externalId: ` f${i} `, name: `Form ${i}`, fields: [{ name: 'email', type: 'email' }, { name: 'card_number' }] }));
    forms.push({ provider: 'nope', externalId: 'x' }, { provider: 'divi', externalId: 'f0', name: 'Renamed' }); // skipped; f0 listed twice
    const { result, total } = await countCommands(() => wordPressFormService.syncForms(installation, forms));
    assert.equal(total, 4);
    assert.deepEqual(result, { formsSynced: 31, formsDeactivated: 1 });
    const f0 = await WordPressForm.findOne({ project_id: projectId, external_id: 'f0' }).lean();
    assert.equal(f0.name, 'Renamed', 'the later entry for the same form wins, as with sequential upserts');
    assert.equal(await WordPressForm.countDocuments({ project_id: projectId, external_id: 'f0' }), 1);
    const f1 = await WordPressForm.findOne({ project_id: projectId, external_id: 'f1' }).lean();
    assert.deepEqual(f1.fields.map((f) => f.name), ['email'], 'sensitive field dropped');
    assert.ok(f1.created_at && f1.updated_at, 'timestamps applied on insert');
    assert.equal((await WordPressForm.findOne({ project_id: projectId, external_id: 'gone' }).lean()).is_active, false);
  });

  test('a form that fails the schema validators rejects the sync before anything is written', async (t) => {
    if (!mongoAvailable) return t.skip('MongoDB not available');
    const projectId = oid();
    await assert.rejects(() => wordPressFormService.syncForms({ _id: null, project_id: projectId }, [{ provider: 'divi', externalId: 'a' }]), (e) => e.name === 'ValidationError');
    assert.equal(await WordPressForm.countDocuments({ project_id: projectId }), 0);
  });
});

describe('agent change counts', () => {
  test('GET /agent/changes/counts: one $group, equal to a count per status', async (t) => {
    if (!mongoAvailable) return t.skip('MongoDB not available');
    const projectId = oid();
    const statuses = ['proposed', 'proposed', 'verified', 'verified', 'verified', 'failed', 'rolled_back', 'rejected'];
    await AgentChange.collection.insertMany([...statuses.map((status) => ({ projectId, status })), { projectId: oid(), status: 'verified' }]);
    const res = fakeRes();
    const { total } = await countCommands(() => countChanges({ projectId: String(projectId) }, res));
    assert.equal(total, 1);
    assert.equal(res.code, 200);
    assert.equal(res.body.data.total, await AgentChange.countDocuments({ projectId }));
    for (const s of CHANGE_STATUSES) assert.equal(res.body.data.byStatus[s], await AgentChange.countDocuments({ projectId, status: s }), s);
  });
});
