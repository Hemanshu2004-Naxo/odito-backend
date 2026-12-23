import mongoose from 'mongoose';
import Task from '../model/Task.js';
import { assertTaskOwnership } from './taskAuthz.js';
import { AuthUtil } from '../../../utils/AuthUtil.js';
import wordPressService, { WordPressConnectionError } from '../../external_integration/service/wordPressService.js';
import fixPlanService, { FixPlanError } from '../../author_schema_fix/service/fixPlanService.js';
import authorProfileService from '../../author_schema_fix/service/authorProfileService.js';
import fixTasks from '../../author_schema_fix/service/fixTasks.js';
import { recheckAfterAuthorFix } from '../../external_integration/service/pluginFixRecheck.js';

/**
 * HTTP layer for the Author & Schema Auto-Fix (WordPress). Every handler loads the Task, proves the caller owns the
 * Task's PROJECT, checks the task is one of the seven author/schema/heading issues, and only then reads or writes.
 *
 * The client names a plan (by id), the fingerprint it approved, and the issue keys to roll back. It never names a
 * post, a field, a schema node, a heading, a WordPress path or a site: all of those come from the task, the WordPress
 * connection and the stored plan.
 *
 *   GET  /tasks/:taskId/author-schema-fix            newest plan for the task (status, issues, results, job)
 *   POST /tasks/:taskId/author-schema-fix/preview    202: fresh single-page crawl + page facts + plan, in the background
 *   POST /tasks/:taskId/author-schema-fix/approve    { planId, fingerprint }
 *   POST /tasks/:taskId/author-schema-fix/apply      { planId }: writes, live check, auto-rollback; then the reverify starts
 *   POST /tasks/:taskId/author-schema-fix/reverify   { planId } 202: fresh crawl decides (first failure -> auto-rollback)
 *   POST /tasks/:taskId/author-schema-fix/rollback   { issueKeys: [...] } or { all: true }: rollback, then a reverify refreshes the audit
 *   GET  /tasks/:taskId/author-schema-fix/author-profile          the page's authors' profiles (+ topic examples)
 *   PUT  /tasks/:taskId/author-schema-fix/author-profile          { userId, fields, expectedHash }: saves, then re-runs the preview
 *   POST /tasks/:taskId/author-schema-fix/author-photo            multipart file + userId + expectedHash: uploads, then re-runs the preview
 *   PUT  /tasks/:taskId/author-schema-fix/author-box              { userId, enabled }: the opt-in author box, then re-runs the preview
 *
 * Preview and reverify wait for a crawl (up to ~4 minutes), so they answer 202 and the client polls the GET.
 */

export const AUTHOR_FIX_ISSUE_KEYS = Object.freeze([
  'invalid_schema_type', 'article_schema', 'author_name_bio', 'person_schema_linked', 'author_photo', 'multiple_h1_tags', 'heading_hierarchy_skipped',
]);
const ISSUE_KEY_SET = new Set(AUTHOR_FIX_ISSUE_KEYS);

const toObjectId = (id) => { try { return new mongoose.Types.ObjectId(id); } catch { return null; } };
const isObjectId = (v) => typeof v === 'string' && /^[a-f0-9]{24}$/i.test(v);

const KNOWN_ERRORS = new Set(['FixPlanError', 'PageCrawlError', 'PageFactsError', 'AuthorProfileError']);

function sendError(res, req, event, error) {
  if (error instanceof WordPressConnectionError) {
    console.warn(`[TASK] ${event} rejected | taskId=${req.params?.taskId} | code=${error.code}`);
    return res.status(error.statusCode || 502).json({ success: false, message: error.message, code: error.code });
  }
  if (KNOWN_ERRORS.has(error?.name) && error.code) {
    console.warn(`[TASK] ${event} refused | taskId=${req.params?.taskId} | code=${error.code}`);
    const status = Number.isInteger(error.status) ? error.status : 422;
    return res.status(status).json({ success: false, message: error.message, code: error.code, ...(error.action ? { action: error.action } : {}), ...(error.fields ? { fields: error.fields } : {}) });
  }
  console.error(`[TASK] ${event} error | taskId=${req.params?.taskId}: ${error?.message}`);
  return res.status(500).json({ success: false, message: 'Failed to process the author & schema fix' });
}

async function loadOwnedTask(req, res) {
  const tid = toObjectId(req.params.taskId);
  if (!tid) { res.status(400).json({ success: false, message: 'Invalid taskId' }); return null; }
  const task = await Task.findById(tid);
  if (!task || task.isDeleted) { res.status(404).json({ success: false, message: 'Task not found' }); return null; }
  if (!(await assertTaskOwnership(req, res, task))) return null;
  if (!ISSUE_KEY_SET.has(task.issueKey)) {
    res.status(422).json({ success: false, message: 'This issue type has no author & schema fix.', code: 'FIELD_NOT_WRITABLE' });
    return null;
  }
  return task;
}

const bad = (res, message) => { res.status(400).json({ success: false, message, code: 'INVALID_INPUT' }); return null; };

function readPlanId(req, res) {
  const planId = req.body?.planId;
  if (!isObjectId(planId)) return bad(res, 'planId must be the id of a plan of this task');
  return planId;
}

/** The connected site, and the WordPress post behind the task's page (derived server-side, never from the client). */
const resolveTarget = (task, deps) => fixTasks.resolveTarget(task, deps);
const resolvePost = (connection, task, deps) => fixTasks.resolvePost(connection, task, deps);

/** Runs a job's `run()` after the response; run() stores its own failure on the plan and never throws. */
function inBackground(run, label, deps) {
  deps.defer(() => {
    Promise.resolve().then(run).catch((e) => console.error(`[TASK] ${label} background job crashed: ${e?.message}`));
  });
}

// Resolved per request so tests can mock the service objects' methods (node:test mock.method).
const depsOf = () => ({ wordPressService, service: fixPlanService, profiles: authorProfileService, defer: (fn) => setImmediate(fn) });

/** GET /tasks/:taskId/author-schema-fix */
export async function getAuthorSchemaFix(req, res) {
  try {
    const task = await loadOwnedTask(req, res);
    if (!task) return;
    const plan = await depsOf().service.latestPlan({ projectId: task.projectId, taskId: task._id });
    return res.status(200).json({ success: true, data: { plan } });
  } catch (error) { return sendError(res, req, 'getAuthorSchemaFix', error); }
}

const MAX_BATCH_TASKS = 50;

/**
 * GET /tasks/author-schema-fix?taskIds=a,b,c -> { results: { [taskId]: { plan } | { error: { status, message, code? } } } }
 * The GET above for many tasks at once (the agent's fix cards): one task read, one ownership check per project and one
 * plan query, instead of all three per task. Every task gets exactly the answer the single GET would give it.
 */
export async function getAuthorSchemaFixes(req, res) {
  try {
    const ids = [...new Set(String(req.query.taskIds || '').split(',').map((s) => s.trim()).filter(Boolean))];
    if (!ids.length || ids.length > MAX_BATCH_TASKS) return bad(res, `taskIds must list 1 to ${MAX_BATCH_TASKS} task ids`);
    const results = {};
    const valid = ids.filter((id) => toObjectId(id));
    for (const id of ids) if (!valid.includes(id)) results[id] = { error: { status: 400, message: 'Invalid taskId' } };
    const tasks = valid.length ? await Task.find({ _id: { $in: valid.map(toObjectId) } }) : [];
    const taskById = new Map(tasks.map((t) => [String(t._id), t]));

    const access = new Map(); // String(projectId) -> null (allowed) | error
    for (const pid of new Set(tasks.filter((t) => !t.isDeleted).map((t) => String(t.projectId)))) {
      try { await AuthUtil.validateProjectAccess(req.user._id, pid); access.set(pid, null); } catch (error) {
        const status = error.type === 'NOT_FOUND' ? 404 : error.type === 'ACCESS_DENIED' ? 403 : (error.statusCode || 500);
        access.set(pid, { status, message: error.message });
      }
    }

    const allowedByProject = new Map();
    for (const id of valid) {
      const task = taskById.get(id);
      if (!task || task.isDeleted) { results[id] = { error: { status: 404, message: 'Task not found' } }; continue; }
      const denied = access.get(String(task.projectId));
      if (denied) { results[id] = { error: denied }; continue; }
      if (!ISSUE_KEY_SET.has(task.issueKey)) { results[id] = { error: { status: 422, message: 'This issue type has no author & schema fix.', code: 'FIELD_NOT_WRITABLE' } }; continue; }
      const pid = String(task.projectId);
      if (!allowedByProject.has(pid)) allowedByProject.set(pid, { projectId: task.projectId, taskIds: [] });
      allowedByProject.get(pid).taskIds.push(task._id);
    }
    for (const { projectId, taskIds } of allowedByProject.values()) {
      // eslint-disable-next-line no-await-in-loop -- one query per distinct project (a fix's pages share one)
      const plans = await depsOf().service.latestPlans({ projectId, taskIds });
      for (const tid of taskIds) results[String(tid)] = { plan: plans.get(String(tid)) ?? null };
    }
    return res.status(200).json({ success: true, data: { results } });
  } catch (error) { return sendError(res, req, 'getAuthorSchemaFixes', error); }
}

/** POST /tasks/:taskId/author-schema-fix/preview -> 202 { plan } (status planning) */
export async function previewAuthorSchemaFix(req, res) {
  try {
    const task = await loadOwnedTask(req, res);
    if (!task) return;
    const deps = depsOf();
    const connection = await resolveTarget(task, deps);
    const post = await resolvePost(connection, task, deps);
    const { plan, run } = await deps.service.startPreview({
      projectId: task.projectId, connectionId: connection._id, connection, taskId: task._id, postId: post.postId, pageUrl: task.pageUrl, userId: req.user?._id || null,
    });
    inBackground(run, 'author-schema-fix preview', deps);
    return res.status(202).json({ success: true, data: { plan } });
  } catch (error) { return sendError(res, req, 'previewAuthorSchemaFix', error); }
}

/** POST /tasks/:taskId/author-schema-fix/approve { planId, fingerprint } */
export async function approveAuthorSchemaFix(req, res) {
  try {
    const task = await loadOwnedTask(req, res);
    if (!task) return;
    const planId = readPlanId(req, res);
    if (!planId) return;
    const { fingerprint } = req.body || {};
    if (typeof fingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(fingerprint)) return bad(res, 'fingerprint must be the 64-character plan fingerprint you reviewed');
    const plan = await depsOf().service.approvePlan({ planId, projectId: task.projectId, taskId: task._id, userId: req.user?._id || null, fingerprint });
    return res.status(200).json({ success: true, data: { plan } });
  } catch (error) { return sendError(res, req, 'approveAuthorSchemaFix', error); }
}

/**
 * POST /tasks/:taskId/author-schema-fix/apply { planId } -> { code, plan }. Apply writes, reads the live page back through
 * the Bridge and is done: no crawl runs afterwards (the owner can start one with reverify), except for a fix started from WordPress.
 */
export async function applyAuthorSchemaFix(req, res) {
  try {
    const task = await loadOwnedTask(req, res);
    if (!task) return;
    const planId = readPlanId(req, res);
    if (!planId) return;
    const deps = depsOf();
    const connection = await resolveTarget(task, deps);
    const input = { planId, projectId: task.projectId, taskId: task._id, connection, userId: req.user?._id || null };
    const result = await deps.service.applyPlan(input);
    // Checks the page again in the background so the issue count follows (pluginFixRecheck.js; free, one page).
    recheckAfterAuthorFix({ projectId: task.projectId, taskId: task._id, pageUrl: task.pageUrl, pageStatus: result.plan?.pageStatus });
    return res.status(200).json({ success: true, data: { code: result.code, plan: result.plan, reverifyStarted: false } });
  } catch (error) { return sendError(res, req, 'applyAuthorSchemaFix', error); }
}

/** POST /tasks/:taskId/author-schema-fix/reverify { planId } -> 202 { plan } */
export async function reverifyAuthorSchemaFix(req, res) {
  try {
    const task = await loadOwnedTask(req, res);
    if (!task) return;
    const planId = readPlanId(req, res);
    if (!planId) return;
    const deps = depsOf();
    const connection = await resolveTarget(task, deps);
    const { plan, run } = await deps.service.startReverify({ planId, projectId: task.projectId, taskId: task._id, connection, userId: req.user?._id || null });
    inBackground(run, 'author-schema-fix reverify', deps);
    return res.status(202).json({ success: true, data: { plan } });
  } catch (error) { return sendError(res, req, 'reverifyAuthorSchemaFix', error); }
}

/** POST /tasks/:taskId/author-schema-fix/rollback { issueKeys: [...] } (or { issueKey }) */
export async function rollbackAuthorSchemaFix(req, res) {
  try {
    const task = await loadOwnedTask(req, res);
    if (!task) return;
    const b = req.body || {};
    // one issue, several, or the whole fix (`all: true` = every issue Odito changed on this page)
    const raw = b.all === true ? AUTHOR_FIX_ISSUE_KEYS : (Array.isArray(b.issueKeys) ? b.issueKeys : (b.issueKey != null ? [b.issueKey] : null));
    if (!raw || !raw.length || raw.length > AUTHOR_FIX_ISSUE_KEYS.length || !raw.every((k) => typeof k === 'string' && ISSUE_KEY_SET.has(k))) {
      return bad(res, `send all: true, or issueKeys listing one or more of: ${AUTHOR_FIX_ISSUE_KEYS.join(', ')}`);
    }
    const issueKeys = [...new Set(raw)];
    const deps = depsOf();
    const connection = await resolveTarget(task, deps);
    const userId = req.user?._id || null;
    const result = await deps.service.rollbackFixes({ projectId: task.projectId, taskId: task._id, issueKeys, connection, userId });
    // The rollback is confirmed on a live read of the page through the Bridge; the page is then checked again in the
    // background so the issue comes back in the list.
    if (!result.alreadyRolledBack) recheckAfterAuthorFix({ projectId: task.projectId, taskId: task._id, pageUrl: task.pageUrl, pageStatus: result.plan?.pageStatus });
    return res.status(200).json({ success: true, data: { results: result.results, plan: result.plan, alreadyRolledBack: Boolean(result.alreadyRolledBack), reverifyStarted: false } });
  } catch (error) { return sendError(res, req, 'rollbackAuthorSchemaFix', error); }
}

// ── author profile (the facts Odito never invents) ─────────────────────────────────────────────────────────────

const readUserId = (v) => {
  const n = typeof v === 'number' ? v : (typeof v === 'string' && /^\d{1,12}$/.test(v) ? Number(v) : NaN);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
};

/** After a profile change: a new preview, so the plan uses what the owner entered. Best effort (a running job -> not now). */
async function previewAfterProfileChange(task, connection, post, req, deps) {
  try {
    const { plan, run } = await deps.service.startPreview({
      projectId: task.projectId, connectionId: connection._id, connection, taskId: task._id, postId: post.postId, pageUrl: task.pageUrl, userId: req.user?._id || null,
    });
    inBackground(run, 'author-schema-fix preview after profile change', deps);
    return { plan, previewStarted: true };
  } catch (e) {
    console.warn(`[TASK] author-schema-fix preview not started after profile change | taskId=${task._id} | code=${e?.code || 'INTERNAL'}`);
    return { plan: null, previewStarted: false, previewError: e?.code === 'FIX_BUSY' ? 'FIX_BUSY' : 'PREVIEW_NOT_STARTED' };
  }
}

/** GET /tasks/:taskId/author-schema-fix/author-profile */
export async function getAuthorProfile(req, res) {
  try {
    const task = await loadOwnedTask(req, res);
    if (!task) return;
    const deps = depsOf();
    const connection = await resolveTarget(task, deps);
    const post = await resolvePost(connection, task, deps);
    const profile = await deps.profiles.readProfile({ connection, postId: post.postId });
    return res.status(200).json({ success: true, data: profile });
  } catch (error) { return sendError(res, req, 'getAuthorProfile', error); }
}

/** PUT /tasks/:taskId/author-schema-fix/author-profile { userId, fields, expectedHash } */
export async function saveAuthorProfile(req, res) {
  try {
    const task = await loadOwnedTask(req, res);
    if (!task) return;
    const b = req.body || {};
    const userId = readUserId(b.userId);
    if (!userId) return bad(res, 'userId must be the WordPress user id of an author of this page');
    const deps = depsOf();
    const connection = await resolveTarget(task, deps);
    const post = await resolvePost(connection, task, deps);
    const saved = await deps.profiles.saveProfile({ connection, postId: post.postId, userId, fields: b.fields, expectedHash: b.expectedHash });
    const next = saved.changed.length ? await previewAfterProfileChange(task, connection, post, req, deps) : { plan: null, previewStarted: false };
    return res.status(200).json({ success: true, data: { author: saved.author, changed: saved.changed, ...next } });
  } catch (error) { return sendError(res, req, 'saveAuthorProfile', error); }
}

/** POST /tasks/:taskId/author-schema-fix/author-photo (multipart: file, userId, expectedHash) */
export async function uploadAuthorPhoto(req, res) {
  try {
    const task = await loadOwnedTask(req, res);
    if (!task) return;
    const b = req.body || {};
    const userId = readUserId(b.userId);
    if (!userId) return bad(res, 'userId must be the WordPress user id of an author of this page');
    const deps = depsOf();
    const connection = await resolveTarget(task, deps);
    const post = await resolvePost(connection, task, deps);
    const saved = await deps.profiles.uploadPhoto({ connection, postId: post.postId, userId, file: req.file, expectedHash: b.expectedHash });
    const next = await previewAfterProfileChange(task, connection, post, req, deps);
    return res.status(200).json({ success: true, data: { author: saved.author, ...next } });
  } catch (error) { return sendError(res, req, 'uploadAuthorPhoto', error); }
}

/** PUT /tasks/:taskId/author-schema-fix/author-box { userId, enabled } */
export async function setAuthorBox(req, res) {
  try {
    const task = await loadOwnedTask(req, res);
    if (!task) return;
    const b = req.body || {};
    const userId = readUserId(b.userId);
    if (!userId) return bad(res, 'userId must be the WordPress user id of an author of this page');
    if (typeof b.enabled !== 'boolean') return bad(res, 'enabled must be true or false');
    const deps = depsOf();
    const connection = await resolveTarget(task, deps);
    const post = await resolvePost(connection, task, deps);
    const saved = await deps.profiles.setAuthorBox({ connection, postId: post.postId, userId, enabled: b.enabled });
    const next = await previewAfterProfileChange(task, connection, post, req, deps);
    return res.status(200).json({ success: true, data: { author: saved.author, ...next } });
  } catch (error) { return sendError(res, req, 'setAuthorBox', error); }
}

export default {
  getAuthorSchemaFix, getAuthorSchemaFixes, previewAuthorSchemaFix, approveAuthorSchemaFix, applyAuthorSchemaFix, reverifyAuthorSchemaFix, rollbackAuthorSchemaFix,
  getAuthorProfile, saveAuthorProfile, uploadAuthorPhoto, setAuthorBox,
};
