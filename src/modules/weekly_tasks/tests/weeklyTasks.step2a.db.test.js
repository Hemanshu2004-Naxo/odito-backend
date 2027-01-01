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
import WeeklyTaskSettings from '../model/WeeklyTaskSettings.js';
import AgentChange from '../../agent/model/AgentChange.js';
import { createChangeService } from '../../agent/service/changeService.js';
import { WriterError } from '../../agent/tools/writerContract.js';
import { createWeeklyTaskService } from '../service/taskService.js';
import { createGenerator } from '../service/generator.js';
import { weeklyConfig } from '../config.js';

// Step 2A end to end on a THROWAWAY local MongoDB (random name, dropped at the end) with the REAL AgentChange service,
// a fake WordPress site (titles, metas, media library in memory), a fake AI Agent runner and no network.
dotenv.config();
const DB_NAME = `odito_weekly_2a_test_${crypto.randomBytes(4).toString('hex')}`;
let up = false;
before(async () => {
  try {
    const uri = process.env.MONGO_URI || 'mongodb://127.0.0.1:27017';
    if (!/localhost|127\.0\.0\.1/.test(uri)) throw new Error('not local');
    await mongoose.connect(uri, { dbName: DB_NAME, serverSelectionTimeoutMS: 1500 });
    await Promise.all([WeeklyPlan.init(), WeeklyTask.init(), WeeklyTaskEvent.init(), WeeklySiteLock.init(), WeeklyTaskSettings.init(), AgentChange.init()]);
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
const CONN = new mongoose.Types.ObjectId();
const HOST = 'https://www.shop.example';
const url = (p) => `${HOST}${p}`;
const IMG = (n) => url(`/wp-content/uploads/2025/12/pic-${n}.webp`);
const META_PAGES = ['/m1', '/m2'];
let clock = new Date('2026-11-30T10:00:00Z');
const now = () => new Date(clock);
const at = (iso) => { clock = new Date(iso); };

// ── fake WordPress site ───────────────────────────────────────────────────────────────────────────────────────────
const site = { posts: new Map(), media: new Map(), writes: 0 };
function resetSite() {
  site.posts = new Map([['/m1', { title: 'Page m1 title that is fine as it is', meta: 'Short' }], ['/m2', { title: 'Page m2 title that is fine as it is', meta: '' }], ['/ctr', { title: 'Ctr page', meta: 'Old description' }], ['/other', { title: 'Other page', meta: 'x' }]]);
  site.media = new Map([[130, { alt: '', file: '2025/12/pic-1.webp' }], [131, { alt: '', file: '2025/12/pic-2.webp' }], [132, { alt: '', file: '2025/12/unrelated.webp' }]]);
  site.writes = 0;
}
const pathOf = (u) => new URL(u).pathname.replace(/\/$/, '') || '/';
function fieldWriter(tool, field) {
  return {
    tool,
    async resolveTarget(_s, raw) {
      const p = pathOf(raw.url);
      if (!site.posts.has(p)) throw new WriterError('refused', 'PAGE_NOT_RESOLVED', 'no');
      return { type: 'page', id: p, url: raw.url, field };
    },
    validate(v) { if (typeof v !== 'string' || !v) throw new WriterError('refused', 'VALUE_OUT_OF_BOUNDS', 'bad'); },
    minBridgeVersion: () => '1.5.0', conditionalWrites: () => true,
    async readLive(_s, t) { return site.posts.get(t.id)[field] ?? ''; },
    async write(_s, t, v, { expected }) { if ((site.posts.get(t.id)[field] ?? '') !== (expected ?? '')) throw new WriterError('conflict', 'C', 'c'); site.posts.get(t.id)[field] = v; site.writes += 1; return { conditional: true }; },
    async restore(_s, t, v, { expected }) { if ((site.posts.get(t.id)[field] ?? '') !== (expected ?? '')) throw new WriterError('conflict', 'C', 'c'); site.posts.get(t.id)[field] = v; return { conditional: true }; },
  };
}
const altWriter = {
  tool: 'image_alt',
  async resolveTarget(_s, raw) {
    const id = Number(raw.attachmentId);
    const m = site.media.get(id);
    if (!m) throw new WriterError('refused', 'INVALID_TARGET', 'no');
    return { type: 'attachment', id, url: raw.url, field: 'alt', file: m.file };
  },
  validate(v) { if (typeof v !== 'string' || !v) throw new WriterError('refused', 'VALUE_OUT_OF_BOUNDS', 'bad'); },
  minBridgeVersion: () => '1.5.0', conditionalWrites: () => true,
  async readLive(_s, t) { return site.media.get(t.id).alt; },
  async write(_s, t, v) { site.media.get(t.id).alt = v; site.writes += 1; return { conditional: true }; },
  async restore(_s, t, v) { site.media.get(t.id).alt = v; return { conditional: true }; },
};
const siteContext = async (projectId) => ({ projectId: String(projectId), connection: { _id: CONN, site_url: HOST }, bridge: { installed: true, version: '1.7.0' } });

// ── fake AI Agent: a runner that records runs, and a Run model over them ──────────────────────────────────────────
const agent = { runs: [], texts: [], weeklyTaskIds: [], maxProposals: [] };
const match = (r, f) => String(r.projectId) === String(f.projectId) && (!f.$or || f.$or.some((o) => (o._id && String(r._id) === String(o._id)) || (o.conversationId && String(r.conversationId) === String(o.conversationId))));
const RunModel = {
  find: (f) => ({ lean: async () => agent.runs.filter((r) => match(r, f)) }),
  findOne: (f) => ({ sort: () => ({ lean: async () => agent.runs.filter((r) => match(r, f)).at(-1) || null }) }),
};
const agentRunner = {
  customTextMaxChars: 1000,
  async startRun({ projectId, task, weeklyTaskId = null }) {
    const _id = new mongoose.Types.ObjectId();
    agent.runs.push({ _id, projectId, conversationId: null });
    agent.texts.push(task.text);
    agent.maxProposals.push(task.maxProposals);
    agent.weeklyTaskIds.push(weeklyTaskId);
    return { runId: _id, run: { conversationId: null } };
  },
};

function services() {
  // The Claude layer is OFF in these tests (no real API call); weeklyTasks.step2b tests cover it with a fake client.
  const config = { ...weeklyConfig({ WEEKLY_TASKS_LLM_ENABLED: 'false' }), writeSpacingMs: 0 };
  const changeService = createChangeService({ writers: { meta_title: fieldWriter('meta_title', 'title'), meta_description: fieldWriter('meta_description', 'meta'), image_alt: altWriter }, siteContext, now, log: {} });
  const taskService = createWeeklyTaskService({ changeService, ChangeModel: AgentChange, RunModel, agentRunner, siteContext, config, now, sleep: async () => {} });
  const generator = createGenerator({ config, now, taskService });
  return { changeService, taskService, generator };
}

async function seed() {
  const db = mongoose.connection.db;
  await Promise.all((await db.listCollections().toArray()).map((c) => db.collection(c.name).deleteMany({})));
  await db.collection('users').insertOne({ _id: OWNER, timezone: 'Asia/Kolkata', subscription: { plan: 'premium', status: 'active' } });
  await db.collection('seoprojects').insertOne({ _id: P, user_id: OWNER, main_url: `${HOST}/`, project_name: 'Shop', status: 'active' });
  await db.collection('audit_runs').insertOne({ projectId: P, completedAt: new Date('2026-11-29T08:00:00Z') });
  await db.collection('wordpressconnections').insertOne({ _id: CONN, project_id: P, status: 'connected', site_url: HOST });
  await db.collection('seo_page_issues').insertMany([
    { projectId: P, issue_code: 'meta_description_too_short', status: 'open', severity: 'medium', page_url: url('/m1'), before_snapshot: { metaDescription: 'Short' } },
    { projectId: P, issue_code: 'meta_description_missing', status: 'open', severity: 'high', page_url: url('/m2'), before_snapshot: { metaDescription: null } },
    { projectId: P, issue_code: 'images_missing_alt_text', status: 'open', severity: 'medium', page_url: url('/m1'), before_snapshot: { src: IMG(1), wpAttachmentId: 130, altState: 'missing', resourceKind: 'wp_media' } },
    { projectId: P, issue_code: 'images_missing_alt_text', status: 'open', severity: 'medium', page_url: url('/m2'), before_snapshot: { src: IMG(2), wpAttachmentId: 132, altState: 'missing', resourceKind: 'wp_media' } }, // wrong class: file differs
    { projectId: P, issue_code: 'images_missing_alt_text', status: 'open', severity: 'medium', page_url: url('/m2'), before_snapshot: { src: 'https://www.facebook.com/tr?id=1', altState: 'missing' } },
    { projectId: P, issue_code: '4xx_error_pages', status: 'open', severity: 'medium', page_url: url('/other') },
    { projectId: P, issue_code: 'broken_links', status: 'open', severity: 'high', page_url: url('/m1'), context: { broken_links: [{ url: url('/gone'), status_code: 404 }] } }, // removed rule: must be ignored
  ]);
  await db.collection('seo_page_data').insertMany([...META_PAGES, '/ctr', '/other'].map((p) => ({
    projectId: P, url: url(p), title: site.posts.get(p).title, meta_tags: { description: [site.posts.get(p).meta], robots: ['index, follow'] }, scraped_at: '2026-11-29T07:00:00.000000', desktop_status: 200,
    images: p === '/m1' ? [{ src: IMG(1), alt: '' }] : [],
  })));
  await db.collection('googleconnections').insertMany([{ project_id: P, purpose: 'search_console', status: 'active' }, { project_id: P, purpose: 'business_profile', status: 'active', business_location_id: 'LOC1' }]);
  await db.collection('search_console_data').insertOne({ project_id: P, page_url: url('/ctr'), impressions: 900, clicks: 9, ctr: 0.01, position: 3.1, fetched_at: new Date('2026-11-29T09:00:00Z'), date_range: { start_date: new Date('2026-11-01'), end_date: new Date('2026-11-28') } });
  await db.collection('business_profile_posts').insertOne({ project_id: P, business_location_id: 'LOC1', state: 'LIVE', is_deleted: false, create_time: new Date('2026-11-27T00:00:00Z'), last_seen_at: new Date('2026-11-29T09:00:00Z') });
  const rv = (i, stars, replied) => ({ _id: new mongoose.Types.ObjectId(), project_id: P, business_location_id: 'LOC1', is_deleted: false, star_rating: stars, review_create_time: new Date(Date.UTC(2026, 10, 10 + i)), reply: replied ? { comment: 'Thanks!' } : null, last_seen_at: new Date('2026-11-29T09:00:00Z') });
  await db.collection('business_profile_reviews').insertMany([rv(0, 1, false), rv(1, 5, false), rv(2, 5, true)]);
  await db.collection('seo_rankings_current').insertOne({ project_id: P, keywords: [{ keyword: 'shop guide', current_rank: 15, prev_week_rank: 9, ranking_urls: [{ rank: 15, url: url('/rank') }], desktop_scan: { status: 'success', rank_stale: false, last_successful_scan_at: new Date('2026-11-29T05:00:00Z') } }] });
}

/** Simulates the weekly data refresh (crawl, syncs, rank scan) at the current clock, so multi-week tests stay fresh. */
async function refreshData() {
  const db = mongoose.connection.db;
  const t = new Date(clock.getTime() - 3600e3);
  await db.collection('audit_runs').insertOne({ projectId: P, completedAt: t });
  await db.collection('business_profile_reviews').updateMany({ project_id: P }, { $set: { last_seen_at: t } });
  await db.collection('business_profile_posts').updateMany({ project_id: P }, { $set: { last_seen_at: t } });
  await db.collection('search_console_data').updateMany({ project_id: P }, { $set: { fetched_at: t } });
  await db.collection('seo_rankings_current').updateOne({ project_id: P }, { $set: { 'keywords.0.desktop_scan.last_successful_scan_at': t } });
}

const byCat = async (planId) => Object.fromEntries((await WeeklyTask.find({ planId })).map((t) => [t.catalogId, t]));

describe('Step 2A on a real local MongoDB', () => {
  beforeEach(async () => { at('2026-11-30T10:00:00Z'); resetSite(); agent.runs = []; agent.texts = []; agent.weeklyTaskIds = []; agent.maxProposals = []; if (up) await seed(); });

  test('all MVP types are generated (dev only with includeDev); fake pixel excluded', async (t) => {
    if (skip(t)) return;
    const { generator } = services();
    await WeeklyTaskSettings.create({ projectId: P, includeDev: true, maxTasks: 8 });
    const { plan } = await generator.generatePlan({ projectId: P, userId: OWNER });
    const cats = (await WeeklyTask.find({ planId: plan._id })).map((x) => x.catalogId).sort();
    assert.deepEqual(cats, ['AUTO-ALT', 'AUTO-CTR', 'AUTO-META', 'DEV-BROKEN-LINKS', 'DIY-RANK-DROP', 'DIY-REVIEW-REPLY']);
    const tasks = await byCat(plan._id);
    assert.deepEqual(tasks['DEV-BROKEN-LINKS'].targets.map((x) => x.url), [url('/other')]);
    assert.deepEqual(tasks['AUTO-ALT'].targets.map((x) => x.refId).sort(), ['130', '132']);
    assert.equal(tasks['DIY-REVIEW-REPLY'].targets.length, 2);
    assert.equal(tasks['DIY-RANK-DROP'].evidence.values.drop, 6);
    assert.match(tasks['DIY-RANK-DROP'].explanation.title, /#9 → #15/);
  });

  test('AUTO-META, AUTO-CTR (title only) and AUTO-ALT (identity guard) through the real change service; verification', async (t) => {
    if (skip(t)) return;
    const { generator, taskService } = services();
    const { plan } = await generator.generatePlan({ projectId: P, userId: OWNER });
    const tasks = await byCat(plan._id);

    const meta = 'A clear description of page m-one that tells visitors exactly what they will find there.';
    const meta2 = 'A clear description of page m-two that tells visitors exactly what they will find there.';
    let pv = await taskService.preview({ projectId: P, taskId: tasks['AUTO-META']._id, values: { [url('/m1')]: meta, [url('/m2')]: meta2 }, userId: OWNER });
    assert.equal(pv.results.filter((r) => r.ok).length, 2);
    await taskService.approve({ projectId: P, taskId: tasks['AUTO-META']._id, changes: pv.results.map((r) => ({ changeId: r.changeId, fingerprint: r.fingerprint })), userId: OWNER });
    await taskService.apply({ projectId: P, taskId: tasks['AUTO-META']._id, userId: OWNER });
    assert.equal(site.posts.get('/m1').meta, meta);

    // CTR: only the title is given; the meta description stays unchanged.
    pv = await taskService.preview({ projectId: P, taskId: tasks['AUTO-CTR']._id, values: { [`title:${url('/ctr')}`]: 'Ctr page: compare prices and book online today' }, userId: OWNER });
    assert.deepEqual(pv.results.map((r) => [r.field, r.ok]), [['title', true]]);
    pv = await taskService.preview({ projectId: P, taskId: tasks['AUTO-CTR']._id, values: {}, userId: OWNER });
    assert.equal(pv.results.find((r) => r.ok === false)?.code, 'VALUE_REQUIRED');

    // ALT: attachment 132's media file is not the crawled file -> refused before anything is written.
    pv = await taskService.preview({ projectId: P, taskId: tasks['AUTO-ALT']._id, values: { [IMG(1)]: 'Our bright new reception area', [IMG(2)]: 'A team photo' }, userId: OWNER });
    assert.equal(pv.results.find((r) => r.url === IMG(2)).code, 'IMAGE_IDENTITY_MISMATCH');
    const okAlt = pv.results.filter((r) => r.ok);
    assert.equal(okAlt.length, 1);
    await taskService.approve({ projectId: P, taskId: tasks['AUTO-ALT']._id, changes: okAlt.map((r) => ({ changeId: r.changeId, fingerprint: r.fingerprint })), userId: OWNER });
    const applied = await taskService.apply({ projectId: P, taskId: tasks['AUTO-ALT']._id, userId: OWNER });
    assert.equal(applied.task.status, 'applied');
    assert.equal(site.media.get(130).alt, 'Our bright new reception area');
    assert.equal(site.media.get(132).alt, '');

    // A crawl after the writes: meta + alt verified.
    at('2026-12-02T10:00:00Z');
    const db = mongoose.connection.db;
    await db.collection('seo_page_data').updateOne({ url: url('/m1') }, { $set: { 'meta_tags.description': [meta], images: [{ src: IMG(1), alt: 'Our bright new reception area' }], scraped_at: '2026-12-02T08:00:00.000000' } });
    await db.collection('seo_page_data').updateOne({ url: url('/m2') }, { $set: { 'meta_tags.description': [meta2], scraped_at: '2026-12-02T08:00:00.000000' } });
    const m = await taskService.refresh(await WeeklyTask.findById(tasks['AUTO-META']._id));
    assert.equal(m.status, 'verified');
    assert.match(m.verification.outcome.text, /Meta descriptions fixed on 2 pages/);
    const a = await taskService.refresh(await WeeklyTask.findById(tasks['AUTO-ALT']._id));
    assert.equal(a.status, 'verified');
    assert.match(a.verification.outcome.text, /Alt text fixed on 1 image/);
  });

  test('skip (reason + cooldown), snooze and carry-over across weeks', async (t) => {
    if (skip(t)) return;
    const { generator, taskService } = services();
    const w1 = (await generator.generatePlan({ projectId: P, userId: OWNER })).plan;
    const t1 = await byCat(w1._id);
    await assert.rejects(taskService.skip({ projectId: P, taskId: t1['AUTO-META']._id, userId: OWNER, reason: 'nope' }), (e) => e.code === 'INVALID_REASON');
    const s = await taskService.skip({ projectId: P, taskId: t1['AUTO-META']._id, userId: OWNER, reason: 'not_relevant', note: 'We rewrite these pages next month' });
    assert.equal(s.task.status, 'skipped');
    assert.equal(s.task.skip.reason, 'not_relevant: We rewrite these pages next month');
    assert.equal(Math.round((s.task.cooldownUntil - clock) / 86400000), 28);
    const z = await taskService.snooze({ projectId: P, taskId: t1['DIY-REVIEW-REPLY']._id, userId: OWNER, weeks: 2 });
    assert.equal(z.task.status, 'snoozed');
    // AUTO-ALT stays open (not acted on) -> carried next week.

    at('2026-12-07T10:00:00Z'); // next week (IST)
    await refreshData();
    const w2 = (await generator.generatePlan({ projectId: P, userId: OWNER })).plan;
    assert.equal(w2.weekKey, '2026-W50');
    const t2 = await byCat(w2._id);
    assert.equal(t2['AUTO-META'], undefined, 'skipped targets are in cooldown');
    assert.equal(t2['DIY-REVIEW-REPLY'], undefined, 'still snoozed');
    assert.equal(String(t2['AUTO-ALT'].carriedFrom), String(t1['AUTO-ALT']._id));
    assert.equal(t2['AUTO-ALT'].carryCount, 1);
    assert.equal(String((await WeeklyTask.findById(t1['AUTO-ALT']._id)).carriedTo), String(t2['AUTO-ALT']._id));
    assert.equal(w2.counts.carried >= 1, true);

    at('2026-12-21T10:00:00Z'); // snooze over
    await refreshData();
    const w4 = (await generator.generatePlan({ projectId: P, userId: OWNER })).plan;
    const t4 = await byCat(w4._id);
    assert.equal(t4['DIY-REVIEW-REPLY'].status, 'suggested', 'a snooze that ended is carried back');
    assert.equal(String(t4['DIY-REVIEW-REPLY'].carriedFrom), String(t1['DIY-REVIEW-REPLY']._id));
  });

  test('a task carried 3 times without action is closed as skipped (stale_carry)', async (t) => {
    if (skip(t)) return;
    const { generator } = services();
    let alt = null;
    for (const [i, iso] of ['2026-11-30', '2026-12-07', '2026-12-14', '2026-12-21', '2026-12-28'].entries()) {
      at(`${iso}T10:00:00Z`);
      if (i > 0) await refreshData();
      const { plan } = await generator.generatePlan({ projectId: P, userId: OWNER });
      const now = (await byCat(plan._id))['AUTO-ALT'];
      if (i < 4) { assert.ok(now, `week ${i}: AUTO-ALT present`); assert.equal(now.carryCount, i); alt = now; } else {
        assert.equal(now, undefined, 'the 4th carry does not happen');
        const old = await WeeklyTask.findById(alt._id);
        assert.equal(old.status, 'skipped');
        assert.equal(old.skip.reason, 'stale_carry');
      }
    }
  });

  test('AI Agent handoff: conversation stored, only its proposals for the task\'s targets are linked, approve mirrors', async (t) => {
    if (skip(t)) return;
    const { generator, taskService, changeService } = services();
    const { plan } = await generator.generatePlan({ projectId: P, userId: OWNER });
    const task = (await byCat(plan._id))['AUTO-META'];
    const h = await taskService.handoffToAgent({ projectId: P, taskId: task._id, userId: OWNER });
    assert.equal(h.created, true);
    assert.match(agent.texts[0], /^Please help me fix the meta descriptions of these 2 pages:/);
    assert.equal(agent.weeklyTaskIds[0], String(task._id), 'weeklyTaskId is stored on the agent run');
    assert.match(agent.texts[0], /\n• \/m2\n• \/m1\n/);
    assert.equal(agent.maxProposals[0], 1, 'step by step: the first target only, then the agent asks before the next');
    const again = await taskService.handoffToAgent({ projectId: P, taskId: task._id, userId: OWNER });
    assert.equal(again.created, false);
    assert.equal(again.runId, h.runId);

    // The agent proposes two changes in that conversation: one for a target, one for another page.
    const runId = new mongoose.Types.ObjectId(h.runId);
    const mine = await changeService.propose({ projectId: P, tool: 'meta_description', target: { url: url('/m1') }, after: 'An agent-written description of page m-one for visitors who want the details.', proposedBy: { kind: 'agent' }, runId });
    await changeService.propose({ projectId: P, tool: 'meta_description', target: { url: url('/other') }, after: 'Not this task', proposedBy: { kind: 'agent' }, runId });
    let r = await taskService.refresh(await WeeklyTask.findById(task._id));
    assert.equal(r.fix.changes.length, 1);
    assert.equal(r.fix.changes[0].source, 'agent');
    assert.equal(String(r.fix.changes[0].changeId), String(mine.change._id));
    // Approved + executed in the agent: the board follows.
    await changeService.approve({ projectId: P, changeId: mine.change._id, userId: OWNER });
    r = await taskService.refresh(await WeeklyTask.findById(task._id));
    assert.equal(r.status, 'approved');
    await changeService.execute({ projectId: P, changeId: mine.change._id, userId: OWNER });
    r = await taskService.refresh(await WeeklyTask.findById(task._id));
    assert.equal(r.status, 'applied');
    // Undo from the weekly drawer works on the agent's change too.
    const u = await taskService.undo({ projectId: P, taskId: task._id, userId: OWNER });
    assert.equal(u.task.status, 'rolled_back');
    assert.equal(site.posts.get('/m1').meta, 'Short');

    // A chat whose last run failed (e.g. provider outage): reused while it has the task's proposals; a failed chat
    // that never proposed anything for the task is replaced by a fresh one.
    agent.runs.find((r) => String(r._id) === h.runId).status = 'failed';
    const kept = await taskService.handoffToAgent({ projectId: P, taskId: task._id, userId: OWNER });
    assert.equal(kept.created, false, 'it proposed for this task: keep the chat');
    const alt = (await byCat(plan._id))['AUTO-ALT'];
    const a1 = await taskService.handoffToAgent({ projectId: P, taskId: alt._id, userId: OWNER });
    agent.runs.find((r) => String(r._id) === a1.runId).status = 'failed';
    const fresh = await taskService.handoffToAgent({ projectId: P, taskId: alt._id, userId: OWNER });
    assert.equal(fresh.created, true, 'a failed chat with no proposals for the task is replaced');
    assert.notEqual(fresh.runId, a1.runId);
    assert.match(agent.texts.at(-1), /^Please help me add alt text to these 2 images:/);
  });

  test('DIY verifications: review replies, rank recovery, broken links after a crawl', async (t) => {
    if (skip(t)) return;
    const { generator, taskService } = services();
    await WeeklyTaskSettings.create({ projectId: P, includeDev: true, maxTasks: 8 });
    const { plan } = await generator.generatePlan({ projectId: P, userId: OWNER });
    const tasks = await byCat(plan._id);
    const db = mongoose.connection.db;

    await taskService.markDone({ projectId: P, taskId: tasks['DIY-REVIEW-REPLY']._id, userId: OWNER });
    at('2026-12-01T10:00:00Z');
    const ids = tasks['DIY-REVIEW-REPLY'].targets.map((x) => new mongoose.Types.ObjectId(x.refId));
    await db.collection('business_profile_reviews').updateMany({ _id: { $in: ids } }, { $set: { reply: { comment: 'Thank you' }, last_seen_at: new Date('2026-12-01T09:00:00Z') } });
    let r = await taskService.refresh(await WeeklyTask.findById(tasks['DIY-REVIEW-REPLY']._id));
    assert.equal(r.status, 'verified');
    assert.equal(r.verification.outcome.text, '2 of 2 replied');

    await db.collection('seo_rankings_current').updateOne({ project_id: P }, { $set: { 'keywords.0.current_rank': 8, 'keywords.0.desktop_scan.last_successful_scan_at': new Date('2026-12-01T05:00:00Z') } });
    r = await taskService.refresh(await WeeklyTask.findById(tasks['DIY-RANK-DROP']._id));
    assert.equal(r.status, 'verified');
    assert.match(r.verification.outcome.text, /#15 → #8/);

    await db.collection('audit_runs').insertOne({ projectId: P, completedAt: new Date('2026-12-01T08:00:00Z') });
    await db.collection('seo_page_issues').updateMany({ issue_code: '4xx_error_pages' }, { $set: { status: 'resolved' } });
    r = await taskService.refresh(await WeeklyTask.findById(tasks['DEV-BROKEN-LINKS']._id));
    assert.equal(r.status, 'verified');
    assert.match(r.verification.outcome.text, /Fixed on 1 page/);
  });
});
