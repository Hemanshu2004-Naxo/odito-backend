import '../../../testing/testDbGuard.js'; // refuses odito_dev / remote MongoDB in tests (must stay first)
import { describe, test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import dotenv from 'dotenv';
import mongoose from 'mongoose';

import WeeklyPlan from '../model/WeeklyPlan.js';
import WeeklyTask from '../model/WeeklyTask.js';
import WeeklyTaskEvent from '../model/WeeklyTaskEvent.js';
import WeeklyTaskSettings from '../model/WeeklyTaskSettings.js';
import { createGenerator } from '../service/generator.js';
import { createPreRefresh } from '../service/preRefresh.js';
import { createNotifier, unsubscribeToken, verifyUnsubscribeToken, unsubscribe } from '../service/notify.js';
import { touchProjectActivity } from '../service/activity.js';
import { runOnce } from '../scheduler/weeklyPlanScheduler.js';
import { weeklyConfig } from '../config.js';

// Step 2B on a THROWAWAY local MongoDB. Claude, Google, DataForSEO and the mailer are all FAKES: nothing leaves the machine.
dotenv.config();
const DB_NAME = `odito_weekly_2b_test_${crypto.randomBytes(4).toString('hex')}`;
let up = false;
before(async () => {
  try {
    const uri = process.env.MONGO_URI || 'mongodb://127.0.0.1:27017';
    if (!/localhost|127\.0\.0\.1/.test(uri)) throw new Error('not local');
    await mongoose.connect(uri, { dbName: DB_NAME, serverSelectionTimeoutMS: 1500 });
    await Promise.all([WeeklyPlan.init(), WeeklyTask.init(), WeeklyTaskEvent.init(), WeeklyTaskSettings.init()]);
    up = true;
  } catch { /* skipped */ }
});
after(async () => {
  if (up) {
    await Promise.all(Object.values(mongoose.models).map((m) => m.init().catch(() => {})));
    await mongoose.connection.dropDatabase().catch(() => {});
  }
  await mongoose.disconnect().catch(() => {});
});
const skip = (t) => !up && t.skip('local MongoDB not reachable');

const P = new mongoose.Types.ObjectId();
const OWNER = new mongoose.Types.ObjectId();
const HOST = 'https://www.shop.example';
const url = (p) => `${HOST}${p}`;
let clock = new Date('2026-11-30T10:00:00Z');
const now = () => new Date(clock);
const at = (iso) => { clock = new Date(iso); };
const SECRET = process.env.JWT_SECRET;

const fakeLlm = (reply) => {
  const calls = [];
  return { calls, isAvailable: async () => true, call: async (args) => { calls.push(args); return { text: typeof reply === 'function' ? reply(args) : reply, inputTokens: 300, outputTokens: 120 }; } };
};
/** A model that rewrites every task it gets with guard-safe text (re-using the template's own words). */
const echoLlm = () => fakeLlm((args) => {
  const { tasks } = JSON.parse(args.user);
  return JSON.stringify({ tasks: tasks.map((t) => ({ id: t.id, title: `Claude: ${t.template.title}`.slice(0, 85), why: t.template.why, steps: t.template.steps.length >= 2 ? t.template.steps : [...t.template.steps, 'Check it again next week.'] })) });
});

async function seed() {
  const db = mongoose.connection.db;
  await Promise.all((await db.listCollections().toArray()).map((c) => db.collection(c.name).deleteMany({})));
  await db.collection('users').insertOne({ _id: OWNER, email: 'owner@shop.example', firstName: 'Asha', timezone: 'Asia/Kolkata', subscription: { plan: 'premium', status: 'active' } });
  await db.collection('seoprojects').insertOne({ _id: P, user_id: OWNER, main_url: `${HOST}/`, project_name: 'Shop', status: 'active', last_active_at: new Date('2026-11-28T00:00:00Z') });
  await db.collection('audit_runs').insertOne({ projectId: P, completedAt: new Date('2026-11-29T08:00:00Z') });
  await db.collection('seo_page_issues').insertMany(['/a', '/b'].map((p) => ({ projectId: P, issue_code: 'title_too_long', status: 'open', severity: 'medium', page_url: url(p), before_snapshot: { title: `Page ${p} title that is far too long for Google results - Shop Example` } })));
  await db.collection('seo_page_data').insertMany(['/a', '/b'].map((p) => ({ projectId: P, url: url(p), title: 't', scraped_at: '2026-11-29T07:00:00.000000', desktop_status: 200 })));
  await db.collection('seo_rankings_current').insertOne({ project_id: P, domain: 'shop.example', location_code: 1007785, language: 'en', keywords: [{ keyword: 'k1' }, { keyword: 'k2' }, { keyword: 'k3' }] });
}

const cfg = (over = {}) => ({ ...weeklyConfig({}), writeSpacingMs: 0, ...over });

describe('Step 2B on a real local MongoDB', () => {
  beforeEach(async () => { at('2026-11-30T10:00:00Z'); if (up) await seed(); });

  test('generator: Claude text is used for new tasks (guarded), usage stored; bad output keeps the template', async (t) => {
    if (skip(t)) return;
    const llm = echoLlm();
    const { plan } = await createGenerator({ config: cfg(), now, llm }).generatePlan({ projectId: P, userId: OWNER });
    const task = await WeeklyTask.findOne({ planId: plan._id, catalogId: 'AUTO-TITLE' }).lean();
    assert.equal(task.explanation.source, 'llm');
    assert.match(task.explanation.title, /^Claude: Fix the page titles of 2 pages/);
    assert.equal(plan.llm.calls, 1);
    assert.equal(plan.llm.fallbacks, 0);
    assert.ok(!llm.calls[0].user.includes('far too long for Google results'), 'page text is never sent');

    await seed();
    const bad = fakeLlm(JSON.stringify({ tasks: [{ id: 'x', title: 'nope', why: '999 more visits', steps: ['a', 'b'] }] }));
    const r2 = await createGenerator({ config: cfg(), now, llm: bad }).generatePlan({ projectId: P, userId: OWNER });
    const t2 = await WeeklyTask.findOne({ planId: r2.plan._id, catalogId: 'AUTO-TITLE' }).lean();
    assert.equal(t2.explanation.source, 'template');
    assert.equal(r2.plan.llm.fallbacks, 1);
  });

  test('generator: an AI account with no credit -> template text and ONE clear note (tasks unaffected)', async (t) => {
    if (skip(t)) return;
    const noCredit = { isAvailable: async () => true, call: async () => ({ error: 'LLM_NO_CREDIT', inputTokens: 0, outputTokens: 0 }) };
    const { plan } = await createGenerator({ config: cfg(), now, llm: noCredit }).generatePlan({ projectId: P, userId: OWNER });
    assert.equal(plan.notes.filter((n) => n.code === 'LLM_NO_CREDIT').length, 1);
    assert.match(plan.notes.find((n) => n.code === 'LLM_NO_CREDIT').text, /out of credit/);
    const task = await WeeklyTask.findOne({ planId: plan._id, catalogId: 'AUTO-TITLE' }).lean();
    assert.equal(task.explanation.source, 'template');
  });

  test('generator: refresh notes and the rank-rescan cost come from this week\'s refresh record', async (t) => {
    if (skip(t)) return;
    const db = mongoose.connection.db;
    const t1 = new mongoose.Types.ObjectId(); const t2 = new mongoose.Types.ObjectId();
    await db.collection('serp_standard_tasks').insertMany([{ _id: t1, status: 'completed', cost: 0.0006 }, { _id: t2, status: 'processing', cost: 0 }]);
    await WeeklyTaskSettings.create({ projectId: P, refresh: { weekKey: '2026-W49', startedAt: new Date('2026-11-30T07:00:00Z'), recheck: { code: 'STARTED', at: new Date('2026-11-30T07:00:00Z') }, rescan: { code: 'QUEUED', keywords: 1, taskIds: [t1, t2] } } });
    const { plan } = await createGenerator({ config: cfg({ llm: { enabled: false } }), now }).generatePlan({ projectId: P, userId: OWNER });
    const codes = plan.notes.map((n) => n.code);
    assert.ok(codes.includes('RECHECK_RUNNING'));
    assert.ok(codes.includes('RESCAN_RUNNING'));
    assert.equal(plan.cost.dataforseoUsd, 0.0006);
  });

  test('pre-plan refresh: runs once per week; recheck, syncs and Standard rescan (cap) recorded; worker off = no purchase', async (t) => {
    if (skip(t)) return;
    const calls = { verify: 0, gbp: 0, sc: 0, scans: [] };
    const deps = {
      startVerification: async () => { calls.verify += 1; return { success: true, code: 'STARTED' }; },
      gbpSyncs: async () => { calls.gbp += 1; return 'OK/OK'; },
      scSync: async () => { calls.sc += 1; return 'OK'; },
      standardWorkerActive: async () => true,
      normalizeDomain: async (d) => d,
      scanDevice: async (args) => { calls.scans.push([args.keyword, args.device, args.trigger, args.subscriber.scanSource]); return { pending: { taskId: String(new mongoose.Types.ObjectId()) } }; },
    };
    const pr = createPreRefresh({ config: cfg(), deps, now });
    const r = await pr.refreshProject({ projectId: P, userId: OWNER, weekKey: '2026-W49', settings: { rankRescanMax: 2 }, connections: { gbp: true, searchConsole: false } });
    assert.equal(r.recheck.code, 'STARTED');
    assert.equal(r.gbp.code, 'OK/OK');
    assert.equal(r.searchConsole.code, 'NOT_CONNECTED');
    assert.equal(r.rescan.keywords, 2);
    assert.equal(r.rescan.taskIds.length, 2); // 2 keywords x one Standard task each (desktop default only, since 2026-12-04)
    assert.ok(calls.scans.every((s) => s[1] === 'desktop'), 'no mobile scan is queued');
    assert.deepEqual(calls.scans[0], ['k1', 'desktop', 'background', 'scheduled']);
    assert.equal(await pr.refreshProject({ projectId: P, userId: OWNER, weekKey: '2026-W49', settings: {}, connections: {} }), null, 'second call in the same week does nothing');
    assert.equal(calls.verify, 1);

    const off = createPreRefresh({ config: cfg(), deps: { ...deps, standardWorkerActive: async () => false }, now });
    const r2 = await off.rankRescan({ projectId: P, userId: OWNER, max: 50 });
    assert.equal(r2.code, 'STANDARD_WORKER_OFF');
    assert.equal((await off.rankRescan({ projectId: P, userId: OWNER, max: 0 })).code, 'CAP_ZERO');
  });

  test('scheduler: nothing before the lead window, refresh inside it, plan + email at the slot; inactive projects skipped', async (t) => {
    if (skip(t)) return;
    const refreshes = []; const sent = [];
    const preRefresh = { refreshProject: async (a) => { refreshes.push(a.weekKey); await WeeklyTaskSettings.updateOne({ projectId: P }, { $set: { 'refresh.weekKey': a.weekKey } }, { upsert: true }); return { weekKey: a.weekKey }; } };
    const notifier = createNotifier({ config: cfg({ email: { enabled: true, appUrl: 'http://app.test' } }), send: async (to, data) => { sent.push({ to, data }); return true; }, now });
    const generator = createGenerator({ config: cfg({ llm: { enabled: false } }), now });
    const run = (iso) => { at(iso); return runOnce({ now: now(), config: cfg(), generator, preRefresh, notifier }); };
    // Slot: Monday 07:00 IST = 2026-11-30T01:30Z. Lead 3 h -> window starts 2026-11-29T22:30Z.
    let s = await run('2026-11-29T21:00:00Z');
    assert.equal(s.refreshed + s.generated, 0);
    s = await run('2026-11-29T23:07:00Z');
    assert.equal(s.refreshed, 1);
    s = await run('2026-11-30T00:07:00Z');
    assert.equal(s.refreshed, 0, 'refresh once per week');
    s = await run('2026-11-30T02:07:00Z');
    assert.equal(s.generated, 1);
    assert.equal(s.emailed, 1);
    assert.equal(sent[0].to, 'owner@shop.example');
    assert.ok(sent[0].data.tasks.every((x) => typeof x.title === 'string' && Object.keys(x).sort().join() === 'title,type'), 'titles only');
    assert.match(sent[0].data.unsubscribeUrl, /^http:\/\/app\.test\/unsubscribe\/weekly\?token=/);
    s = await run('2026-11-30T03:07:00Z');
    assert.equal(s.generated + s.emailed, 0, 'one plan and one email per week');
    // Inactive (no activity in 30 days), inactive owner, or Weekly Tasks off -> skipped.
    await mongoose.connection.db.collection('seoprojects').updateOne({ _id: P }, { $set: { last_active_at: new Date('2026-10-01T00:00:00Z') } });
    at('2026-12-07T02:07:00Z');
    s = await runOnce({ now: now(), config: cfg(), generator, preRefresh, notifier });
    assert.equal(s.projects, 0);
    await mongoose.connection.db.collection('seoprojects').updateOne({ _id: P }, { $set: { last_active_at: new Date('2026-12-06T00:00:00Z') } });
    await WeeklyTaskSettings.updateOne({ projectId: P }, { $set: { enabled: false } });
    s = await runOnce({ now: now(), config: cfg(), generator, preRefresh, notifier });
    assert.equal(s.generated, 0);
    assert.equal(s.skipped, 1);
  });

  test('email: unsubscribe token works only for this project\'s owner; unsubscribed projects get no email', async (t) => {
    if (skip(t) || !SECRET) return;
    const token = unsubscribeToken(String(P), String(OWNER));
    assert.equal(await verifyUnsubscribeToken(token), String(P));
    assert.equal(await verifyUnsubscribeToken(`${P}.forged`), null);
    assert.equal(await verifyUnsubscribeToken(unsubscribeToken(String(P), String(new mongoose.Types.ObjectId()))), null);
    assert.equal((await unsubscribe(token)).ok, true);
    assert.equal((await WeeklyTaskSettings.findOne({ projectId: P }).lean()).emailEnabled, false);
    const sent = [];
    const notifier = createNotifier({ config: cfg({ email: { enabled: true, appUrl: 'http://app.test' } }), send: async (to) => { sent.push(to); return true; }, now });
    const { plan, tasks } = await createGenerator({ config: cfg({ llm: { enabled: false } }), now }).generatePlan({ projectId: P, userId: OWNER });
    assert.equal(await notifier.planReady({ plan, tasks }), 'skipped:unsubscribed');
    assert.equal(sent.length, 0);
  });

  test('activity: written at most once an hour', async (t) => {
    if (skip(t)) return;
    const col = mongoose.connection.db.collection('seoprojects');
    await col.updateOne({ _id: P }, { $unset: { last_active_at: '' } });
    assert.equal(await touchProjectActivity(P, { now: new Date('2026-11-30T10:00:00Z') }), true);
    assert.equal(await touchProjectActivity(P, { now: new Date('2026-11-30T10:30:00Z') }), false);
    assert.equal(await touchProjectActivity(P, { now: new Date('2026-11-30T11:01:00Z') }), true);
    assert.equal((await col.findOne({ _id: P })).last_active_at.toISOString(), '2026-11-30T11:01:00.000Z');
    assert.equal(await touchProjectActivity('not-an-id'), false);
  });
});
