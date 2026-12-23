import '../../../testing/testDbGuard.js'; // refuses odito_dev / remote MongoDB in tests (must stay first)
import { describe, test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import dotenv from 'dotenv';
import mongoose from 'mongoose';

dotenv.config();

import AuthorSchemaFixPlan from '../model/AuthorSchemaFixPlan.js';
import WordPressFixRecord from '../../external_integration/model/WordPressFixRecord.js';
import AuthorPersonLedger from '../model/AuthorPersonLedger.js';
import {
  previewFix, approvePlan, applyPlan, planFingerprint, startPreview, startReverify, rollbackFixes, latestPlan, describePlan, statusFromResults, jobErrorOf,
  reverifyDuePlans, retryDelaysMs, MAX_VERIFY_RETRIES,
} from './fixPlanService.js';
import { executeIssue, rollbackIssue } from '../executor/executor.js';
import { PageCrawlError, crawlPageFresh } from './pageCrawl.js';
import { slowPipeline } from './__fixtures__/slowPipeline.js';
import { createFakeBridge } from '../executor/__fixtures__/fakeBridge.js';
import { naxonifyFacts, outlineFacts, goodAuthorFacts, clone } from '../rules/__fixtures__/facts.js';
import { createJudgments } from '../rules/judgments.js';

/** Real MongoDB on an isolated database; crawl, page facts and the Bridge are injected. */
before(async () => {
  await mongoose.connect(process.env.MONGO_URI, { serverSelectionTimeoutMS: 3000 });
  await Promise.all([AuthorSchemaFixPlan.init(), WordPressFixRecord.init(), AuthorPersonLedger.init()]);
});
after(async () => { await mongoose.connection.close(); });

const oid = () => new mongoose.Types.ObjectId();
let ids;
beforeEach(() => { ids = { projectId: oid(), connectionId: oid(), taskId: oid(), userId: oid() }; });
const judgments = { enabled: false, authorName: async () => null, knowsAbout: async () => null };

/** collect() stand-in: returns `factsNow()` and runs beforeRender like the real collector (after WP facts, before the page). */
function collector(factsNow, order) {
  return async ({ beforeRender }) => {
    order?.push('wordpress');
    if (beforeRender) await beforeRender(factsNow().page.url);
    order?.push('page');
    return clone(factsNow());
  };
}
const crawlOf = (auditIssues, order, crawledPage = null) => async ({ url }) => { order?.push(`crawl ${url}`); return { runId: 'run1', completedAt: new Date(), auditIssues, crawledPage }; };
const quietLog = { error: () => {}, warn: () => {} };
/** The owner approves the version on screen, as every apply needs. */
const approve = (plan) => approvePlan({ planId: plan.id, projectId: ids.projectId, userId: ids.userId, fingerprint: plan.fingerprint });
const preview = (deps) => previewFix({ ...ids, connection: {}, postId: 77 }, { judgments, ...deps });

describe('preview', () => {
  test('fresh crawl runs between the WordPress facts and the live page read; 23 headings -> awaiting approval', async () => {
    const order = [];
    const plan = await preview({ collect: collector(() => naxonifyFacts(), order), crawl: crawlOf([{ rule_id: 'heading_hierarchy_skipped' }], order) });
    assert.deepEqual(order, ['wordpress', 'crawl https://naxonify.com/technical-seo/', 'page']);
    assert.equal(plan.status, 'awaiting_approval');
    assert.deepEqual(plan.approval, { required: true, reasons: ['large_heading_change'], approvedAt: null });
    assert.equal(plan.issues[0].status, 'approval_required');
    const stored = await AuthorSchemaFixPlan.findById(plan.id).lean();
    assert.equal(stored.auditIssues[0].rule_id, 'heading_hierarchy_skipped');
    assert.equal(JSON.stringify(stored).includes('dry'), false, 'the Haiku dry-run record is never stored');
  });

  test('the Haiku dry run is consulted and logged on the server, but never stored or returned', async () => {
    const f = goodAuthorFacts();
    f.authors[0].display_name = 'Jane';
    f.authors[0].knows_about = [];
    f.rendered.graph.find((n) => n['@id'] === 'https://naxonify.com/author/jane-smith/').knowsAbout = [];
    const logged = [];
    const dryRun = createJudgments({ env: {}, log: (m, c) => logged.push([m, c]) });
    const plan = await previewFix({ ...ids, connection: {}, postId: 77 }, { judgments: dryRun, collect: collector(() => f), crawl: crawlOf([{ rule_id: 'author_name_bio' }, { rule_id: 'person_schema_linked' }]) });
    assert.equal(logged.length, 2, 'the dry run happened (server log)');
    const stored = await AuthorSchemaFixPlan.findById(plan.id).lean();
    for (const [what, value] of [['stored plan', stored], ['returned plan', plan], ['plan as the API shows it', describePlan(stored)]]) {
      const text = JSON.stringify(value);
      assert.equal(/dry.?run|claude-haiku|decided_by/i.test(text), false, `${what} carries no dry-run data`);
    }
  });

  test('apply refuses before approval; approve needs the exact fingerprint', async () => {
    const plan = await preview({ collect: collector(() => naxonifyFacts()), crawl: crawlOf([{ rule_id: 'heading_hierarchy_skipped' }]) });
    await assert.rejects(() => applyPlan({ planId: plan.id, projectId: ids.projectId, connection: {} }, { judgments }), (e) => e.code === 'APPROVAL_REQUIRED');
    await assert.rejects(() => approvePlan({ planId: plan.id, projectId: ids.projectId, userId: ids.userId, fingerprint: 'x' }), (e) => e.code === 'FINGERPRINT_MISMATCH');
    const ok = await approvePlan({ planId: plan.id, projectId: ids.projectId, userId: ids.userId, fingerprint: plan.fingerprint });
    assert.equal(ok.status, 'approved');
  });
});

describe('every apply needs a recorded approval of the exact version', () => {
  const small = () => outlineFacts({ headings: [[2, 'A'], [4, 'B']] });
  const noWrite = { execute: async () => { throw new Error('must not write'); } };
  const input = (plan) => ({ planId: plan.id, projectId: ids.projectId, connection: {}, userId: ids.userId });

  test('a one-heading change ("previewed", under the size limit) is refused too, before the site is read', async () => {
    const plan = await preview({ collect: collector(small), crawl: crawlOf([{ rule_id: 'heading_hierarchy_skipped' }]) });
    assert.equal(plan.status, 'previewed');
    let reads = 0;
    await assert.rejects(() => applyPlan(input(plan), { judgments, collect: async () => { reads += 1; return small(); }, ...noWrite }), (e) => e.code === 'APPROVAL_REQUIRED');
    assert.equal(reads, 0);
    assert.equal(await WordPressFixRecord.countDocuments({ taskId: ids.taskId }), 0);
  });

  test('"approved" without who / when / this fingerprint is not an approval', async () => {
    for (const patch of [{ 'approval.fingerprint': null }, { 'approval.fingerprint': 'f'.repeat(64) }, { 'approval.approvedBy': null }, { 'approval.approvedAt': null }]) {
      ids.taskId = oid();
      const plan = await preview({ collect: collector(small), crawl: crawlOf([{ rule_id: 'heading_hierarchy_skipped' }]) });
      await approve(plan);
      await AuthorSchemaFixPlan.updateOne({ _id: plan.id }, { $set: patch });
      await assert.rejects(() => applyPlan(input(plan), { judgments, collect: collector(small), ...noWrite }), (e) => e.code === 'APPROVAL_REQUIRED', JSON.stringify(patch));
    }
  });

  test('an approval needs a signed-in user', async () => {
    const plan = await preview({ collect: collector(small), crawl: crawlOf([{ rule_id: 'heading_hierarchy_skipped' }]) });
    await assert.rejects(() => approvePlan({ planId: plan.id, projectId: ids.projectId, userId: null, fingerprint: plan.fingerprint }), (e) => e.code === 'APPROVER_REQUIRED');
  });
});

describe('preview uses the stored audit (no crawl) when Odito has the page', () => {
  test('stored copy + open issues: no crawl, plan says source stored', async () => {
    const order = [];
    const stored = async ({ url }) => { order.push(`stored ${url}`); return { runId: 'stored', completedAt: new Date('2026-12-01'), auditIssues: [{ rule_id: 'heading_hierarchy_skipped' }], crawledPage: {}, source: 'stored' }; };
    const plan = await preview({ collect: collector(() => naxonifyFacts(), order), readStored: stored, crawl: async () => { throw new Error('must not crawl'); } });
    assert.ok(order.some((o) => o.startsWith('stored ')));
    assert.equal(plan.issues.find((i) => i.key === 'heading_hierarchy_skipped').status, 'approval_required');
    const saved = await AuthorSchemaFixPlan.findById(plan.id).lean();
    assert.deepEqual([saved.crawl.runId, saved.crawl.source], ['stored', 'stored']);
  });
  test('a page Odito never crawled: one fresh crawl', async () => {
    const order = [];
    const plan = await preview({ collect: collector(() => naxonifyFacts(), order), readStored: async () => null, crawl: crawlOf([{ rule_id: 'heading_hierarchy_skipped' }], order) });
    assert.ok(order.some((o) => o.startsWith('crawl ')));
    assert.equal((await AuthorSchemaFixPlan.findById(plan.id).lean()).crawl.source, 'fresh');
  });
});

describe('apply re-reads the facts and compares the fingerprint', () => {
  test('page changed since preview -> new plan awaiting approval, old superseded, nothing written', async () => {
    let facts = outlineFacts({ headings: [[2, 'A'], [4, 'B']] });
    const plan = await preview({ collect: collector(() => facts), crawl: crawlOf([{ rule_id: 'heading_hierarchy_skipped' }]) });
    assert.equal(plan.status, 'previewed');
    facts = outlineFacts({ headings: [[2, 'A'], [4, 'B (edited)']] });
    let executed = 0;
    await approve(plan);
    const res = await applyPlan({ planId: plan.id, projectId: ids.projectId, connection: {} }, { judgments, collect: collector(() => facts), execute: async () => { executed += 1; } });
    assert.equal(res.code, 'PLAN_CHANGED');
    assert.equal(executed, 0);
    assert.equal(res.plan.status, 'awaiting_approval');
    assert.deepEqual(res.plan.approval.reasons, ['plan_changed']);
    assert.equal(res.plan.replannedFrom, plan.id);
    assert.equal((await AuthorSchemaFixPlan.findById(plan.id).lean()).status, 'superseded');
  });

  test('unchanged -> applied through the executor + Bridge, then verified on a fresh reading', async () => {
    const before = outlineFacts({ headings: [[2, 'A'], [4, 'B'], [4, 'C']] });
    const bridge = createFakeBridge({ headings: before.content.headings.map((h) => ({ block_path: h.block_path, text: h.text, level: h.level })) });
    before.page.content_hash = bridge.contentHash();
    // the live page as the Bridge now stores it (levels from the fake's state)
    const live = () => {
      const f = clone(before);
      f.page.content_hash = bridge.contentHash();
      f.content.headings = f.content.headings.map((h, i) => ({ ...h, level: bridge.state.headings[i].level, tag_level: bridge.state.headings[i].level }));
      f.rendered.signals.heading_outline = f.rendered.signals.heading_outline.map((h) => ({ ...h, level: (bridge.state.headings.find((x) => x.text === h.text) || h).level }));
      return f;
    };
    const plan = await preview({ collect: collector(live), crawl: crawlOf([{ rule_id: 'heading_hierarchy_skipped' }]) });
    assert.equal(plan.status, 'previewed', 'two headings change: under the auto-apply limit');
    await approve(plan);
    const res = await applyPlan({ planId: plan.id, projectId: ids.projectId, connection: {}, userId: ids.userId }, {
      judgments, collect: collector(live), execute: (input) => executeIssue(input, { bridge }),
    });
    assert.equal(res.code, 'VERIFIED', JSON.stringify(res.plan.results));
    assert.deepEqual(bridge.state.headings.map((h) => h.level), [2, 3, 3]);
    // confirmed on the live page read back through the Bridge: applied and done, no crawl waited for
    assert.equal(res.records[0].status, 'verified');
    assert.equal(res.records[0].verification.rendered.status, 'verified');
    assert.equal(res.records[0].verification.rendered.reasonCode, 'ON_LIVE_PAGE');
    assert.deepEqual([res.plan.results[0].status, res.plan.results[0].checkedBy], ['verified', 'live_read']);
    const stored = await AuthorSchemaFixPlan.findById(plan.id).lean();
    assert.equal(stored.status, 'verified');
    assert.equal(stored.verification?.nextRetryAt ?? null, null, 'no crawl check is scheduled');
    assert.equal(stored.job.kind, 'apply');
    assert.equal(stored.job.state, 'done', 'the task\'s job slot is free for the reverify');
    // applying the same plan again is refused (it is no longer previewed/approved)
    await assert.rejects(() => applyPlan({ planId: plan.id, projectId: ids.projectId, connection: {} }, { judgments, collect: collector(live) }), (e) => e.code === 'PLAN_NOT_APPLICABLE');
  });

  test('the change is not on the live reading -> that issue is rolled back on its own', async () => {
    const facts = outlineFacts({ headings: [[2, 'A'], [4, 'B']] });
    const bridge = createFakeBridge({ headings: facts.content.headings.map((h) => ({ block_path: h.block_path, text: h.text, level: h.level })) });
    facts.page.content_hash = bridge.contentHash();
    const plan = await preview({ collect: collector(() => facts), crawl: crawlOf([{ rule_id: 'heading_hierarchy_skipped' }]) });
    let reads = 0;
    // apply's own re-read matches the preview; the post-write reading still shows the old outline (e.g. a cache the purge missed)
    await approve(plan);
    const res = await applyPlan({ planId: plan.id, projectId: ids.projectId, connection: {} }, {
      judgments, collect: async () => { reads += 1; return clone(facts); },
      execute: (input) => executeIssue(input, { bridge }), rollback: (input) => rollbackIssue(input, { bridge }), log: quietLog,
    });
    assert.equal(reads, 3, 'apply re-read, post-write check, and the reading that confirms the rollback');
    assert.equal(res.code, 'ROLLED_BACK');
    assert.match(res.plan.results[0].message, /Confirmed: the live page shows its original version again\.$/);
    assert.deepEqual(bridge.state.headings.map((h) => h.level), [2, 4], 'the content is back as it was');
    const record = await WordPressFixRecord.findById(res.records[0]._id).lean();
    assert.equal(record.status, 'rolled_back');
    assert.equal(record.verification.rendered.reasonCode, 'WRITE_NOT_ON_PAGE');
    assert.equal(record.rollback.status, 'verified', 'rollback confirmed on the live page');
    assert.equal(res.plan.results[0].autoRolledBack, true);
    assert.match(res.plan.results[0].message, /^Rolled back automatically: .*expected 3, found 4/);
  });

  test('a plan with nothing Odito can write is refused before anything is read', async () => {
    const facts = outlineFacts({ headings: [[2, 'A'], [3, 'B']] });
    const plan = await preview({ collect: collector(() => facts), crawl: crawlOf([]) });
    let reads = 0;
    await assert.rejects(() => applyPlan({ planId: plan.id, projectId: ids.projectId, connection: {} }, { judgments, collect: async () => { reads += 1; return clone(facts); } }), (e) => e.code === 'NOTHING_TO_APPLY');
    assert.equal(reads, 0);
  });
});

test('fingerprint ignores read time but not the touched schema node', () => {
  const f = naxonifyFacts();
  const issues = [{ key: 'article_schema', status: 'auto_fix', ops: [{ op: 'schema_evidence.update', entity: 'article', node_id: 'https://naxonify.com/technical-seo/#richSnippet', match: 'id', fields: { headline: 'x' } }] }];
  const a = planFingerprint(issues, f);
  assert.equal(planFingerprint(issues, { ...clone(f), collected_at: 'later' }), a);
  const g = clone(f);
  g.rendered.graph.find((n) => n['@id'] === 'https://naxonify.com/technical-seo/#richSnippet').headline = 'Edited';
  assert.notEqual(planFingerprint(issues, g), a);
  // any other node on the page counts too for a schema change; its order does not
  const other = clone(f);
  other.rendered.graph.push({ '@type': 'FAQPage', '@id': 'https://naxonify.com/technical-seo/#faq' });
  assert.notEqual(planFingerprint(issues, other), a);
  assert.equal(planFingerprint(issues, { ...clone(f), rendered: { ...clone(f).rendered, graph: clone(f).rendered.graph.reverse() } }), a);
});

// ── Step 5: jobs, reverify, rollback ──────────────────────────────────────────────────────────────

/** Two skipped levels on a Gutenberg page, wired to a fake Bridge: `live()` is the page as the Bridge now stores it. */
function headingSite() {
  const before = outlineFacts({ headings: [[2, 'A'], [4, 'B'], [4, 'C']] });
  const bridge = createFakeBridge({ headings: before.content.headings.map((h) => ({ block_path: h.block_path, text: h.text, level: h.level })) });
  before.page.content_hash = bridge.contentHash();
  const live = () => {
    const f = clone(before);
    f.page.content_hash = bridge.contentHash();
    f.content.headings = f.content.headings.map((h, i) => ({ ...h, level: bridge.state.headings[i].level, tag_level: bridge.state.headings[i].level }));
    f.rendered.signals.heading_outline = f.rendered.signals.heading_outline.map((h) => ({ ...h, level: (bridge.state.headings.find((x) => x.text === h.text) || h).level }));
    return f;
  };
  const crawledCopy = () => ({ fresh: true, graph: [], headings: bridge.state.headings.map((h) => ({ level: h.level, text: h.text })) });
  const purges = [];
  const exec = { execute: (input) => executeIssue(input, { bridge }), rollback: (input) => rollbackIssue(input, { bridge }), purge: async (connection, postId) => { purges.push(postId); }, log: quietLog };
  return { before, bridge, live, crawledCopy, exec, purges };
}

async function appliedPlan(site) {
  const plan = await preview({ collect: collector(site.live), crawl: crawlOf([{ rule_id: 'heading_hierarchy_skipped', data_path: 'headings.hierarchy' }]) });
  await approve(plan);
  const res = await applyPlan({ planId: plan.id, projectId: ids.projectId, connection: {}, userId: ids.userId }, { judgments, collect: collector(site.live), ...site.exec });
  // apply confirms the write on a live read of the page and is done: no crawl is waited for
  assert.equal(res.code, 'VERIFIED', JSON.stringify(res.plan.results));
  assert.equal(res.plan.results[0].checkedBy, 'live_read');
  return res.plan;
}

// A plan applied before apply confirmed on the live read (its rows still wait for a crawl check): the retry and
// first-check rules still apply to those.
async function awaitingPlan(site) {
  const applied = await appliedPlan(site);
  const stored = await AuthorSchemaFixPlan.findById(applied.id).lean();
  const recordId = stored.results[0].recordId;
  await AuthorSchemaFixPlan.updateOne({ _id: applied.id }, { $set: { status: 'verifying', 'results.0.status': 'verifying', 'results.0.checkedBy': null } });
  await WordPressFixRecord.updateOne({ _id: recordId }, { $set: { status: 'verifying', 'verification.rendered.status': 'pending', 'verification.rendered.reasonCode': 'AWAITING_CRAWL' } });
  return { ...applied, status: 'verifying' };
}

const reverify = async (planId, deps) => {
  const { plan, run } = await startReverify({ planId, projectId: ids.projectId, taskId: ids.taskId, connection: {} }, { judgments, ...deps });
  assert.equal(plan.job.kind, 'reverify');
  assert.equal(plan.job.state, 'running');
  return run();
};

describe('preview runs as a job: one job per task at a time', () => {
  test('planning holds the task\'s slot: a second preview is FIX_BUSY until the first finishes', async () => {
    const deps = { judgments, collect: collector(() => outlineFacts({ headings: [[2, 'A'], [4, 'B']] })), crawl: crawlOf([{ rule_id: 'heading_hierarchy_skipped' }]) };
    const started = await startPreview({ ...ids, connection: {}, postId: 77, pageUrl: 'https://naxonify.com/technical-seo/' }, deps);
    assert.equal(started.plan.status, 'planning');
    assert.deepEqual([started.plan.job.kind, started.plan.job.state], ['preview', 'running']);
    await assert.rejects(() => startPreview({ ...ids, connection: {}, postId: 77 }, deps), (e) => e.code === 'FIX_BUSY');
    const done = await started.run();
    assert.equal(done.status, 'previewed');
    const next = await startPreview({ ...ids, connection: {}, postId: 77 }, deps);
    assert.equal(next.plan.status, 'planning', 'the slot is free again');
    await next.run();
  });

  test('a finished preview frees the slot and supersedes older plans', async () => {
    const first = await preview({ collect: collector(() => outlineFacts({ headings: [[2, 'A'], [4, 'B']] })), crawl: crawlOf([{ rule_id: 'heading_hierarchy_skipped' }]) });
    const deps = { judgments, collect: collector(() => outlineFacts({ headings: [[2, 'A'], [4, 'B']] })), crawl: crawlOf([{ rule_id: 'heading_hierarchy_skipped' }]) };
    const { run } = await startPreview({ ...ids, connection: {}, postId: 77 }, deps);
    const second = await run();
    assert.equal(second.status, 'previewed');
    assert.equal(second.job.state, 'done');
    assert.equal((await AuthorSchemaFixPlan.findById(first.id).lean()).status, 'superseded');
    assert.equal((await latestPlan({ projectId: ids.projectId, taskId: ids.taskId })).id, second.id);
  });

  test('a failed crawl leaves preview_failed with a customer-safe error; an unexpected error never leaks its text', async () => {
    const busyCrawl = async () => { throw new PageCrawlError('CRAWL_BUSY', 'An audit or verification is already running for this project. Try the preview again when it has finished.'); };
    const { run } = await startPreview({ ...ids, connection: {}, postId: 77 }, { judgments, collect: collector(() => outlineFacts({ headings: [[2, 'A']] })), crawl: busyCrawl, log: quietLog });
    const failed = await run();
    assert.equal(failed.status, 'preview_failed');
    assert.equal(failed.job.error.code, 'CRAWL_BUSY');
    assert.match(failed.job.error.message, /already running/);
    const boom = async () => { throw new Error('ECONNREFUSED 10.0.0.5:27017 secret-host'); };
    const { run: run2 } = await startPreview({ ...ids, connection: {}, postId: 77 }, { judgments, collect: boom, log: quietLog });
    const failed2 = await run2();
    assert.deepEqual(failed2.job.error, { code: 'INTERNAL', message: 'Something went wrong on our side. Try again.', action: null });
    assert.equal(JSON.stringify(await AuthorSchemaFixPlan.findById(failed2.id).lean()).includes('secret-host'), false);
  });

  test('a job "running" for more than 10 minutes is shown as interrupted and does not block a new one', async () => {
    const old = new Date(Date.now() - 11 * 60 * 1000);
    const stuck = await AuthorSchemaFixPlan.create({ ...ids, postId: 77, pageUrl: 'https://naxonify.com/technical-seo/', status: 'planning', job: { kind: 'preview', state: 'running', startedAt: old } });
    const shown = describePlan(stuck);
    assert.equal(shown.status, 'preview_failed');
    assert.equal(shown.job.error.code, 'JOB_INTERRUPTED');
    const { plan } = await startPreview({ ...ids, connection: {}, postId: 77 }, { judgments });
    assert.equal(plan.status, 'planning');
    const cleared = await AuthorSchemaFixPlan.findById(stuck._id).lean();
    assert.deepEqual([cleared.status, cleared.job.state, cleared.job.error.code], ['preview_failed', 'failed', 'JOB_INTERRUPTED']);
  });
});

describe('reverify: the fresh crawl decides', () => {
  test('the rule passes on the crawl and the change is live -> verified', async () => {
    const site = headingSite();
    const applied = await appliedPlan(site);
    const plan = await reverify(applied.id, { collect: collector(site.live), crawl: crawlOf([], null, site.crawledCopy()), ...site.exec });
    assert.equal(plan.status, 'verified');
    assert.equal(plan.job.state, 'done');
    assert.equal(plan.results[0].status, 'verified');
    assert.ok(plan.verification.checkedAt);
    const record = await WordPressFixRecord.findById((await AuthorSchemaFixPlan.findById(applied.id).lean()).results[0].recordId).lean();
    assert.equal(record.status, 'verified');
    assert.equal(record.verification.rendered.status, 'verified');
    assert.ok(record.verification.rendered.fields.some((f) => f.field === 'audit rule heading_hierarchy_skipped' && f.ok));
    assert.deepEqual(site.bridge.state.headings.map((h) => h.level), [2, 3, 3]);
  });

  test('the template-heading rows of the same rule do not count against the content fix', async () => {
    const site = headingSite();
    const applied = await appliedPlan(site);
    const plan = await reverify(applied.id, { collect: collector(site.live), crawl: crawlOf([{ rule_id: 'heading_hierarchy_skipped', data_path: 'headings.hierarchy.template' }], null, site.crawledCopy()), ...site.exec });
    assert.equal(plan.status, 'verified');
  });

  test('a plan still waiting on its first crawl check (applied before live-read confirmation): the rule still fails -> rolled back on its own', async () => {
    const site = headingSite();
    const applied = await awaitingPlan(site);
    const stillOpen = [{ rule_id: 'heading_hierarchy_skipped', data_path: 'headings.hierarchy', issue_message: 'Heading hierarchy errors detected: from H3 → H5' }];
    const plan = await reverify(applied.id, { collect: collector(site.live), crawl: crawlOf(stillOpen, null, site.crawledCopy()), ...site.exec });
    assert.equal(plan.status, 'rolled_back');
    assert.equal(plan.results[0].status, 'rolled_back');
    assert.equal(plan.results[0].autoRolledBack, true);
    assert.match(plan.results[0].message, /Rolled back automatically: The audit still raises heading_hierarchy_skipped: Heading hierarchy errors detected/);
    assert.deepEqual(site.bridge.state.headings.map((h) => h.level), [2, 4, 4], 'original content restored');
    const record = await WordPressFixRecord.findById((await AuthorSchemaFixPlan.findById(applied.id).lean()).results[0].recordId).lean();
    assert.deepEqual([record.status, record.verification.rendered.reasonCode], ['rolled_back', 'AUDIT_RULE_STILL_FAILS']);
  });

  test('the crawler was served an older cached copy -> nothing decided, nothing rolled back', async () => {
    const site = headingSite();
    const applied = await awaitingPlan(site);
    const staleCopy = { fresh: true, graph: [], headings: [{ level: 2, text: 'A' }, { level: 4, text: 'B' }, { level: 4, text: 'C' }] };
    const plan = await reverify(applied.id, { collect: collector(site.live), crawl: crawlOf([{ rule_id: 'heading_hierarchy_skipped', data_path: 'headings.hierarchy' }], null, staleCopy), ...site.exec });
    assert.equal(plan.status, 'verifying');
    assert.equal(plan.results[0].status, 'verify_pending');
    assert.match(plan.results[0].message, /older copy of the page/);
    assert.equal(plan.verification.attempts, 1);
    assert.ok(plan.verification.nextRetryAt, 'a retry is scheduled');
    assert.deepEqual(site.bridge.state.headings.map((h) => h.level), [2, 3, 3], 'the fix stays');
    const record = await WordPressFixRecord.findById((await AuthorSchemaFixPlan.findById(applied.id).lean()).results[0].recordId).lean();
    assert.deepEqual([record.status, record.verification.rendered.status, record.verification.rendered.reasonCode], ['verifying', 'unverifiable', 'CRAWL_SAW_OLDER_COPY']);
    // checking again once the cache expired settles it
    const again = await reverify(applied.id, { collect: collector(site.live), crawl: crawlOf([], null, site.crawledCopy()), ...site.exec });
    assert.equal(again.status, 'verified');
  });

  test('a verified fix that fails a LATER check is only marked (needs_review), never rolled back automatically', async () => {
    const site = headingSite();
    const applied = await appliedPlan(site);
    assert.equal((await reverify(applied.id, { collect: collector(site.live), crawl: crawlOf([], null, site.crawledCopy()), ...site.exec })).status, 'verified');
    const plan = await reverify(applied.id, { collect: collector(site.live), crawl: crawlOf([{ rule_id: 'heading_hierarchy_skipped', data_path: 'headings.hierarchy' }], null, site.crawledCopy()), ...site.exec });
    assert.equal(plan.status, 'needs_review');
    assert.equal(plan.results[0].status, 'verification_failed');
    assert.match(plan.results[0].message, /Roll it back if the change is no longer wanted/);
    assert.deepEqual(site.bridge.state.headings.map((h) => h.level), [2, 3, 3]);
  });

  test('the crawl cannot run -> job failed with its code; the issue keeps waiting', async () => {
    const site = headingSite();
    const applied = await awaitingPlan(site);
    const busyCrawl = async () => { throw new PageCrawlError('CRAWL_BUSY', 'An audit or verification is already running for this project. Try the preview again when it has finished.'); };
    const plan = await reverify(applied.id, { collect: collector(site.live), crawl: busyCrawl, ...site.exec });
    assert.equal(plan.status, 'verifying');
    assert.deepEqual([plan.job.state, plan.job.error.code], ['failed', 'CRAWL_BUSY']);
  });

  test('the page caches are purged before the check crawls the page', async () => {
    const site = headingSite();
    const applied = await appliedPlan(site);
    const order = [];
    await reverify(applied.id, {
      collect: collector(site.live, order), crawl: crawlOf([], order, site.crawledCopy()), ...site.exec,
      purge: async (connection, postId) => { order.push(`purge ${postId}`); },
    });
    assert.deepEqual(order.slice(0, 3), ['purge 77', 'wordpress', `crawl ${site.before.page.url}`]);
  });

  test('a failed purge does not stop the check (the crawl bypasses caches anyway)', async () => {
    const site = headingSite();
    const applied = await appliedPlan(site);
    const plan = await reverify(applied.id, { collect: collector(site.live), crawl: crawlOf([], null, site.crawledCopy()), ...site.exec, purge: async () => { throw new Error('purge 500'); } });
    assert.equal(plan.status, 'verified');
  });

  test('a slow PAGE_SCRAPING job: reverify waits for this run\'s scrape and rules; nothing is decided or rolled back meanwhile', async () => {
    const site = headingSite();
    const applied = await awaitingPlan(site);
    const url = site.before.page.url;
    const midway = [];
    const p = slowPipeline({
      projectId: ids.projectId, url,
      oldCopy: { html: '<h2>A</h2><h4>B</h4><h4>C</h4>' }, newCopy: { html: '<h2>A</h2><h3>B</h3><h3>C</h3>' },
      openBefore: [{ rule_id: 'heading_hierarchy_skipped', data_path: 'headings.hierarchy' }], openAfter: [],
      steps: ['wait', 'wait', 'wait', 'scrape', 'wait', 'rules', 'finish'],
      onStep: async (name) => {
        const plan = await AuthorSchemaFixPlan.findById(applied.id).lean();
        const record = await WordPressFixRecord.findById(plan.results[0].recordId).lean();
        midway.push([name, plan.job.state, record.status, site.bridge.state.headings.map((h) => h.level).join('')]);
      },
    });
    const plan = await reverify(applied.id, { collect: collector(site.live), crawl: (args) => crawlPageFresh(args, p.deps), ...site.exec });
    assert.deepEqual(midway.map((m) => m.slice(1)), Array(6).fill(['running', 'verifying', '233']), 'job still running, issue waiting, change still on the page at every step until the rules ran');
    assert.equal(plan.status, 'verified');
    assert.deepEqual(site.bridge.state.headings.map((h) => h.level), [2, 3, 3]);
  });

  test('the scrape stored no new copy (CRAWL_STALE) or the crawl is too slow (CRAWL_TIMEOUT): job failed, nothing rolled back', async () => {
    for (const steps of [['wait', 'fetch_failed', 'rules', 'finish'], Array(200).fill('wait')]) {
      const site = headingSite();
      ids = { projectId: oid(), connectionId: oid(), taskId: oid(), userId: oid() };
      const applied = await awaitingPlan(site);
      const p = slowPipeline({
        projectId: ids.projectId, url: site.before.page.url, oldCopy: { html: '<h2>A</h2><h4>B</h4><h4>C</h4>' }, newCopy: { html: '' },
        openBefore: [{ rule_id: 'heading_hierarchy_skipped', data_path: 'headings.hierarchy' }], openAfter: [{ rule_id: 'heading_hierarchy_skipped', data_path: 'headings.hierarchy' }], steps,
      });
      const plan = await reverify(applied.id, { collect: collector(site.live), crawl: (args) => crawlPageFresh(args, { ...p.deps, timeoutMs: 100_000 }), ...site.exec });
      assert.equal(plan.status, 'verifying');
      assert.equal(plan.job.state, 'failed');
      assert.equal(plan.job.error.code, steps.length === 4 ? 'CRAWL_STALE' : 'CRAWL_TIMEOUT');
      assert.equal(plan.results[0].status, 'verify_pending');
      assert.equal(plan.verification.attempts, 1);
      assert.deepEqual(site.bridge.state.headings.map((h) => h.level), [2, 3, 3], 'the change stays');
    }
  });

  test('only an applied plan can be checked; a second check while one runs is FIX_BUSY', async () => {
    const site = headingSite();
    const fresh = await preview({ collect: collector(site.live), crawl: crawlOf([{ rule_id: 'heading_hierarchy_skipped' }]) });
    await assert.rejects(() => startReverify({ planId: fresh.id, projectId: ids.projectId, connection: {} }, { judgments }), (e) => e.code === 'PLAN_NOT_VERIFIABLE');
    await approve(fresh);
    const applied = await applyPlan({ planId: fresh.id, projectId: ids.projectId, connection: {} }, { judgments, collect: collector(site.live), ...site.exec });
    await startReverify({ planId: applied.plan.id, projectId: ids.projectId, connection: {} }, { judgments });
    await assert.rejects(() => startReverify({ planId: applied.plan.id, projectId: ids.projectId, connection: {} }, { judgments }), (e) => e.code === 'FIX_BUSY');
    await assert.rejects(() => rollbackFixes({ projectId: ids.projectId, taskId: ids.taskId, issueKeys: ['heading_hierarchy_skipped'], connection: {} }, { ...site.exec }), (e) => e.code === 'FIX_BUSY');
  });
});

describe('manual rollback per issue', () => {
  test('rolls back the issue, frees the slot, and a second rollback says already rolled back', async () => {
    const site = headingSite();
    const applied = await appliedPlan(site);
    await reverify(applied.id, { collect: collector(site.live), crawl: crawlOf([], null, site.crawledCopy()), ...site.exec });
    const res = await rollbackFixes({ projectId: ids.projectId, taskId: ids.taskId, issueKeys: ['heading_hierarchy_skipped'], connection: {}, userId: ids.userId }, site.exec);
    assert.deepEqual(res.results, [{ issueKey: 'heading_hierarchy_skipped', status: 'rolled_back', message: 'Rolled back.' }]);
    assert.equal(res.plan.status, 'rolled_back');
    assert.equal(res.plan.results[0].autoRolledBack, false);
    assert.deepEqual([res.plan.job.kind, res.plan.job.state], ['rollback', 'done']);
    assert.deepEqual(site.bridge.state.headings.map((h) => h.level), [2, 4, 4]);
    const again = await rollbackFixes({ projectId: ids.projectId, taskId: ids.taskId, issueKeys: ['heading_hierarchy_skipped'], connection: {} }, site.exec);
    assert.equal(again.alreadyRolledBack, true);
    await assert.rejects(() => rollbackFixes({ projectId: ids.projectId, taskId: ids.taskId, issueKeys: ['article_schema'], connection: {} }, site.exec), (e) => e.code === 'NOTHING_TO_ROLL_BACK');
  });

  test('another task\'s or project\'s fixes are never touched', async () => {
    const site = headingSite();
    await appliedPlan(site);
    await assert.rejects(() => rollbackFixes({ projectId: ids.projectId, taskId: oid(), issueKeys: ['heading_hierarchy_skipped'], connection: {} }, site.exec), (e) => e.code === 'NOTHING_TO_ROLL_BACK');
    await assert.rejects(() => rollbackFixes({ projectId: oid(), taskId: ids.taskId, issueKeys: ['heading_hierarchy_skipped'], connection: {} }, site.exec), (e) => e.code === 'NOTHING_TO_ROLL_BACK');
    assert.deepEqual(site.bridge.state.headings.map((h) => h.level), [2, 3, 3]);
  });
});

test('the plan shows the heading outline before and after the planned changes', async () => {
  const site = headingSite();
  const plan = await preview({ collect: collector(site.live), crawl: crawlOf([{ rule_id: 'heading_hierarchy_skipped', data_path: 'headings.hierarchy' }]) });
  assert.deepEqual(plan.outline.before.map((h) => [h.level, h.text]), [[2, 'A'], [4, 'B'], [4, 'C']]);
  assert.deepEqual(plan.outline.after.map((h) => [h.level, h.text, h.changed]), [[2, 'A', false], [3, 'B', true], [3, 'C', true]]);
  assert.equal(plan.outline.changes, 2);
});

describe('after apply: no automatic crawl', () => {
  test('an optional crawl check that cannot finish leaves the applied fix as it is and schedules no retry', async () => {
    const site = headingSite();
    const applied = await appliedPlan(site);
    const plan = await reverify(applied.id, { collect: collector(site.live), crawl: async () => { throw new PageCrawlError('CRAWL_TIMEOUT', 'The fresh crawl of the page did not finish in time.', 504); }, ...site.exec });
    assert.deepEqual([plan.status, plan.results[0].status, plan.results[0].checkedBy], ['verified', 'verified', 'live_read']);
    assert.equal(plan.verification.nextRetryAt, null, 'no automatic crawl later');
    assert.deepEqual(await reverifyDuePlans({ resolveConnection: async () => ({}), where: { projectId: ids.projectId } }, { judgments }), []);
    assert.deepEqual(site.bridge.state.headings.map((h) => h.level), [2, 3, 3], 'the fix stays');
  });

  test('an optional crawl check that still sees the rule failing marks it for review; it never rolls back on its own', async () => {
    const site = headingSite();
    const applied = await appliedPlan(site);
    const stillOpen = [{ rule_id: 'heading_hierarchy_skipped', data_path: 'headings.hierarchy', issue_message: 'Heading hierarchy errors detected: from H3 → H5' }];
    const plan = await reverify(applied.id, { collect: collector(site.live), crawl: crawlOf(stillOpen, null, site.crawledCopy()), ...site.exec });
    assert.equal(plan.status, 'needs_review');
    assert.deepEqual(site.bridge.state.headings.map((h) => h.level), [2, 3, 3], 'nothing rolled back');
  });
});

describe('undecided checks: retried 3 times with backoff, then verify_failed (never a rollback or a pass)', () => {
  test('crawl keeps failing: retries at +2, +10, +30 min, then verify_failed shown to the owner; a later manual check settles it', async () => {
    const site = headingSite();
    const applied = await awaitingPlan(site);
    const t0 = Date.now();
    let clock = t0;
    const now = () => new Date(clock);
    const failing = async () => { throw new PageCrawlError('CRAWL_TIMEOUT', 'The fresh crawl of the page did not finish in time.', 504); };
    const deps = { judgments, now, collect: collector(site.live), crawl: failing, ...site.exec };
    const connections = [];
    const resolveConnection = async (plan) => { connections.push(String(plan._id)); return {}; };

    let plan = await reverify(applied.id, deps);
    assert.deepEqual([plan.status, plan.results[0].status, plan.verification.attempts], ['verifying', 'verify_pending', 1]);
    assert.equal(new Date(plan.verification.nextRetryAt).getTime(), t0 + 2 * 60_000);
    assert.match(plan.results[0].message, /^Not checked yet: The fresh crawl of the page did not finish in time\. Odito checks again automatically\.$/);

    clock = t0 + 60_000;
    assert.deepEqual(await reverifyDuePlans({ resolveConnection, where: { projectId: ids.projectId } }, deps), [], 'not due yet');
    const delays = [];
    for (const [i, delay] of [[2, 10], [3, 30]]) {
      clock = new Date((await AuthorSchemaFixPlan.findById(applied.id).lean()).verification.nextRetryAt).getTime();
      [plan] = await reverifyDuePlans({ resolveConnection, where: { projectId: ids.projectId } }, deps);
      assert.equal(plan.verification.attempts, i);
      delays.push((new Date(plan.verification.nextRetryAt).getTime() - clock) / 60_000);
      assert.equal(delays.at(-1), delay);
    }
    clock = new Date((await AuthorSchemaFixPlan.findById(applied.id).lean()).verification.nextRetryAt).getTime();
    [plan] = await reverifyDuePlans({ resolveConnection, where: { projectId: ids.projectId } }, deps);
    assert.equal(plan.verification.attempts, 4, '1 check + 3 retries');
    assert.equal(plan.verification.nextRetryAt, null, 'no more automatic retries');
    assert.equal(plan.status, 'needs_review');
    assert.equal(plan.results[0].status, 'verify_failed');
    assert.match(plan.results[0].message, /^Odito could not check this change after 4 tries \(The fresh crawl of the page did not finish in time\)\. The change is still on your site: check again, or roll it back\.$/);
    assert.equal(connections.length, 3);
    assert.deepEqual(site.bridge.state.headings.map((h) => h.level), [2, 3, 3], 'never rolled back on a failed scrape');
    const record = await WordPressFixRecord.findById((await AuthorSchemaFixPlan.findById(applied.id).lean()).results[0].recordId).lean();
    assert.equal(record.status, 'verifying', 'never passed on an undecided check');

    clock += 60 * 60_000;
    assert.deepEqual(await reverifyDuePlans({ resolveConnection, where: { projectId: ids.projectId } }, deps), [], 'verify_failed is not retried on its own');
    const settled = await reverify(applied.id, { ...deps, crawl: crawlOf([], null, site.crawledCopy()) });
    assert.deepEqual([settled.status, settled.results[0].status, settled.verification.attempts, settled.verification.nextRetryAt], ['verified', 'verified', 0, null]);
  });

  test('a site that cannot be reached for the scheduled check counts as an undecided attempt', async () => {
    const site = headingSite();
    const applied = await awaitingPlan(site);
    let clock = Date.now();
    const deps = { judgments, now: () => new Date(clock), collect: collector(site.live), crawl: async () => { throw new PageCrawlError('CRAWL_STALE', 'The crawler could not fetch a new copy of the page.', 502); }, ...site.exec };
    await reverify(applied.id, deps);
    clock += 2 * 60_000;
    const [plan] = await reverifyDuePlans({ resolveConnection: async () => { throw new Error('ECONNREFUSED'); }, where: { projectId: ids.projectId } }, deps);
    assert.equal(plan.verification.attempts, 2);
    assert.equal(plan.verification.lastError.code, 'SITE_UNREACHABLE');
    assert.equal(plan.results[0].status, 'verify_pending');
  });

  test('retry delays are configurable', () => {
    assert.deepEqual(retryDelaysMs({}), [120000, 600000, 1800000]);
    assert.deepEqual(retryDelaysMs({ AUTHOR_FIX_REVERIFY_BACKOFF_MS: '1000, 2000,3000' }), [1000, 2000, 3000]);
    assert.equal(MAX_VERIFY_RETRIES, 3);
  });
});

describe('rollback is confirmed on the live page; apply and rollback are safe to repeat', () => {
  test('rollback: the live reading after it shows the original page -> confirmed', async () => {
    const site = headingSite();
    const applied = await appliedPlan(site);
    await reverify(applied.id, { collect: collector(site.live), crawl: crawlOf([], null, site.crawledCopy()), ...site.exec });
    const rb = await rollbackFixes({ projectId: ids.projectId, taskId: ids.taskId, issueKeys: ['heading_hierarchy_skipped'], connection: {} }, { judgments, collect: collector(site.live), ...site.exec });
    assert.equal(rb.results[0].status, 'rolled_back');
    assert.match(rb.results[0].message, /Confirmed: the live page shows its original version again\.$/);
    const record = await WordPressFixRecord.findById((await AuthorSchemaFixPlan.findById(applied.id).lean()).results[0].recordId).lean();
    assert.equal(record.rollback.status, 'verified');
    assert.ok(record.rollback.restoredFields.length > 0, 'the rollback\'s own fields are kept (not overwritten by the confirmation)');
  });

  test('rollback: the live page still shows the change (a cache) -> rolled back but not confirmed; the next check confirms it', async () => {
    const site = headingSite();
    const applied = await appliedPlan(site);
    const written = clone(site.live());
    const rb = await rollbackFixes({ projectId: ids.projectId, taskId: ids.taskId, issueKeys: ['heading_hierarchy_skipped'], connection: {} }, { judgments, collect: async () => clone(written), ...site.exec });
    assert.match(rb.results[0].message, /The live page still shows Odito's change/);
    let record = await WordPressFixRecord.findById((await AuthorSchemaFixPlan.findById(applied.id).lean()).results[0].recordId).lean();
    assert.equal(record.rollback.status, 'applied');
    const plan = await reverify(applied.id, { collect: collector(site.live), crawl: crawlOf([{ rule_id: 'heading_hierarchy_skipped', data_path: 'headings.hierarchy' }], null, site.crawledCopy()), ...site.exec });
    assert.equal(plan.status, 'rolled_back');
    assert.match(plan.results[0].message, /Confirmed: the live page shows its original version again\.$/);
    record = await WordPressFixRecord.findById(record._id).lean();
    assert.equal(record.rollback.status, 'verified');
  });

  test('apply twice: the second call writes nothing (the plan is no longer applicable)', async () => {
    const site = headingSite();
    const applied = await appliedPlan(site);
    const writes = site.bridge.calls?.length ?? null;
    await assert.rejects(
      () => applyPlan({ planId: applied.id, projectId: ids.projectId, connection: {}, userId: ids.userId }, { judgments, collect: collector(site.live), ...site.exec }),
      (e) => e.code === 'PLAN_NOT_APPLICABLE',
    );
    if (writes !== null) assert.equal(site.bridge.calls.length, writes);
    assert.deepEqual(site.bridge.state.headings.map((h) => h.level), [2, 3, 3]);
    assert.equal(await WordPressFixRecord.countDocuments({ taskId: ids.taskId }), 1, 'one fix record, not two');
  });

  test('two applies at the same time: one writes, the other is refused', async () => {
    const site = headingSite();
    const plan = await preview({ collect: collector(site.live), crawl: crawlOf([{ rule_id: 'heading_hierarchy_skipped', data_path: 'headings.hierarchy' }]) });
    await approve(plan);
    const go = () => applyPlan({ planId: plan.id, projectId: ids.projectId, connection: {}, userId: ids.userId }, { judgments, collect: collector(site.live), ...site.exec });
    const out = await Promise.allSettled([go(), go()]);
    assert.equal(out.filter((o) => o.status === 'fulfilled').length, 1);
    assert.ok(['PLAN_CHANGED_CONCURRENTLY', 'FIX_BUSY', 'PLAN_NOT_APPLICABLE'].includes(out.find((o) => o.status === 'rejected').reason.code));
    assert.equal(await WordPressFixRecord.countDocuments({ taskId: ids.taskId }), 1);
    assert.deepEqual(site.bridge.state.headings.map((h) => h.level), [2, 3, 3]);
  });
});

test('plan status from per-issue results', () => {
  const s = (...statuses) => statusFromResults(statuses.map((status) => ({ status })));
  assert.equal(s('verifying', 'verified'), 'verifying');
  assert.equal(s('applied'), 'verifying');
  assert.equal(s('verified', 'verification_failed'), 'needs_review');
  assert.equal(s('apply_uncertain'), 'needs_review');
  assert.equal(s('verified', 'verified'), 'verified');
  assert.equal(s('verified', 'rolled_back'), 'partially_verified');
  assert.equal(s('rolled_back', 'apply_failed'), 'rolled_back');
  assert.equal(s('conflict_detected'), 'failed');
  assert.equal(s('skipped'), 'failed');
});

test('job errors: known codes pass through, anything else is INTERNAL', () => {
  assert.equal(jobErrorOf(new PageCrawlError('CRAWL_TIMEOUT', 'The fresh crawl of the page did not finish in time.')).code, 'CRAWL_TIMEOUT');
  assert.equal(jobErrorOf(Object.assign(new Error('x'), { code: 'E_SECRET' })).code, 'INTERNAL');
});
