import '../../../testing/testDbGuard.js'; // refuses odito_dev / remote MongoDB in tests (must stay first)
import { describe, test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import dotenv from 'dotenv';
import mongoose from 'mongoose';

import WeeklyPlan from '../model/WeeklyPlan.js';
import WeeklyTask from '../model/WeeklyTask.js';
import WeeklyTaskEvent from '../model/WeeklyTaskEvent.js';
import WeeklySiteLock from '../model/WeeklySiteLock.js';
import AgentChange from '../../agent/model/AgentChange.js';
import { createChangeService } from '../../agent/service/changeService.js';
import { WriterError } from '../../agent/tools/writerContract.js';
import { createWeeklyTaskService } from '../service/taskService.js';
import { createGenerator } from '../service/generator.js';
import { weeklyConfig } from '../config.js';

// Weekly Tasks end to end on a THROWAWAY local MongoDB (random name, dropped at the end), with the REAL AgentChange
// service and a fake WordPress site (in-memory titles). No network, no real site, no model call.
dotenv.config();
const DB_NAME = `odito_weekly_tasks_test_${crypto.randomBytes(4).toString('hex')}`;
let up = false;
before(async () => {
  try {
    const uri = process.env.MONGO_URI || 'mongodb://127.0.0.1:27017';
    if (!/localhost|127\.0\.0\.1/.test(uri)) throw new Error('not local');
    await mongoose.connect(uri, { dbName: DB_NAME, serverSelectionTimeoutMS: 1500 });
    await Promise.all([WeeklyPlan.init(), WeeklyTask.init(), WeeklyTaskEvent.init(), WeeklySiteLock.init(), AgentChange.init()]);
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
const OTHER_PROJECT = new mongoose.Types.ObjectId();
const CONN = new mongoose.Types.ObjectId();
const HOST = 'https://www.shop.example';
const URLS = [1, 2, 3, 4, 5, 6].map((i) => `${HOST}/blog/post-${i}`);
const OLD = (i) => `Post ${i}: the complete guide for small shops - Shop Example Agency Ltd`;
let clock = new Date('2026-11-30T10:00:00Z');
const now = () => new Date(clock);

// ── fake WordPress site ───────────────────────────────────────────────────────────────────────────────────────────
const site = { titles: new Map(), reachable: true, bridge: true, failWrite: null, writes: 0 };
function resetSite() {
  site.titles = new Map(URLS.map((u, i) => [i + 1, OLD(i + 1)]));
  site.reachable = true; site.bridge = true; site.failWrite = null; site.writes = 0;
}
const fakeTitleWriter = {
  tool: 'meta_title',
  async resolveTarget(_s, raw) {
    const i = URLS.indexOf(raw?.url);
    if (i < 0) throw new WriterError('refused', 'PAGE_NOT_RESOLVED', 'not on this site');
    return { type: 'page', id: i + 1, url: raw.url, field: 'title' };
  },
  validate(v) { if (typeof v !== 'string' || v.length < 10 || v.length > 70) throw new WriterError('refused', 'VALUE_OUT_OF_BOUNDS', 'bad'); },
  minBridgeVersion: () => '1.5.0',
  conditionalWrites: () => true,
  async readLive(_s, t) { return site.titles.get(t.id) ?? null; },
  async write(_s, t, value, { expected }) {
    if (site.failWrite === 'refused') throw new WriterError('refused', 'WRITE_REFUSED', 'no');
    if ((site.titles.get(t.id) ?? '') !== (expected ?? '')) throw new WriterError('conflict', 'CONFLICT', 'changed');
    site.titles.set(t.id, value); site.writes += 1;
    return { conditional: true };
  },
  async restore(_s, t, value, { expected }) {
    if ((site.titles.get(t.id) ?? '') !== (expected ?? '')) throw new WriterError('conflict', 'CONFLICT', 'changed');
    site.titles.set(t.id, value); return { conditional: true };
  },
};
async function siteContext(projectId) {
  if (!site.reachable) { const e = new Error('unreachable'); e.code = 'SITE_UNREACHABLE'; throw e; }
  return { projectId: String(projectId), connection: { _id: CONN, site_url: HOST }, bridge: { installed: site.bridge, version: site.bridge ? '1.7.0' : null } };
}

function services(over = {}) {
  // The Claude layer is OFF in these tests (no real API call); weeklyTasks.step2b tests cover it with a fake client.
  const config = { ...weeklyConfig({ WEEKLY_TASKS_LLM_ENABLED: 'false' }), writeSpacingMs: 0, ...over };
  const changeService = createChangeService({ writers: { meta_title: fakeTitleWriter }, siteContext, now, log: {} });
  const taskService = createWeeklyTaskService({ changeService, ChangeModel: AgentChange, siteContext, config, now, sleep: async () => {} });
  const generator = createGenerator({ config, now, taskService });
  return { changeService, taskService, generator, config };
}

async function seed() {
  const db = mongoose.connection.db;
  await Promise.all(['seoprojects', 'users', 'audit_runs', 'seo_page_issues', 'seo_page_data', 'wordpressconnections', 'googleconnections', 'business_profile_posts', 'seo_rankings_current', 'recommendations', 'weekly_plans', 'weekly_tasks', 'task_events', 'agent_changes', 'weekly_site_locks'].map((c) => db.collection(c).deleteMany({})));
  await db.collection('users').insertOne({ _id: OWNER, timezone: 'Asia/Kolkata', subscription: { plan: 'premium', status: 'active' } });
  await db.collection('seoprojects').insertMany([
    { _id: P, user_id: OWNER, main_url: `${HOST}/`, project_name: 'Shop', status: 'active' },
    { _id: OTHER_PROJECT, user_id: OWNER, main_url: 'https://other.example/', project_name: 'Other', status: 'active' },
  ]);
  await db.collection('audit_runs').insertOne({ projectId: P, completedAt: new Date('2026-11-28T08:00:00Z') });
  await db.collection('seo_page_issues').insertMany(URLS.map((u, i) => ({ projectId: P, issue_code: 'title_too_long', status: 'open', severity: 'medium', page_url: u, before_snapshot: { title: OLD(i + 1) } })));
  await db.collection('seo_page_data').insertMany(URLS.map((u, i) => ({ projectId: P, url: u, title: OLD(i + 1), scraped_at: '2026-11-28T07:00:00.000000', desktop_status: 200, meta_tags: { robots: ['index, follow'] } })));
  await db.collection('wordpressconnections').insertOne({ _id: CONN, project_id: P, status: 'connected', site_url: HOST });
  await db.collection('googleconnections').insertOne({ project_id: P, purpose: 'business_profile', status: 'active', business_location_id: 'LOC1', last_sync_at: new Date('2026-11-29T09:00:00Z') });
  await db.collection('business_profile_posts').insertOne({ project_id: P, business_location_id: 'LOC1', state: 'LIVE', is_deleted: false, create_time: new Date('2026-11-01T00:00:00Z'), last_seen_at: new Date('2026-11-29T09:00:00Z') });
  await db.collection('seo_rankings_current').insertOne({ project_id: P, keywords: [{ keyword: 'small shop guide', current_rank: 14, ranking_urls: [{ rank: 14, url: URLS[0] }], desktop_scan: { status: 'success', rank_stale: false, last_successful_scan_at: new Date('2026-11-27T00:00:00Z') } }] });
}

describe('weekly tasks on a real local MongoDB', () => {
  beforeEach(async () => { clock = new Date('2026-11-30T10:00:00Z'); resetSite(); if (up) await seed(); });

  test('generate: one plan per local week, AUTO-TITLE + DIY-GBP-POST, template explanations, events', async (t) => {
    if (skip(t)) return;
    const { generator } = services();
    const out = await generator.generatePlan({ projectId: P, trigger: 'manual', userId: OWNER });
    assert.equal(out.created, true);
    assert.equal(out.plan.status, 'ready');
    assert.equal(out.plan.weekKey, '2026-W49');
    assert.equal(out.plan.timezone, 'Asia/Kolkata');
    const tasks = await WeeklyTask.find({ planId: out.plan._id }).lean();
    assert.deepEqual(tasks.map((x) => x.catalogId).sort(), ['AUTO-TITLE', 'DIY-GBP-POST']);
    const first = tasks.find((x) => x.catalogId === 'AUTO-TITLE' && x.targets[0].url === URLS[0]);
    assert.ok(first, 'the page with a tracked keyword ranks first');
    assert.equal(first.targets.length, 6);
    assert.equal(first.batch?.of ?? null, null, 'a single task of its type has no "(1 of n)" label');
    assert.equal(first.suggestions[URLS[0]].value, 'Post 1: the complete guide for small shops');
    assert.equal(first.explanation.source, 'template');
    assert.deepEqual(first.evidence.values.linkedKeywords.map((k) => k.keyword), ['small shop guide']);
    assert.equal(await WeeklyTaskEvent.countDocuments({ planId: out.plan._id, type: 'created' }), 2);
    // Second "Generate now" in the same week returns the same plan.
    const again = await generator.generatePlan({ projectId: P, trigger: 'manual', userId: OWNER });
    assert.equal(again.created, false);
    assert.equal(String(again.plan._id), String(out.plan._id));
    assert.equal(await WeeklyPlan.countDocuments({ projectId: P }), 1);
  });

  test('stale data -> honest notes and no tasks; dry run writes nothing', async (t) => {
    if (skip(t)) return;
    const db = mongoose.connection.db;
    await db.collection('audit_runs').updateMany({}, { $set: { completedAt: new Date('2026-10-16T00:00:00Z') } });
    await db.collection('business_profile_posts').updateMany({}, { $set: { last_seen_at: new Date('2026-10-13T00:00:00Z') } });
    const { generator } = services();
    const dry = await generator.generatePlan({ projectId: P, dryRun: true });
    assert.equal(dry.selected.length, 0);
    // The stale notes explain the empty plan themselves (no extra NO_TASKS); Search Console is not connected here, so
    // the empty plan also says which data would allow more task types (NO_TASKS_SOURCES).
    assert.deepEqual(dry.notes.map((n) => n.code).sort(), ['CRAWL_STALE', 'GBP_POSTS_STALE', 'NO_TASKS_SOURCES']);
    assert.equal(await WeeklyPlan.countDocuments({}), 0);
    const real = await generator.generatePlan({ projectId: P });
    assert.equal(real.plan.counts.total, 0);
    assert.equal(real.plan.notes.length, 3);
  });

  test('auto: preview -> approve -> apply -> crawl verification -> undo, through the real AgentChange service', async (t) => {
    if (skip(t)) return;
    const { generator, taskService } = services();
    const { plan } = await generator.generatePlan({ projectId: P, userId: OWNER });
    const task = await WeeklyTask.findOne({ planId: plan._id, catalogId: 'AUTO-TITLE', 'targets.0.url': URLS[0] });

    // Preview: page 2 gets an owner-edited value, page 3 an invalid one.
    const edited = 'Post 2 guide: everything a small shop needs';
    const pv = await taskService.preview({ projectId: P, taskId: task._id, values: { [URLS[1]]: edited, [URLS[2]]: 'short' }, userId: OWNER });
    const ok = pv.results.filter((r) => r.ok);
    assert.equal(ok.length, 5);
    assert.equal(pv.results.find((r) => r.url === URLS[2]).code, 'INVALID_VALUE');
    assert.equal(ok.find((r) => r.url === URLS[1]).after, edited);
    assert.equal(ok[0].before, OLD(1));
    assert.equal(site.writes, 0, 'preview never writes');
    assert.equal(await AgentChange.countDocuments({ projectId: P, status: 'proposed', 'proposedBy.kind': 'system' }), 5);

    // Approval must carry the fingerprint the user saw.
    const bad = await taskService.approve({ projectId: P, taskId: task._id, changes: [{ changeId: ok[0].changeId, fingerprint: 'nope' }], userId: OWNER });
    assert.equal(bad.results[0].code, 'PROPOSAL_CHANGED');
    const ap = await taskService.approve({ projectId: P, taskId: task._id, changes: ok.map((r) => ({ changeId: r.changeId, fingerprint: r.fingerprint })), userId: OWNER });
    assert.ok(ap.results.every((r) => r.ok));
    assert.equal(ap.task.status, 'approved');

    const applied = await taskService.apply({ projectId: P, taskId: task._id, userId: OWNER });
    assert.equal(applied.results.filter((r) => r.ok).length, 5);
    assert.equal(applied.task.status, 'applied');
    assert.equal(site.titles.get(2), edited);
    assert.equal(site.titles.get(3), OLD(3), 'the page with an invalid value is untouched');
    assert.equal(await WeeklyTaskEvent.countDocuments({ taskId: task._id, type: 'field_written', connectionId: CONN }), 5);
    assert.equal(await WeeklySiteLock.countDocuments({}), 0, 'site lock released');

    // Verification: no crawl since the write -> pending.
    let r = await taskService.refresh(await WeeklyTask.findById(task._id));
    assert.equal(r.verification.status, 'pending');
    assert.equal(r.status, 'applied');

    // A crawl after the write that shows the new titles + a later rank scan -> verified with the rank line.
    clock = new Date('2026-12-02T10:00:00Z');
    const db = mongoose.connection.db;
    for (const id of [1, 2, 4, 5, 6]) await db.collection('seo_page_data').updateOne({ url: URLS[id - 1] }, { $set: { title: site.titles.get(id), scraped_at: '2026-12-02T08:00:00.000000' } });
    await db.collection('seo_rankings_current').updateOne({ project_id: P }, { $set: { 'keywords.0.current_rank': 9, 'keywords.0.desktop_scan.last_successful_scan_at': new Date('2026-12-02T09:00:00Z') } });
    r = await taskService.refresh(await WeeklyTask.findById(task._id));
    assert.equal(r.status, 'verified');
    assert.match(r.verification.outcome.text, /Titles fixed on 5 pages/);
    assert.match(r.verification.outcome.text, /‘small shop guide’ #14 → #9 since the change/);

    // Undo restores every page exactly; a page edited by someone else afterwards is NOT overwritten.
    site.titles.set(5, 'Someone edited this title by hand afterwards');
    const un = await taskService.undo({ projectId: P, taskId: task._id, userId: OWNER });
    assert.equal(site.titles.get(1), OLD(1));
    assert.equal(site.titles.get(2), OLD(2));
    assert.equal(site.titles.get(5), 'Someone edited this title by hand afterwards');
    assert.equal(un.results.find((x) => x.url === URLS[4]).code, 'ROLLBACK_CONFLICT');
    assert.equal(un.task.status, 'applied', 'one change could not be undone, so the task still shows applied');
  });

  test('apply refuses before writing when the site is unreachable or has no Bridge; ownership is enforced', async (t) => {
    if (skip(t)) return;
    const { generator, taskService } = services();
    const { plan } = await generator.generatePlan({ projectId: P, userId: OWNER });
    const task = await WeeklyTask.findOne({ planId: plan._id, catalogId: 'AUTO-TITLE', 'targets.0.url': URLS[0] });
    const pv = await taskService.preview({ projectId: P, taskId: task._id, userId: OWNER });
    const ok = pv.results.filter((x) => x.ok);
    await taskService.approve({ projectId: P, taskId: task._id, changes: ok.map((x) => ({ changeId: x.changeId, fingerprint: x.fingerprint })), userId: OWNER });

    site.reachable = false;
    await assert.rejects(taskService.apply({ projectId: P, taskId: task._id, userId: OWNER }), (e) => e.code === 'WP_UNREACHABLE');
    site.reachable = true; site.bridge = false;
    await assert.rejects(taskService.apply({ projectId: P, taskId: task._id, userId: OWNER }), (e) => e.code === 'BRIDGE_REQUIRED');
    assert.equal(site.writes, 0);
    assert.equal((await WeeklyTask.findById(task._id)).status, 'approved');

    await assert.rejects(taskService.preview({ projectId: OTHER_PROJECT, taskId: task._id, userId: OWNER }), (e) => e.code === 'NOT_FOUND');
    await assert.rejects(taskService.preview({ projectId: P, taskId: task._id }), (e) => e.code === 'UNAUTHENTICATED');
  });

  test('per-site limits count applied tasks and field writes; one apply per site at a time', async (t) => {
    if (skip(t)) return;
    const { generator, taskService } = services();
    const { plan } = await generator.generatePlan({ projectId: P, userId: OWNER });
    const task = await WeeklyTask.findOne({ planId: plan._id, catalogId: 'AUTO-TITLE', 'targets.0.url': URLS[0] });
    const pv = await taskService.preview({ projectId: P, taskId: task._id, userId: OWNER });
    const ok = pv.results.filter((x) => x.ok);
    await taskService.approve({ projectId: P, taskId: task._id, changes: ok.map((x) => ({ changeId: x.changeId, fingerprint: x.fingerprint })), userId: OWNER });

    // Five tasks already applied on this site in the last 24 h.
    await WeeklyTaskEvent.insertMany([1, 2, 3, 4, 5].map((i) => ({ projectId: P, connectionId: CONN, at: new Date(clock.getTime() - i * 3600e3), actor: { kind: 'user' }, type: 'applied' })));
    await assert.rejects(taskService.apply({ projectId: P, taskId: task._id, userId: OWNER }), (e) => e.code === 'SITE_DAILY_LIMIT' && e.statusCode === 429);
    await WeeklyTaskEvent.deleteMany({ type: 'applied' });
    // 48 field writes today + 5 more would pass 50.
    await WeeklyTaskEvent.insertMany(Array.from({ length: 48 }, (_, i) => ({ projectId: P, connectionId: CONN, at: new Date(clock.getTime() - i * 60e3), actor: { kind: 'user' }, type: 'field_written' })));
    await assert.rejects(taskService.apply({ projectId: P, taskId: task._id, userId: OWNER }), (e) => e.code === 'SITE_WRITE_LIMIT');
    await WeeklyTaskEvent.deleteMany({ type: 'field_written' });
    // A live lock held by another process.
    await WeeklySiteLock.create({ key: `site:${CONN}`, holder: 'other:1', expiresAt: new Date(clock.getTime() + 60e3) });
    await assert.rejects(taskService.apply({ projectId: P, taskId: task._id, userId: OWNER }), (e) => e.code === 'SITE_BUSY');
    assert.equal(site.writes, 0);
    // An expired lock (crashed process) does not block.
    await WeeklySiteLock.updateOne({}, { $set: { expiresAt: new Date(clock.getTime() - 1000) } });
    const out = await taskService.apply({ projectId: P, taskId: task._id, userId: OWNER });
    assert.equal(out.task.status, 'applied');
  });

  test('a change approved from the agent approvals list is mirrored onto the weekly task', async (t) => {
    if (skip(t)) return;
    const { generator, taskService, changeService } = services();
    const { plan } = await generator.generatePlan({ projectId: P, userId: OWNER });
    const task = await WeeklyTask.findOne({ planId: plan._id, catalogId: 'AUTO-TITLE', 'targets.0.url': URLS[0] });
    const pv = await taskService.preview({ projectId: P, taskId: task._id, userId: OWNER });
    const c = pv.results.find((x) => x.ok);
    await changeService.approve({ projectId: P, changeId: c.changeId, userId: OWNER });
    await changeService.execute({ projectId: P, changeId: c.changeId, userId: OWNER });
    const r = await taskService.refresh(await WeeklyTask.findById(task._id));
    assert.equal(r.status, 'applied');
  });

  test('DIY-GBP-POST: mark done -> pending until a sync -> verified when a new LIVE post appears; unmark', async (t) => {
    if (skip(t)) return;
    const { generator, taskService } = services();
    const { plan } = await generator.generatePlan({ projectId: P, userId: OWNER });
    const task = await WeeklyTask.findOne({ planId: plan._id, catalogId: 'DIY-GBP-POST' });
    await assert.rejects(taskService.preview({ projectId: P, taskId: task._id, userId: OWNER }), (e) => e.code === 'NOT_AUTO');

    let r = await taskService.markDone({ projectId: P, taskId: task._id, userId: OWNER });
    assert.equal(r.task.status, 'in_progress');
    assert.equal(r.task.verification.status, 'pending');
    r = await taskService.unmark({ projectId: P, taskId: task._id, userId: OWNER });
    assert.equal(r.task.status, 'suggested');

    await taskService.markDone({ projectId: P, taskId: task._id, userId: OWNER });
    clock = new Date('2026-12-01T12:00:00Z');
    await mongoose.connection.db.collection('business_profile_posts').insertOne({ project_id: P, business_location_id: 'LOC1', state: 'LIVE', is_deleted: false, create_time: new Date('2026-12-01T06:00:00Z'), last_seen_at: new Date('2026-12-01T11:00:00Z') });
    r = { task: await taskService.refresh(await WeeklyTask.findById(task._id)) };
    assert.equal(r.task.status, 'verified');
    assert.equal(r.task.verification.outcome.text, 'Posted on 2026-12-01');
  });

  test('without WordPress the title task is a manual fallback with the exact value', async (t) => {
    if (skip(t)) return;
    await mongoose.connection.db.collection('wordpressconnections').deleteMany({});
    const { generator, taskService } = services();
    const { plan } = await generator.generatePlan({ projectId: P, userId: OWNER });
    const task = await WeeklyTask.findOne({ planId: plan._id, catalogId: 'AUTO-TITLE', 'targets.0.url': URLS[0] }).lean();
    assert.equal(task.manualFallback, true);
    assert.equal(task.fix.channel, 'none');
    assert.match(task.explanation.steps.join(' '), /connect WordPress/i);
    assert.ok(plan.notes.some((n) => n.code === 'CONNECT_WORDPRESS'));
    await assert.rejects(taskService.preview({ projectId: P, taskId: task._id, userId: OWNER }), (e) => e.code === 'WORDPRESS_NOT_CONNECTED');
  });
});
