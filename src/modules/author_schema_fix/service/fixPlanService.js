/**
 * Author & Schema Auto-Fix: preview -> (approve) -> apply -> reverify, bound to a plan fingerprint.
 *
 * PREVIEW  (background job) the last audit's stored copy + open issues for the page (a single-page crawl only when
 *          the page was never crawled: no worker load for a preview) + fresh page facts (Bridge page-facts + the live page read bypassing caches) -> rule engine -> validator. The plan
 *          and its fingerprint are stored; older unapplied plans of the task are superseded. Issues over the
 *          auto-apply limit (more than 5 headings) need approval.
 * APPROVE  a user approves exactly the fingerprint they were shown. Every apply needs it, however small the change:
 *          the approval (who, when, which fingerprint) is stored on the plan and checked by apply, not by the client.
 * APPLY    the facts are read again and the plan rebuilt. A different fingerprint means the page changed since the
 *          preview: the new plan is stored, the old one superseded, and approval is required again; nothing is
 *          written. Otherwise each issue is applied on its own (executor), then the page is read again bypassing
 *          caches (the Bridge purged them). An issue whose written values are not on that reading is rolled back on
 *          its own; the others wait for the crawl ("verifying").
 * REVERIFY (background job) the page is crawled again with the current rules (its audit issues are updated) and read
 *          again bypassing caches. An issue is verified only when the audit rule that raised it passes on that crawl
 *          and its written values are on the live page. On its FIRST check a failing issue is rolled back on its
 *          own; an issue verified earlier that fails a later check is only marked (the user decides). When the
 *          crawler was served an older cached copy (its stored copy lacks the written values) nothing is decided.
 * ROLLBACK one or more issues, by issue key, through the executor (Bridge deletes Odito's override / restores the
 *          content revision); then a reverify refreshes the page's audit issues.
 *
 * At most one job (preview / apply / reverify / rollback) runs per task: a partial unique index on the plans.
 *
 * The Haiku dry-run record never leaves the server log: it is not part of the engine output, the stored plan or
 * anything returned here.
 */
import { servicePageProblems } from '../rules/serviceNode.js';
import crypto from 'crypto';
import mongoose from 'mongoose';
import AuthorSchemaFixPlan, { POST_APPLY_STATUSES, JOB_STALE_MS } from '../model/AuthorSchemaFixPlan.js';
import WordPressFixRecord from '../../external_integration/model/WordPressFixRecord.js';
import { collectPageFacts } from '../collector/pageFactsCollector.js';
import { runEngine } from '../rules/engine.js';
import { createJudgments } from '../rules/judgments.js';
import { WRITE_OPS, EXECUTABLE_STATUSES } from '../rules/operations.js';
import { validatePlan, applySchemaOps } from '../validator.js';
import { isArticleNode, nodeById } from '../../schema-evidence/shared/schemaGraph.js';
import { executeIssue, verifyUnits, verifyRollback, rollbackIssue, FIX_TYPE } from '../executor/executor.js';
import { crawlPageFresh, readStoredAudit, readCrawledPage, PageCrawlError } from './pageCrawl.js';
import oditoSeoBridgeService from '../../external_integration/service/oditoSeoBridgeService.js';
import { recordVerdict } from './verdict.js';
import { contentOutline } from '../rules/headings.js';

export class FixPlanError extends Error {
  constructor(code, message, status = 409, extra = {}) {
    super(message);
    this.name = 'FixPlanError';
    this.code = code;
    this.status = status;
    Object.assign(this, extra);
  }
}

const EXECUTABLE = EXECUTABLE_STATUSES;
const PRE_APPLY_STATUSES = new Set(['previewed', 'awaiting_approval', 'approved']);
const SCHEMA_WRITE_OPS = new Set(['jsonld.set_type', 'jsonld.remove_node', 'jsonld.service_node', 'schema_evidence.update']);
const writesOf = (issue) => (issue.ops || []).filter((o) => WRITE_OPS.has(o.op));
const isDuplicateKey = (e) => e?.code === 11000;
const busy = () => new FixPlanError('FIX_BUSY', 'Odito is already working on this page (a preview, fix, check or rollback is running). Wait for it to finish.');
/** Fix records whose writes may be on the site and can be checked. */
const CHECKABLE_RECORD_STATUSES = ['applied', 'verifying', 'verified', 'verification_failed'];
/** Written but not verified yet: their first check may roll them back automatically. */
const FIRST_CHECK_STATUSES = new Set(['applied', 'verifying']);
const ROLLBACKABLE_RECORD_STATUSES = ['applied', 'verifying', 'verified', 'verification_failed'];
/** Executor outcomes in which nothing of the issue is left on the site. */
// A check that could not decide (the crawl failed, timed out, kept an older copy of the page, or the site could not be
// reached) is retried automatically with backoff, MAX_VERIFY_RETRIES times, then shown to the owner as verify_failed.
// Nothing is ever rolled back, or passed, on such a check.
const UNDECIDED_CRAWL_CODES = new Set(['CRAWL_STALE', 'CRAWL_TIMEOUT', 'CRAWL_FAILED', 'CRAWL_BUSY', 'CRAWL_PAGE_BUSY', 'CRAWL_QUEUE_STUCK']);
export const MAX_VERIFY_RETRIES = 3;
const DEFAULT_RETRY_DELAYS_MS = [2 * 60_000, 10 * 60_000, 30 * 60_000];
/** Retry delays (ms) after the 1st, 2nd, 3rd undecided check. AUTHOR_FIX_REVERIFY_BACKOFF_MS="120000,600000,1800000". */
export function retryDelaysMs(env = process.env) {
  const parsed = String(env.AUTHOR_FIX_REVERIFY_BACKOFF_MS || '').split(',').map((x) => x.trim()).filter(Boolean).map(Number).filter((n) => Number.isFinite(n) && n >= 0);
  return parsed.length ? parsed : DEFAULT_RETRY_DELAYS_MS;
}
const AWAITING_CHECK_ROWS = new Set(['verifying', 'verify_pending', 'verify_failed']);

const NOT_APPLIED_STATUSES = new Set(['failed', 'apply_failed', 'conflict_detected', 'permission_denied', 'validation_failed', 'unsupported']);
/** Customer-safe message for a write outcome (the raw failure stays on the record / in the log). */
function writeOutcomeMessage(status) {
  switch (status) {
    case 'conflict_detected': return 'The page changed while Odito was writing, so nothing was changed. Preview the fix again.';
    case 'permission_denied': return 'WordPress refused the change. Reconnect WordPress with an administrator account.';
    case 'apply_failed': return 'The change could not be written, so nothing was changed. Try again later.';
    case 'apply_uncertain': return 'The change was sent but WordPress did not confirm it. Odito will not repeat it; check the page before trying again.';
    default: return null;
  }
}
const INTERNAL_ERROR = { code: 'INTERNAL', message: 'Something went wrong on our side. Try again.', action: null };

/** Customer-safe code + message for a failed job; anything unexpected becomes INTERNAL (details go to the log only). */
export function jobErrorOf(error) {
  const known = ['FixPlanError', 'PageCrawlError', 'PageFactsError', 'WordPressConnectionError'];
  if (known.includes(error?.name) && error.code) return { code: String(error.code), message: String(error.message || '').slice(0, 300), action: error.action || null };
  // The page analysis worker (python) did not answer or could not read the page: say so, never "something went wrong".
  // Its raw message can name internal hosts, so the owner gets fixed wording; the log keeps the details.
  if (error?.name === 'PageStructureError' && error.code) {
    const message = error.code === 'WORKER_UNAVAILABLE'
      ? 'Odito\'s page analysis service is not answering, so the page could not be read. Try again in a few minutes.'
      : 'Odito could not read this page to plan the fix. Check that the page loads, then try again.';
    return { code: String(error.code), message, action: null };
  }
  return INTERNAL_ERROR;
}

/**
 * Plan status from its per-issue results, first match wins:
 *   an issue written but not verified yet (applied / verifying)        -> verifying
 *   an issue that may still be on the site but failed a check / is uncertain -> needs_review
 *   all verified -> verified; some verified -> partially_verified
 *   none verified, something rolled back -> rolled_back; otherwise failed (nothing applied)
 */
export function statusFromResults(results) {
  const rows = (results || []).filter((r) => r.status !== 'skipped');
  if (!rows.length) return 'failed';
  if (rows.some((r) => FIRST_CHECK_STATUSES.has(r.status) || r.status === 'verify_pending')) return 'verifying';
  if (rows.some((r) => ['verification_failed', 'apply_uncertain', 'verify_failed'].includes(r.status))) return 'needs_review';
  const verified = rows.filter((r) => r.status === 'verified').length;
  if (verified === rows.length) return 'verified';
  if (verified) return 'partially_verified';
  if (rows.every((r) => r.status === 'rolled_back' || NOT_APPLIED_STATUSES.has(r.status)) && rows.some((r) => r.status === 'rolled_back')) return 'rolled_back';
  return 'failed';
}

function canonical(v) {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (v && typeof v === 'object') return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}`;
  return JSON.stringify(v ?? null);
}

/**
 * What an approval is bound to: every issue's status and write ops, plus the current state of every schema node
 * they touch (plus, for a schema change, the page's whole JSON-LD). Heading ops carry their own location, text and level.
 * Volatile facts (read time) are left out.
 */
export function planFingerprint(issues, facts) {
  const graph = facts?.rendered?.graph || [];
  const nodes = {};
  for (const issue of issues) {
    for (const op of writesOf(issue)) {
      if (!op.node_id) continue;
      const node = op.match === 'article_type' ? graph.find(isArticleNode) : nodeById(graph, op.node_id);
      nodes[op.node_id] = node || null;
    }
  }
  const body = {
    v: 2,
    post: facts?.page?.post_id ?? null,
    issues: issues.map((i) => ({ key: i.key, status: i.status, ops: writesOf(i) })),
    nodes,
    // A schema change is approved against the page's whole JSON-LD, not only the nodes it touches: any difference on the
    // live page (a new node, an edited one) means the owner is shown the new version and asked again. Order is ignored.
    ...(issues.some((i) => writesOf(i).some((o) => SCHEMA_WRITE_OPS.has(o.op))) ? { graph: graph.map(canonical).sort() } : {}),
  };
  return crypto.createHash('sha256').update(canonical(body)).digest('hex');
}

/** Engine + validator for these facts and these audit issues. */
async function buildPlan(facts, auditIssues, { projectId }, d) {
  const judgments = d.judgments || createJudgments({ ctx: { projectId: String(projectId), pageUrl: facts?.page?.url || null } });
  const plan = await d.runEngine(facts, { auditIssues, judgments });
  return d.validatePlan(facts, plan).issues;
}

function approvalOf(issues) {
  const reasons = [...new Set(issues.filter((i) => i.status === 'approval_required').map((i) => i.approval?.reason || 'approval_required'))];
  return { required: reasons.length > 0, reasons };
}

// The content headings the heading rules work on: stored post headings (Gutenberg/Classic) or the rendered
// content outline (Divi), so the before/after outline exists for every builder.
function outlineItemsOf(facts) {
  try { return contentOutline(facts || {}).items || []; } catch { return facts?.content?.headings || []; }
}

function factsSummary(facts) {
  return {
    collectedAt: facts?.collected_at || null,
    bridgeVersion: facts?.bridge_version || null,
    contentHash: facts?.page?.content_hash || null,
    seoPlugin: facts?.environment?.seo_plugin || null,
    builder: facts?.environment?.builder || null,
    outline: outlineItemsOf(facts).slice(0, 80).map((h) => ({ level: Number(h.level) || null, text: String(h.text || '').slice(0, 200) })),
    graph: graphForDisplay(facts),
  };
}

const GRAPH_DISPLAY_MAX = 150_000; // characters of JSON kept for the current/recommended schema view
function graphForDisplay(facts) {
  const graph = Array.isArray(facts?.rendered?.graph) ? facts.rendered.graph : [];
  if (!graph.length) return undefined;
  try { return JSON.stringify(graph).length <= GRAPH_DISPLAY_MAX ? graph : undefined; } catch { return undefined; }
}

const nodeKey = (graph, op) => (op.match === 'article_type' ? (graph.find(isArticleNode)?.['@id'] || op.node_id) : op.node_id);

/**
 * The page's schema now and as recommended (display only): every planned schema change applied in plan order, the same
 * simulation the validator runs. Per issue, the nodes it touches, before and after. Null when the graph was not kept.
 */
export function schemaPreviewOf(plan) {
  const before = plan?.facts?.graph;
  if (!Array.isArray(before) || !before.length) return null;
  let after = before;
  const touched = [];
  for (const issue of plan.issues || []) {
    if (!OUTLINE_STATUSES.has(issue.status)) continue;
    const ops = (issue.ops || []).filter((o) => SCHEMA_WRITE_OPS.has(o.op));
    if (!ops.length) continue;
    after = applySchemaOps(after, ops).graph;
    for (const op of ops) {
      touched.push({ issueKey: issue.key, nodeId: nodeKey(before, op) || op.node_id });
      if (op.op === 'jsonld.service_node') touched.push({ issueKey: issue.key, nodeId: op.page_node_id }); // its mainEntity link
    }
  }
  if (!touched.length) return null;
  const byIssue = {};
  for (const { issueKey, nodeId } of touched) {
    const list = (byIssue[issueKey] ||= []);
    if (list.some((n) => n.nodeId === nodeId)) continue;
    list.push({ nodeId, before: nodeById(before, nodeId) || null, after: nodeById(after, nodeId) || null });
  }
  return { before, after, byIssue };
}

const HEADING_WRITE_OPS = new Set(['heading.retag', 'builder.heading_level']);
const OUTLINE_STATUSES = new Set(['auto_fix', 'approval_required']);

/**
 * The page's heading outline before and after the planned heading changes (for the owner to review). Each change is
 * matched to the first heading with its text and current level that no other change took.
 */
export function outlineOf(plan) {
  const before = (plan?.facts?.outline || []).map((h) => ({ level: h.level, text: h.text }));
  if (!before.length) return null;
  const after = before.map((h) => ({ ...h, changed: false }));
  for (const issue of plan.issues || []) {
    if (!OUTLINE_STATUSES.has(issue.status)) continue;
    for (const op of issue.ops || []) {
      if (!HEADING_WRITE_OPS.has(op.op)) continue;
      const i = after.findIndex((h, n) => !h.changed && h.text === op.text && before[n].level === op.from);
      if (i >= 0) after[i] = { ...after[i], level: op.to, changed: true, issueKey: issue.key };
    }
  }
  return { before, after, changes: after.filter((h) => h.changed).length };
}

const isStale = (job, now) => job?.state === 'running' && job.startedAt && now - new Date(job.startedAt).getTime() > JOB_STALE_MS;
const INTERRUPTED = { code: 'JOB_INTERRUPTED', message: 'This step was interrupted (the server restarted). Start it again.', action: null };

/** The customer-facing view of a plan. A job running for too long is shown as interrupted (cleared on the next start). */
export function describePlan(plan, now = Date.now()) {
  if (!plan) return null;
  const stale = isStale(plan.job, now);
  const job = plan.job?.kind ? {
    kind: plan.job.kind,
    state: stale ? 'failed' : plan.job.state,
    startedAt: plan.job.startedAt || null,
    finishedAt: plan.job.finishedAt || null,
    error: stale ? INTERRUPTED : (plan.job.error?.code ? { code: plan.job.error.code, message: plan.job.error.message, action: plan.job.error.action || null } : null),
  } : null;
  const described = {
    id: String(plan._id),
    status: stale && plan.status === 'planning' ? 'preview_failed' : plan.status,
    fingerprint: plan.fingerprint || null,
    pageUrl: plan.pageUrl || null,
    postId: plan.postId,
    createdAt: plan.createdAt || null,
    approval: { required: Boolean(plan.approval?.required), reasons: plan.approval?.reasons || [], approvedAt: plan.approval?.approvedAt || null },
    replannedFrom: plan.replannedFrom ? String(plan.replannedFrom) : null,
    issues: (plan.issues || []).map((i) => ({
      key: i.key, ruleId: i.rule_id, status: i.status, severity: i.severity || null, reasons: i.reasons || [], notes: i.notes || [],
      ops: i.ops || [], approval: i.approval || null, validation: i.validation ? { passed: i.validation.passed, problems: i.validation.problems || [] } : null,
    })),
    results: (plan.results || []).map((r) => ({ issueKey: r.issueKey, status: r.status, message: r.message || null, autoRolledBack: Boolean(r.autoRolledBack), checkedBy: r.checkedBy || null })),
    outline: outlineOf(plan),
    schema: schemaPreviewOf(plan),
    seoPlugin: plan.facts?.seoPlugin || null,
    builder: plan.facts?.builder || null,
    verification: (plan.verification?.checkedAt || plan.verification?.attempts) ? {
      crawledAt: plan.verification.crawledAt || null,
      checkedAt: plan.verification.checkedAt || null,
      attempts: plan.verification.attempts || 0,
      maxRetries: MAX_VERIFY_RETRIES,
      nextRetryAt: plan.verification.nextRetryAt || null,
      lastError: plan.verification.lastError?.code ? { code: plan.verification.lastError.code, message: plan.verification.lastError.message } : null,
    } : null,
    job,
  };
  return { ...described, ...pageStatusOf(described) };
}

/**
 * ONE status per page, the single source for the fix card's badge and controls, the agent's fix-cards heading counts and
 * the agent's chat answer ("pages left"). Computed on read from the plan, so plans saved before it map too (an old
 * "previewed" plan with nothing to write is no_changes, never "Ready to apply").
 *   pending           no plan yet (not checked)
 *   checking          a preview is running
 *   failed            the preview or the apply failed (pageStatusReason says why)
 *   no_changes        checked: no fix applies or nothing needs to change
 *   needs_input       checked: nothing Odito can write yet; the owner must add author details (name, bio, photo) first
 *   manual            checked: the only fix is a manual step in WordPress / the theme (Odito cannot write it)
 *   ready             checked: at least one concrete change (a write op) waits for approval / apply
 *   applying          changes are being written, or written and still being checked
 *   applied_verified  written and confirmed on the live page (all, or partly with the rest rolled back)
 *   needs_review      written, but a later audit check did not confirm it (nothing was rolled back)
 *   rolled_back       written, then undone (automatically or by the owner)
 * @param {object|null} plan  a described plan (describePlan output) or null
 * @returns {{ pageStatus: string, pageStatusReason: string|null, changeCount: number }}
 */
export function pageStatusOf(plan) {
  if (!plan) return { pageStatus: 'pending', pageStatusReason: null, changeCount: 0 };
  const issues = plan.issues || [];
  const changeCount = issues.filter((i) => EXECUTABLE.has(i.status)).reduce((n, i) => n + writesOf(i).length, 0);
  const out = (pageStatus, pageStatusReason = null) => ({ pageStatus, pageStatusReason, changeCount });
  const firstReason = (list) => list.map((i) => (i.reasons || [])[0]).find((r) => typeof r === 'string' && r.trim()) || null;
  switch (plan.status) {
    case 'planning': return out('checking');
    case 'preview_failed': return out('failed', plan.job?.error?.message || 'The preview could not be finished.');
    case 'superseded': return out('pending');
    case 'applying': case 'verifying': return out('applying');
    case 'verified': case 'partially_verified': return out('applied_verified');
    case 'needs_review': return out('needs_review');
    case 'rolled_back': return out('rolled_back');
    case 'failed': return out('failed', (plan.results || []).map((r) => r.message).find(Boolean) || 'The changes could not be applied.');
    default: break; // previewed / awaiting_approval / approved: what the plan holds decides
  }
  if (changeCount > 0) return out('ready');
  const input = issues.filter((i) => ['needs_input', 'offer'].includes(i.status));
  if (input.length) return out('needs_input', firstReason(input));
  const manualOnly = issues.filter((i) => i.status === 'manual_required');
  if (manualOnly.length) return out('manual', firstReason(manualOnly));
  return out('no_changes', firstReason(issues) || 'Nothing on this page needs to change for this issue.');
}

function withDeps(deps = {}) {
  return {
    Plan: deps.Plan || AuthorSchemaFixPlan,
    Record: deps.Record || WordPressFixRecord,
    collect: deps.collect || ((input) => collectPageFacts(input, deps.collectDeps || {})),
    crawl: deps.crawl || crawlPageFresh,
    // Preview: the last audit's stored copy + open issues first (no worker load); a crawl only for a never-crawled page.
    // A caller that injects its own crawl (tests, staging E2E) gets exactly that crawl unless it injects readStored too.
    readStored: deps.readStored || (deps.crawl ? async () => null : readStoredAudit),
    runEngine: deps.runEngine || runEngine,
    validatePlan: deps.validatePlan || validatePlan,
    execute: deps.execute || ((input) => executeIssue(input, deps.executorDeps || {})),
    rollback: deps.rollback || ((input) => rollbackIssue(input, deps.executorDeps || {})),
    judgments: deps.judgments || null,
    purge: deps.purge || ((connection, postId) => oditoSeoBridgeService.purgePostCache(connection, postId)),
    env: deps.env || process.env,
    now: deps.now || (() => new Date()),
    log: deps.log || console,
  };
}

const runningJob = (kind, now) => ({ kind, state: 'running', startedAt: now, finishedAt: null, error: { code: null, message: null, action: null } });

/** Marks this task's jobs that have been "running" for too long as interrupted, so a new one can start. */
async function clearStaleJobs(taskId, d) {
  const now = d.now();
  const stale = await d.Plan.find({ taskId, 'job.state': 'running', 'job.startedAt': { $lt: new Date(now.getTime() - JOB_STALE_MS) } });
  for (const plan of stale) {
    const set = { 'job.state': 'failed', 'job.finishedAt': now, 'job.error': INTERRUPTED };
    if (plan.status === 'planning') set.status = 'preview_failed';
    // An interrupted apply may have written some issues: their records say which; reverify / rollback take it from there.
    if (plan.status === 'applying') set.status = 'verifying';
    // eslint-disable-next-line no-await-in-loop
    await d.Plan.updateOne({ _id: plan._id, 'job.state': 'running', 'job.startedAt': plan.job.startedAt }, { $set: set });
    d.log.warn?.(`[AUTHOR-FIX] job interrupted | planId=${plan._id} | kind=${plan.job.kind}`);
  }
}

/** Claims the task's single job slot on this plan; FIX_BUSY when another job of the task runs. */
async function claimJob(filter, kind, extraSet, d) {
  let claimed;
  try {
    claimed = await d.Plan.findOneAndUpdate({ ...filter, 'job.state': { $ne: 'running' } }, { $set: { ...extraSet, job: runningJob(kind, d.now()) } }, { returnDocument: 'after' });
  } catch (e) {
    if (isDuplicateKey(e)) throw busy();
    throw e;
  }
  return claimed;
}

async function finishJob(planId, set, d) {
  return d.Plan.findOneAndUpdate({ _id: planId }, { $set: { ...set, 'job.state': 'done', 'job.finishedAt': d.now() } }, { returnDocument: 'after' });
}

async function failJob(planId, status, error, d, extraSet = {}) {
  const safe = jobErrorOf(error);
  d.log.error?.(`[AUTHOR-FIX] job failed | planId=${planId} | code=${error?.code || 'INTERNAL'} | ${String(error?.message || error).slice(0, 300)}`);
  const set = { ...extraSet, 'job.state': 'failed', 'job.finishedAt': d.now(), 'job.error': safe };
  if (status) set.status = status;
  const saved = await d.Plan.findOneAndUpdate({ _id: planId }, { $set: set }, { returnDocument: 'after' });
  return describePlan(saved);
}

/**
 * Rolls one record back because its verification failed (Odito, not the user). Updates the result row in place.
 * The record must already carry its verification and status `verification_failed`.
 */
async function autoRollback(record, row, reasons, connection, d) {
  try {
    const rb = await d.rollback({ connection, recordId: record._id, userId: null });
    if (rb.status === 'rolled_back') {
      Object.assign(row, { status: 'rolled_back', autoRolledBack: true, message: `Rolled back automatically: ${reasons.slice(0, 2).join('; ')}`.slice(0, 500) });
    } else {
      Object.assign(row, { status: 'verification_failed', autoRolledBack: false, message: `Verification failed (${reasons.slice(0, 1).join('')}) and the automatic rollback met a change made since: ${(rb.conflicts || []).join(', ')}. Review the page and roll back manually.`.slice(0, 500) });
    }
  } catch (error) {
    d.log.error?.(`[AUTHOR-FIX] auto rollback failed | recordId=${record._id} | ${String(error?.message || error).slice(0, 300)}`);
    Object.assign(row, { status: 'verification_failed', autoRolledBack: false, message: `Verification failed (${reasons.slice(0, 1).join('')}) and the automatic rollback did not finish. Roll it back manually.`.slice(0, 500) });
  }
}

/**
 * Confirms a rollback on facts read after it (live page, caches bypassed): what Odito wrote is gone. Sets the record's
 * rollback stage (`verified`, or stays `applied` with the reasons) and appends the outcome to the result row.
 */
async function confirmRollback(record, row, facts, d) {
  const v = verifyRollback(record.target?.units || [], facts, { restoredFields: record.rollback?.restoredFields || [] });
  record.rollback.status = v.status === 'verified' ? 'verified' : 'applied';
  record.rollback.rendered = { status: v.status, reasonCode: v.status === 'verified' ? null : 'ROLLBACK_NOT_ON_PAGE', reasons: v.reasons, fields: v.fields, checkedAt: d.now(), attempts: (record.rollback.rendered?.attempts || 0) + 1 };
  record.markModified('rollback');
  await record.save();
  if (row) {
    const base = String(row.message || 'Rolled back.').replace(/\s*(Confirmed: .*|The live page still shows.*)$/, '');
    row.message = (v.status === 'verified'
      ? `${base} Confirmed: the live page shows its original version again.`
      : `${base} The live page still shows Odito's change (${v.reasons.slice(0, 2).join('; ')}): a cache may still hold it; check again in a few minutes.`).slice(0, 500);
  }
  return v.status;
}

/** Rolled-back records of these result rows whose rollback is not confirmed on the live page yet. */
async function unconfirmedRollbacks(results, d) {
  const ids = results.filter((r) => r.status === 'rolled_back' && r.recordId).map((r) => r.recordId);
  if (!ids.length) return [];
  return d.Record.find({ _id: { $in: ids }, fixType: FIX_TYPE, status: 'rolled_back', 'rollback.status': 'applied' });
}

/** Re-reads the live page and confirms these rollbacks; a failed read leaves them for the next check. */
async function confirmRollbacks(records, results, { connection, postId, facts = null }, d) {
  if (!records.length) return;
  let live = facts;
  try {
    if (!live) live = await d.collect({ connection, postId });
  } catch (error) {
    d.log.warn?.(`[AUTHOR-FIX] rollback confirmation read failed (next check confirms) | postId=${postId} | ${String(error?.message || error).slice(0, 200)}`);
    return;
  }
  for (const record of records) {
    // eslint-disable-next-line no-await-in-loop
    await confirmRollback(record, results.find((x) => String(x.recordId) === String(record._id)), live, d);
  }
}

/**
 * The $set for a check that could not decide: one more attempt; the rows still waiting become verify_pending (a retry
 * is scheduled with backoff) or, after MAX_VERIFY_RETRIES retries, verify_failed (shown to the owner). Records are not
 * touched: the change stays on the site and is neither rolled back nor passed.
 */
function undecidedSet(plan, results, { code, message }, d, onlyRecordIds = null) {
  const attempts = (plan.verification?.attempts || 0) + 1;
  const exhausted = attempts > MAX_VERIFY_RETRIES;
  const delays = retryDelaysMs(d.env);
  // Automatic retries (each one a crawl) only for changes still waiting on a check. A change confirmed on the live page
  // at apply is done: an optional check the owner started that could not finish is not repeated on its own.
  const awaiting = results.some((r) => AWAITING_CHECK_ROWS.has(r.status) && (!onlyRecordIds || onlyRecordIds.has(String(r.recordId))));
  const nextRetryAt = exhausted || !awaiting ? null : new Date(d.now().getTime() + delays[Math.min(attempts - 1, delays.length - 1)]);
  const reason = String(message || 'the check could not run').replace(/\.\s*$/, '');
  for (const row of results) {
    if (!AWAITING_CHECK_ROWS.has(row.status)) continue;
    if (onlyRecordIds && !onlyRecordIds.has(String(row.recordId))) continue;
    Object.assign(row, exhausted
      ? { status: 'verify_failed', message: `Odito could not check this change after ${attempts} tries (${reason}). The change is still on your site: check again, or roll it back.`.slice(0, 500) }
      : { status: 'verify_pending', message: `Not checked yet: ${reason}. Odito checks again automatically.`.slice(0, 500) });
  }
  return {
    results, status: statusFromResults(results),
    'verification.attempts': attempts, 'verification.nextRetryAt': nextRetryAt, 'verification.lastError': { code: code || 'CHECK_UNDECIDED', message: reason },
  };
}

async function markUndecided(planId, error, d) {
  const plan = await d.Plan.findById(planId);
  if (!plan) return null;
  const results = (plan.results || []).map((r) => (r.toObject ? r.toObject() : { ...r }));
  const set = undecidedSet(plan, results, { code: error?.code, message: jobErrorOf(error).message }, d);
  d.log.warn?.(`[AUTHOR-FIX] check undecided | planId=${planId} | code=${error?.code} | attempt=${set['verification.attempts']} | next=${set['verification.nextRetryAt']?.toISOString?.() || 'none (verify_failed)'}`);
  const saved = await d.Plan.findOneAndUpdate({ _id: planId }, { $set: { ...set, 'job.state': 'failed', 'job.finishedAt': d.now(), 'job.error': jobErrorOf(error) } }, { returnDocument: 'after' });
  return describePlan(saved);
}

/**
 * Starts a preview: stores a `planning` plan holding the task's job slot. `run()` does the work (crawl + facts +
 * engine) and never throws; a failure is stored on the plan (`preview_failed`, job.error).
 * @param {{ projectId, connectionId, connection, taskId, postId: number, pageUrl?, userId? }} input
 */
export async function startPreview(input, deps = {}) {
  const d = withDeps(deps);
  const { projectId, connectionId, taskId, postId, pageUrl = null, userId = null } = input;
  await clearStaleJobs(taskId, d);
  let plan;
  try {
    plan = await d.Plan.create({ projectId, connectionId, taskId, postId, pageUrl, status: 'planning', job: runningJob('preview', d.now()), createdBy: userId });
  } catch (e) {
    if (isDuplicateKey(e)) throw busy();
    throw e;
  }
  return { plan: describePlan(plan), run: () => runPreview(plan._id, input, deps) };
}

export async function runPreview(planId, input, deps = {}) {
  const d = withDeps(deps);
  try {
    return await completePreview(planId, input, d);
  } catch (error) {
    return failJob(planId, 'preview_failed', error, d);
  }
}

async function completePreview(planId, input, d) {
  const { projectId, connection, taskId, postId, userId = null } = input;
  let crawl = null;
  const facts = await d.collect({
    connection,
    postId,
    beforeRender: async (url) => {
      const stored = await d.readStored({ projectId, url });
      crawl = stored || { ...(await d.crawl({ projectId, url, userId })), source: 'fresh' };
    },
  });
  if (!crawl) throw new FixPlanError('CRAWL_MISSING', 'The page was not crawled before planning.', 500);
  // Limited to one issue (the many-pages schema check): the page's other issues are not part of what the owner approves.
  // The owner's edited page type or service name travels with the issue, so apply re-plans with the same choice.
  if (input.onlyIssue) {
    const chosen = { ...(input.chosenType ? { chosen_type: input.chosenType } : {}), ...(input.serviceName ? { service_name: input.serviceName } : {}), ...(input.serviceEdits ? { service_edits: input.serviceEdits } : {}), ...(input.existingService ? { existing_service: input.existingService } : {}), ...(input.confirmed ? { owner_confirmed: true } : {}) };
    // The live check also covers pages the audit did not flag; the rule itself decides on the live page either way.
    const issue = crawl.auditIssues.find((i) => i.rule_id === input.onlyIssue) || { rule_id: input.onlyIssue, context: {} };
    crawl = { ...crawl, auditIssues: [{ ...issue, context: { ...(issue.context || {}), ...chosen } }] };
  }
  const issues = await buildPlan(facts, crawl.auditIssues, { projectId }, d);
  const approval = approvalOf(issues);
  const saved = await d.Plan.findOneAndUpdate({ _id: planId, status: 'planning', 'job.state': 'running' }, {
    $set: {
      pageUrl: facts.page.url,
      status: approval.required ? 'awaiting_approval' : 'previewed',
      fingerprint: planFingerprint(issues, facts),
      auditIssues: crawl.auditIssues,
      issues,
      facts: factsSummary(facts),
      crawl: { runId: crawl.runId, completedAt: crawl.completedAt, source: crawl.source || 'fresh' },
      approval,
      'job.state': 'done',
      'job.finishedAt': d.now(),
    },
  }, { returnDocument: 'after' });
  if (!saved) throw new FixPlanError('JOB_INTERRUPTED', 'This preview was interrupted. Start it again.');
  // A newer preview replaces the task's older plans that were never applied.
  await d.Plan.updateMany({ taskId: saved.taskId, _id: { $ne: saved._id }, status: { $in: ['previewed', 'awaiting_approval', 'approved'] } }, { $set: { status: 'superseded' } });
  return describePlan(saved);
}

/** start + run in one call (scripts, staging tests): returns the plan, throws when the preview failed. */
export async function previewFix(input, deps = {}) {
  const d = withDeps(deps);
  const { plan } = await startPreview(input, deps);
  try {
    return await completePreview(plan.id, input, d);
  } catch (error) {
    await failJob(plan.id, 'preview_failed', error, d);
    throw error;
  }
}

/** The plan carries a user's recorded approval of exactly its current version. */
const isApproved = (plan) => plan.status === 'approved' && Boolean(plan.approval?.approvedBy && plan.approval?.approvedAt)
  && Boolean(plan.fingerprint) && plan.approval.fingerprint === plan.fingerprint;

/** Approves exactly the fingerprint the user saw. Approving the same version again is harmless (it is recorded again). */
export async function approvePlan({ planId, projectId, taskId = null, userId, fingerprint }, deps = {}) {
  const d = withDeps(deps);
  const plan = await d.Plan.findOne({ _id: planId, projectId, ...(taskId ? { taskId } : {}) });
  if (!plan) throw new FixPlanError('PLAN_NOT_FOUND', 'This fix plan was not found.', 404);
  if (!PRE_APPLY_STATUSES.has(plan.status)) throw new FixPlanError('PLAN_NOT_APPROVABLE', `This plan is ${plan.status}.`);
  if (!userId) throw new FixPlanError('APPROVER_REQUIRED', 'Sign in to approve this change.', 401);
  if (fingerprint !== plan.fingerprint) throw new FixPlanError('FINGERPRINT_MISMATCH', 'The plan changed since you reviewed it. Review the new plan and approve again.');
  const updated = await d.Plan.findOneAndUpdate(
    { _id: plan._id, status: plan.status, fingerprint },
    { $set: { status: 'approved', 'approval.approvedBy': userId, 'approval.approvedAt': d.now(), 'approval.fingerprint': fingerprint } },
    { returnDocument: 'after' },
  );
  if (!updated) throw new FixPlanError('PLAN_CHANGED_CONCURRENTLY', 'The plan changed while it was being approved. Refresh and try again.');
  return describePlan(updated);
}

/**
 * @param {{ planId, projectId, taskId?, connection, userId? }} input
 * @returns {Promise<{ code: 'VERIFYING'|'VERIFIED'|'PARTIALLY_VERIFIED'|'ROLLED_BACK'|'FAILED'|'PLAN_CHANGED', plan: object, records?: object[] }>}
 *   VERIFYING: written and on the live page; start reverify (the fresh crawl) next.
 */
export async function applyPlan({ planId, projectId, taskId = null, connection, userId = null }, deps = {}) {
  const d = withDeps(deps);
  const plan = await d.Plan.findOne({ _id: planId, projectId, ...(taskId ? { taskId } : {}) });
  if (!plan) throw new FixPlanError('PLAN_NOT_FOUND', 'This fix plan was not found.', 404);
  if (!PRE_APPLY_STATUSES.has(plan.status)) throw new FixPlanError('PLAN_NOT_APPLICABLE', `This plan is ${plan.status}.`);
  if (!(plan.issues || []).some((i) => EXECUTABLE.has(i.status) && writesOf(i).length && i.validation?.passed === true)) {
    throw new FixPlanError('NOTHING_TO_APPLY', 'This plan has no change Odito can make on its own.', 422);
  }
  // EVERY apply, however small, needs a recorded approval of this exact version.
  if (!isApproved(plan)) throw new FixPlanError('APPROVAL_REQUIRED', 'Review the before/after and approve this version first.');
  await clearStaleJobs(plan.taskId, d);

  // Re-read the page now and rebuild the plan from the same audit issues.
  let facts = await d.collect({ connection, postId: plan.postId });
  const issues = await buildPlan(facts, plan.auditIssues, { projectId }, d);
  const fingerprint = planFingerprint(issues, facts);
  if (fingerprint !== plan.fingerprint) {
    const replanned = await d.Plan.create({
      projectId: plan.projectId, connectionId: plan.connectionId, taskId: plan.taskId, postId: plan.postId, pageUrl: facts.page.url,
      status: 'awaiting_approval', fingerprint, auditIssues: plan.auditIssues, issues, facts: factsSummary(facts), crawl: plan.crawl,
      approval: { required: true, reasons: ['plan_changed', ...approvalOf(issues).reasons] }, replannedFrom: plan._id, createdBy: userId,
    });
    await d.Plan.updateOne({ _id: plan._id }, { $set: { status: 'superseded' } });
    return { code: 'PLAN_CHANGED', plan: describePlan(replanned) };
  }

  const claimed = await claimJob({ _id: plan._id, status: 'approved', fingerprint, 'approval.fingerprint': fingerprint }, 'apply', { status: 'applying' }, d);
  if (!claimed) throw new FixPlanError('PLAN_CHANGED_CONCURRENTLY', 'This plan is already being applied.');

  const results = [];
  const records = [];
  try {
    for (const issue of issues) {
      if (!EXECUTABLE.has(issue.status) || !writesOf(issue).length || issue.validation?.passed !== true) continue;
      // eslint-disable-next-line no-await-in-loop
      const res = await d.execute({
        connection, connectionId: plan.connectionId, projectId: plan.projectId, taskId: plan.taskId, planFingerprint: fingerprint,
        approvedBy: plan.approval.approvedBy, approvedAt: plan.approval.approvedAt, facts, issue,
      });
      records.push(res.record);
      results.push({ issueKey: issue.key, recordId: res.record?._id, status: res.status, message: writeOutcomeMessage(res.status), autoRolledBack: false });
      // A heading write changes the content: the next issue's heading write must expect the new content hash.
      const headings = (res.record?.target?.units || []).find((u) => u.kind === 'headings');
      if (headings?.afterHash) facts = { ...facts, page: { ...facts.page, content_hash: headings.afterHash } };
    }

    // Cache-bypassing check: the Bridge purged the caches after every write; the collector reads the live page with cache
    // busting (one WordPress request, no crawl). An issue whose written values are on that reading is applied and done;
    // one whose values are not there is rolled back on its own. No crawl runs after apply: the owner can ask for one.
    const applied = records.filter((r) => r?.status === 'applied');
    if (applied.length) {
      const fresh = await d.collect({ connection, postId: plan.postId });
      const after = await buildPlan(fresh, plan.auditIssues, { projectId }, d);
      for (const record of applied) {
        const v = verifyUnits(record.target?.units || [], fresh);
        // the old type must be gone from the whole page, not only from the node Odito changed
        const left = record.target?.issueKey === 'invalid_schema_type' ? fresh?.rendered?.page_type?.wrong_types || [] : [];
        if (left.length) Object.assign(v, { status: 'failed', reasons: [...v.reasons, `${left.join(', ')} is still on the page`] });
        // a service page must end with exactly one page item, one Service (verifyUnits) and no article, whoever prints them
        if ((record.target?.units || []).some((u) => (u.ops || []).some((o) => o.op === 'jsonld.service_node'))) {
          const problems = servicePageProblems(fresh?.rendered?.graph || []).filter((r) => !v.reasons.includes(r));
          if (problems.length) Object.assign(v, { status: 'failed', reasons: [...v.reasons, ...problems] });
        }
        const again = after.find((i) => i.key === record.target?.issueKey);
        // informational: the engine would change more (the audit rule on the fresh crawl decides, not the engine)
        const notes = again && EXECUTABLE.has(again.status) && writesOf(again).length ? ['the rule engine would still change this issue on the fresh reading'] : [];
        const row = results.find((x) => String(x.recordId) === String(record._id));
        record.verification.rendered = {
          status: v.status === 'verified' ? 'verified' : 'failed', reasonCode: v.status === 'verified' ? 'ON_LIVE_PAGE' : 'WRITE_NOT_ON_PAGE',
          reasons: [...v.reasons, ...notes], fields: v.fields, checkedAt: d.now(), attempts: 1, crawledAt: null,
        };
        record.status = v.status === 'verified' ? 'verified' : 'verification_failed';
        // eslint-disable-next-line no-await-in-loop
        await record.save();
        if (v.status === 'verified') {
          Object.assign(row, { status: 'verified', checkedBy: 'live_read', message: 'Applied. Odito read your live page back and the change is there.' });
        } else {
          // eslint-disable-next-line no-await-in-loop
          await autoRollback(record, row, v.reasons.length ? v.reasons : ['the change is not on the live page'], connection, d);
        }
      }
    }

    // automatic rollbacks: confirmed on a fresh live reading
    await confirmRollbacks(await unconfirmedRollbacks(results, d), results, { connection, postId: plan.postId }, d);

    const status = statusFromResults(results);
    const saved = await finishJob(plan._id, { status, results }, d);
    return { code: status.toUpperCase(), plan: describePlan(saved), records };
  } catch (error) {
    // writes may have happened: the records say which; reverify / rollback act on them.
    await failJob(plan._id, results.length ? 'verifying' : 'failed', error, d, { results });
    throw error;
  }
}

/**
 * Starts a reverify of an applied plan: claims the task's job slot. `run()` crawls + checks and never throws.
 * @param {{ planId, projectId, taskId?, connection, userId? }} input
 */
export async function startReverify(input, deps = {}) {
  const d = withDeps(deps);
  // manual (the owner's "Check again"): a new round of automatic retries; the scheduler's retries keep counting.
  const { planId, projectId, taskId = null, manual = true } = input;
  const plan = await d.Plan.findOne({ _id: planId, projectId, ...(taskId ? { taskId } : {}) });
  if (!plan) throw new FixPlanError('PLAN_NOT_FOUND', 'This fix plan was not found.', 404);
  await clearStaleJobs(plan.taskId, d);
  if (!POST_APPLY_STATUSES.includes(plan.status)) throw new FixPlanError('PLAN_NOT_VERIFIABLE', `This plan is ${plan.status}; only an applied plan can be checked.`);
  const reset = manual ? { 'verification.attempts': 0, 'verification.nextRetryAt': null } : { 'verification.nextRetryAt': null };
  const claimed = await claimJob({ _id: plan._id, status: { $in: POST_APPLY_STATUSES } }, 'reverify', reset, d);
  if (!claimed) throw busy();
  return { plan: describePlan(claimed), run: () => runReverify(plan._id, input, deps) };
}

export async function runReverify(planId, input, deps = {}) {
  const d = withDeps(deps);
  try {
    return await completeReverify(planId, input, d);
  } catch (error) {
    // the crawl could not decide: retried automatically, never a rollback or a pass
    if (error instanceof PageCrawlError && UNDECIDED_CRAWL_CODES.has(error.code)) return markUndecided(planId, error, d);
    return failJob(planId, null, error, d);
  }
}

async function completeReverify(planId, { projectId, connection, userId = null }, d) {
  const plan = await d.Plan.findById(planId);
  // purge the page's caches first, so the crawl (which also bypasses caches) and every later visitor see the page as it is
  try {
    await d.purge(connection, plan.postId);
  } catch (error) {
    d.log.warn?.(`[AUTHOR-FIX] cache purge before the check failed (the crawl bypasses caches anyway) | planId=${planId} | ${String(error?.message || error).slice(0, 200)}`);
  }
  let crawl = null;
  const live = await d.collect({
    connection,
    postId: plan.postId,
    beforeRender: async (url) => { crawl = await d.crawl({ projectId, url, userId }); },
  });
  if (!crawl) throw new FixPlanError('CRAWL_MISSING', 'The page was not crawled.', 500);

  const results = (plan.results || []).map((r) => (r.toObject ? r.toObject() : { ...r }));
  const recordIds = results.map((r) => r.recordId).filter(Boolean);
  const records = await d.Record.find({ _id: { $in: recordIds }, fixType: FIX_TYPE, status: { $in: CHECKABLE_RECORD_STATUSES } });
  // rollbacks done before this check (e.g. the owner's): confirmed on this live reading
  const earlierRollbacks = await unconfirmedRollbacks(results, d);
  const undecided = new Set();
  const autoRolledBack = [];
  for (const record of records) {
    const v = recordVerdict(record, { auditIssues: crawl.auditIssues, crawledPage: crawl.crawledPage, liveFacts: live });
    const firstCheck = FIRST_CHECK_STATUSES.has(record.status);
    const row = results.find((x) => String(x.recordId) === String(record._id));
    record.verification.rendered = {
      status: v.status, reasonCode: v.reasonCode, reasons: v.reasons, fields: v.fields, checkedAt: d.now(),
      attempts: (record.verification?.rendered?.attempts || 0) + 1, crawledAt: crawl.completedAt || d.now(),
    };
    if (v.status === 'verified') {
      record.status = 'verified';
      if (row) Object.assign(row, { status: 'verified', checkedBy: 'crawl', message: null });
    } else if (v.status === 'failed') {
      record.status = 'verification_failed';
    } else {
      // unverifiable (the crawler saw an older copy): nothing is decided; the record keeps its status; retried
      undecided.add(String(record._id));
      if (row) row.message = v.reasons[0] || null;
    }
    // eslint-disable-next-line no-await-in-loop
    await record.save();
    if (v.status === 'failed' && row) {
      if (firstCheck) {
        // eslint-disable-next-line no-await-in-loop
        await autoRollback(record, row, v.reasons, connection, d);
        autoRolledBack.push(record._id);
      } else {
        Object.assign(row, { status: 'verification_failed', message: `${v.reasons.slice(0, 2).join('; ')}. Roll it back if the change is no longer wanted.`.slice(0, 500) });
      }
    }
  }

  await confirmRollbacks(earlierRollbacks, results, { connection, postId: plan.postId, facts: live }, d);
  if (autoRolledBack.length) {
    // rolled back during this check: confirmed on a reading taken after the rollback
    const fresh = await d.Record.find({ _id: { $in: autoRolledBack }, status: 'rolled_back', 'rollback.status': 'applied' });
    await confirmRollbacks(fresh, results, { connection, postId: plan.postId }, d);
  }

  const checked = { 'verification.runId': crawl.runId, 'verification.crawledAt': crawl.completedAt || null, 'verification.checkedAt': d.now() };
  if (undecided.size) {
    const set = undecidedSet(plan, results, { code: 'CRAWL_SAW_OLDER_COPY', message: 'the crawler was served an older copy of the page (a page or CDN cache)' }, d, undecided);
    const saved = await finishJob(plan._id, { ...set, ...checked }, d);
    return describePlan(saved);
  }
  const status = statusFromResults(results);
  const saved = await finishJob(plan._id, {
    status, results, ...checked,
    'verification.attempts': 0, 'verification.nextRetryAt': null, 'verification.lastError': { code: null, message: null },
  }, d);
  return describePlan(saved);
}

/**
 * The automatic re-check: every plan whose undecided check is due (verification.nextRetryAt <= now) gets a reverify.
 * `resolveConnection(plan)` returns the WordPress connection; when it throws (site unreachable), that check counts as
 * undecided too.
 */
export async function reverifyDuePlans({ resolveConnection, limit = 5, where = {} }, deps = {}) {
  const d = withDeps(deps);
  const due = await d.Plan.find({ ...where, 'verification.nextRetryAt': { $lte: d.now() }, status: { $in: POST_APPLY_STATUSES }, 'job.state': { $ne: 'running' } })
    .sort({ 'verification.nextRetryAt': 1 }).limit(limit);
  const out = [];
  for (const plan of due) {
    let connection;
    try {
      // eslint-disable-next-line no-await-in-loop
      connection = await resolveConnection(plan);
    } catch (error) {
      // eslint-disable-next-line no-await-in-loop
      out.push(await markUndecided(plan._id, new FixPlanError('SITE_UNREACHABLE', 'Odito could not reach the WordPress site to check', 502), d));
      continue;
    }
    try {
      // eslint-disable-next-line no-await-in-loop
      const { run } = await startReverify({ planId: plan._id, projectId: plan.projectId, taskId: plan.taskId, connection, userId: null, manual: false }, deps);
      // eslint-disable-next-line no-await-in-loop
      out.push(await run());
    } catch (error) {
      if (error?.code !== 'FIX_BUSY') d.log.error?.(`[AUTHOR-FIX] scheduled check failed to start | planId=${plan._id} | ${String(error?.message || error).slice(0, 200)}`);
    }
  }
  return out;
}

/**
 * Rolls back the live fixes of one or more issues of this task (newest record first), then updates the plans that
 * hold them. Holds the task's job slot on the newest of those plans while it runs.
 * @param {{ projectId, taskId, issueKeys: string[], connection, userId? }} input
 * @returns {Promise<{ results: {issueKey, status, message}[], plan: object|null }>}
 */
export async function rollbackFixes({ projectId, taskId, issueKeys, connection, userId = null }, deps = {}) {
  const d = withDeps(deps);
  await clearStaleJobs(taskId, d);
  const records = await d.Record.find({ projectId, taskId, fixType: FIX_TYPE, 'target.issueKey': { $in: issueKeys }, status: { $in: ROLLBACKABLE_RECORD_STATUSES } }).sort({ createdAt: -1 });
  if (!records.length) {
    const done = await d.Record.countDocuments({ projectId, taskId, fixType: FIX_TYPE, 'target.issueKey': { $in: issueKeys }, status: 'rolled_back' });
    if (done) return { results: issueKeys.map((k) => ({ issueKey: k, status: 'rolled_back', message: 'Already rolled back.' })), plan: null, alreadyRolledBack: true };
    throw new FixPlanError('NOTHING_TO_ROLL_BACK', 'Odito has no change on this page for that issue to roll back.', 404);
  }
  const plans = await d.Plan.find({ taskId, 'results.recordId': { $in: records.map((r) => r._id) } }).sort({ createdAt: -1 });
  const lock = plans[0] || null;
  if (lock) {
    const claimed = await claimJob({ _id: lock._id }, 'rollback', {}, d);
    if (!claimed) throw busy();
  } else if (await d.Plan.exists({ taskId, 'job.state': 'running' })) {
    throw busy();
  }

  const outcome = new Map(); // recordId -> { status, message }
  try {
    for (const record of records) {
      // eslint-disable-next-line no-await-in-loop
      const rb = await d.rollback({ connection, recordId: record._id, userId });
      outcome.set(String(record._id), rb.status === 'rolled_back'
        ? { status: 'rolled_back', message: (rb.kept || []).length ? `Rolled back. Kept ${(rb.kept || []).join(', ')}: another fix still uses it.` : 'Rolled back.' }
        : { status: 'verification_failed', message: `Not fully rolled back: ${(rb.conflicts || []).join(', ')} changed since Odito wrote it. Review the page.` });
    }
  } catch (error) {
    d.log.error?.(`[AUTHOR-FIX] rollback failed | taskId=${taskId} | ${String(error?.message || error).slice(0, 300)}`);
    for (const plan of plans) {
      // eslint-disable-next-line no-await-in-loop
      await savePlanOutcome(plan, outcome, d, String(plan._id) === String(lock?._id) ? error : null);
    }
    throw error;
  }
  // confirm on a fresh live reading that the page is back to its original version (one read per post)
  // (re-read: the rollback saved these records itself)
  const rolledBack = await d.Record.find({ _id: { $in: records.filter((r) => outcome.get(String(r._id))?.status === 'rolled_back').map((r) => r._id) }, status: 'rolled_back', 'rollback.status': 'applied' });
  for (const postId of [...new Set(rolledBack.map((r) => r.targetWordPressObjectId))]) {
    const rows = rolledBack.filter((r) => r.targetWordPressObjectId === postId).map((r) => ({ recordId: r._id, ...outcome.get(String(r._id)) }));
    // eslint-disable-next-line no-await-in-loop
    await confirmRollbacks(rolledBack.filter((r) => r.targetWordPressObjectId === postId), rows, { connection, postId }, d);
    for (const row of rows) outcome.set(String(row.recordId), { status: row.status, message: row.message });
  }
  let lockPlan = null;
  for (const plan of plans) {
    // eslint-disable-next-line no-await-in-loop
    const saved = await savePlanOutcome(plan, outcome, d, null, String(plan._id) === String(lock?._id));
    if (String(plan._id) === String(lock?._id)) lockPlan = saved;
  }
  const byKey = new Map();
  for (const record of records) {
    const o = outcome.get(String(record._id));
    const key = record.target?.issueKey;
    if (!byKey.has(key) || o?.status !== 'rolled_back') byKey.set(key, { issueKey: key, ...o });
  }
  return { results: [...byKey.values()], plan: describePlan(lockPlan) };
}

async function savePlanOutcome(plan, outcome, d, failure = null, releaseLock = false) {
  const results = (plan.results || []).map((r) => {
    const row = r.toObject ? r.toObject() : { ...r };
    const o = outcome.get(String(row.recordId));
    return o ? { ...row, ...o, autoRolledBack: false } : row;
  });
  const set = { results };
  if (POST_APPLY_STATUSES.includes(plan.status)) set.status = statusFromResults(results);
  if (failure) return failJob(plan._id, set.status || null, failure, d, { results }).then(() => d.Plan.findById(plan._id));
  if (releaseLock) return finishJob(plan._id, set, d);
  return d.Plan.findOneAndUpdate({ _id: plan._id }, { $set: set }, { returnDocument: 'after' });
}

/** The task's newest plan (read-only). */
export async function latestPlan({ projectId, taskId }, deps = {}) {
  const d = withDeps(deps);
  const plan = await d.Plan.findOne({ projectId, taskId }).sort({ createdAt: -1 });
  return describePlan(await withDisplayGraph(plan, { projectId }, deps), d.now().getTime());
}

/**
 * latestPlan for many tasks of one project: ONE query for the newest plans (was one findOne per task). Each plan is
 * hydrated (schema defaults applied, as findOne returns it) and described exactly as latestPlan does, including the
 * display-graph fallback for older plans. @returns {Promise<Map<string, object|null>>} String(taskId) -> plan (null: none)
 */
export async function latestPlans({ projectId, taskIds }, deps = {}) {
  const d = withDeps(deps);
  const out = new Map();
  const ids = [...new Set(taskIds.map(String))];
  if (!ids.length) return out;
  const oid = (v) => new mongoose.Types.ObjectId(String(v));
  const rows = await d.Plan.aggregate([
    { $match: { projectId: oid(projectId), taskId: { $in: ids.map(oid) } } },
    { $sort: { taskId: 1, createdAt: -1 } },
    { $group: { _id: '$taskId', plan: { $first: '$$ROOT' } } },
    { $replaceRoot: { newRoot: '$plan' } },
  ]);
  for (const row of rows) {
    // eslint-disable-next-line no-await-in-loop -- only plans saved before the page graph was kept read anything here
    const plan = await withDisplayGraph(d.Plan.hydrate(row), { projectId }, deps);
    out.set(String(row.taskId), describePlan(plan, d.now().getTime()));
  }
  for (const id of ids) if (!out.has(id)) out.set(id, null);
  return out;
}

/**
 * pageStatus of each task's newest plan, for many tasks in ONE query (latestPlan per task cost a query each).
 * Same status latestPlan(...).pageStatus gives: pageStatusOf never reads the display graph latestPlan may borrow,
 * so that extra read is skipped. A task without a plan maps to 'pending', as pageStatusOf(null) does.
 * @returns {Promise<Map<string, string>>} String(taskId) -> pageStatus
 */
export async function latestPageStatuses({ projectId, taskIds }, deps = {}) {
  const d = withDeps(deps);
  const out = new Map();
  const ids = [...new Set(taskIds.map(String))];
  if (!ids.length) return out;
  const oid = (v) => new mongoose.Types.ObjectId(String(v));
  const plans = await d.Plan.aggregate([
    { $match: { projectId: oid(projectId), taskId: { $in: ids.map(oid) } } },
    { $sort: { taskId: 1, createdAt: -1 } },
    { $group: { _id: '$taskId', plan: { $first: '$$ROOT' } } },
    { $replaceRoot: { newRoot: '$plan' } },
    { $project: { 'facts.graph': 0 } }, // not needed for the status; can be large
  ]);
  const now = d.now().getTime();
  for (const plan of plans) out.set(String(plan.taskId), describePlan(plan, now).pageStatus);
  for (const id of ids) if (!out.has(id)) out.set(id, pageStatusOf(null).pageStatus);
  return out;
}

/**
 * Plans saved before the page graph was kept have no current/recommended schema to show. For display only, borrow the
 * graph from the page's stored crawl copy (never saved to the plan, never used to apply or verify).
 */
async function withDisplayGraph(plan, { projectId }, deps) {
  if (!plan || Array.isArray(plan.facts?.graph) && plan.facts.graph.length) return plan;
  const hasSchemaWrite = (plan.issues || []).some((i) => OUTLINE_STATUSES.has(i.status) && (i.ops || []).some((o) => SCHEMA_WRITE_OPS.has(o.op)));
  if (!hasSchemaWrite || !plan.pageUrl) return plan;
  try {
    const read = deps.readCrawledPage || readCrawledPage;
    const page = await read({ projectId: plan.projectId || projectId, url: plan.pageUrl });
    if (!page?.graph?.length) return plan;
    const obj = typeof plan.toObject === 'function' ? plan.toObject() : { ...plan };
    return { ...obj, facts: { ...(obj.facts || {}), graph: page.graph } };
  } catch {
    return plan; // display extra only: a failed read leaves the plan as it is
  }
}

export default {
  startPreview, runPreview, previewFix, approvePlan, applyPlan, startReverify, runReverify, rollbackFixes, latestPlan, latestPlans, latestPageStatuses, reverifyDuePlans,
  planFingerprint, describePlan, pageStatusOf, statusFromResults, jobErrorOf, FixPlanError,
};
