/**
 * HTTP layer for Weekly Tasks. Every handler runs after `auth` + `validateProjectAccess()` and uses ONLY req.projectId
 * and req.user. Bodies are read field by field (values for a preview, {changeId, fingerprint} pairs for an approval);
 * nothing a client sends can set a status, a target or a project. Responses use explicit field lists.
 */
import mongoose from 'mongoose';
import WeeklyPlan from '../model/WeeklyPlan.js';
import WeeklyTask from '../model/WeeklyTask.js';
import { WeeklyTaskError } from '../model/weeklyTaskStatus.js';
import { getGenerator } from '../service/generator.js';
import { getWeeklyTaskService } from '../service/taskService.js';
import { resolveTimezone, weekPeriod } from '../service/week.js';
import { weeklyConfig } from '../config.js';
import WeeklyTaskSettings, { settingsFor, weeklySettingsCacheKey, WEEKLY_SETTINGS_CACHE_TTL_SECONDS } from '../model/WeeklyTaskSettings.js';
import cache from '../../../utils/cache.js';
import { isValidTimezone, slotFor } from '../service/week.js';
import { touchProjectActivity } from '../service/activity.js';
import { initiateVideo, videoStatus } from '../service/weeklyVideo.js';
import { LoggerUtil } from '../../../utils/LoggerUtil.js';

const id = (v) => (v == null ? null : String(v));
const userIdOf = (req) => req.user?._id || req.user?.id || null;
const MAX_VALUE_CHARS = 300;
const MAX_TARGETS = 20;

export function toPublicPlan(p) {
  if (!p) return null;
  return {
    id: id(p._id), projectId: id(p.projectId), weekKey: p.weekKey, timezone: p.timezone,
    periodStart: p.periodStart, periodEnd: p.periodEnd, status: p.status, trigger: p.trigger,
    failure: p.failure?.code ? { code: p.failure.code, message: p.failure.message } : null,
    freshness: p.freshness || null, notes: (p.notes || []).map((n) => ({ code: n.code, text: n.text })),
    counts: p.counts || null, generatedAt: p.generatedAt || null, rulesVersion: p.rulesVersion || null,
    cost: { dataforseoUsd: p.cost?.dataforseoUsd ?? 0 },
    llm: { calls: p.llm?.calls ?? 0, fallbacks: p.llm?.fallbacks ?? 0 },
    emailedAt: p.notification?.emailAt ?? null,
  };
}

export function toPublicTask(t) {
  if (!t) return null;
  return {
    id: id(t._id), planId: id(t.planId), projectId: id(t.projectId), weekKey: t.weekKey, catalogId: t.catalogId, type: t.type,
    status: t.status, statusChangedAt: t.statusChangedAt || null, manualFallback: t.manualFallback === true,
    targets: (t.targets || []).map((x) => ({ kind: x.kind, url: x.url ?? null, pageUrl: x.pageUrl ?? null, keyword: x.keyword ?? null, refId: x.refId ?? null })),
    evidence: t.evidence || null, suggestions: t.suggestions || null,
    score: t.score ? { impact: t.score.impact, effort: t.score.effort, ease: t.score.ease, freshness: t.score.freshness, total: t.score.total, borderline: !!t.score.borderline } : null,
    explanation: { title: t.explanation?.title ?? null, why: t.explanation?.why ?? null, steps: t.explanation?.steps || [], source: t.explanation?.source || 'template' },
    fix: { channel: t.fix?.channel || 'none', platform: t.fix?.platform === 'wix' ? 'wix' : 'wordpress', changes: (t.fix?.changes || []).map((c) => ({ changeId: id(c.changeId), targetUrl: c.targetUrl ?? null, tool: c.tool ?? null, source: c.source || 'drawer', status: c.status ?? null })) },
    agent: t.agent?.conversationId ? { conversationId: id(t.agent.conversationId), runId: id((t.agent.runIds || []).at(-1)), startedAt: t.agent.startedAt || null } : null,
    batch: t.batch?.of ? { index: t.batch.index, of: t.batch.of } : null,
    carriedFrom: id(t.carriedFrom), carriedTo: id(t.carriedTo), carryCount: t.carryCount || 0,
    skip: t.skip?.at ? { at: t.skip.at, reason: t.skip.reason ?? null } : null, cooldownUntil: t.cooldownUntil || null,
    snoozedUntil: t.snoozedUntil || null,
    verification: t.verification?.status ? {
      method: t.verification.method, status: t.verification.status, checkedAt: t.verification.checkedAt,
      reasons: t.verification.reasons || [], outcome: { text: t.verification.outcome?.text ?? null, metrics: t.verification.outcome?.metrics || [] },
    } : null,
    userMarkedDoneAt: t.userMarkedDoneAt || null,
    lastError: t.lastError?.code ? { code: t.lastError.code, message: t.lastError.message } : null,
    createdAt: t.createdAt || null, updatedAt: t.updatedAt || null,
  };
}

/** The AgentChange fields a task drawer needs (preview diff + undo state). */
function toPublicChange(c) {
  return {
    id: id(c._id), tool: c.tool, status: c.status, url: c.target?.url ?? null, field: c.target?.field ?? null,
    before: c.before ?? null, after: c.after ?? null, afterObserved: c.afterObserved ?? null, fingerprint: c.fingerprint,
    writeMode: c.writeMode ?? null, bridgeVersion: c.bridgeVersion ?? null, executedAt: c.executedAt ?? null,
    expiresAt: c.expiresAt ?? null, error: c.error?.code ? { code: c.error.code, message: c.error.message ?? null } : null,
    rollback: { at: c.rollback?.at ?? null, ok: c.rollback?.ok ?? null, error: c.rollback?.error?.code ? { code: c.rollback.error.code } : null },
  };
}

function toPublicEvent(e) {
  return { at: e.at, type: e.type, actor: e.actor?.kind || null, from: e.from ?? null, to: e.to ?? null, code: e.code ?? null };
}

function sendError(res, error, where) {
  if (error instanceof WeeklyTaskError) return res.status(error.statusCode || 400).json({ success: false, code: error.code, message: error.message });
  if (error?.name === 'ChangeError') return res.status(error.statusCode || 400).json({ success: false, code: error.code, message: error.message });
  LoggerUtil.error(`weekly tasks ${where} failed`, { name: error?.name, code: error?.code });
  return res.status(500).json({ success: false, code: 'INTERNAL_ERROR', message: 'Something went wrong. Please try again.' });
}

async function currentPeriodFor(projectId) {
  const project = await mongoose.connection.db.collection('seoprojects').findOne({ _id: new mongoose.Types.ObjectId(String(projectId)) }, { projection: { user_id: 1 } });
  const owner = project?.user_id ? await mongoose.connection.db.collection('users').findOne({ _id: project.user_id }, { projection: { timezone: 1 } }) : null;
  const settings = await settingsFor(projectId);
  const tz = resolveTimezone({ projectTimezone: settings.timezone, ownerTimezone: owner?.timezone ?? null, envDefault: weeklyConfig().defaultTimezone });
  return { tz, period: weekPeriod(new Date(), tz) };
}

async function planPayload(plan) {
  const svc = getWeeklyTaskService();
  const raw = await WeeklyTask.find({ planId: plan._id, projectId: plan.projectId }).sort({ 'score.total': -1, _id: 1 });
  const tasks = [];
  for (const t of raw) {
    try { tasks.push(await svc.refresh(t, { plan })); } catch (error) {
      LoggerUtil.warn?.('weekly_task_refresh_failed', { name: error?.name, code: error?.code });
      tasks.push(t);
    }
  }
  return { plan: toPublicPlan(plan), tasks: tasks.map(toPublicTask) };
}

/** GET /api/projects/:projectId/weekly-plans/current — this week's plan (null if none yet) + the last plan's open tasks. */
export async function getCurrentPlan(req, res) {
  try {
    touchProjectActivity(req.projectId); // opening the board counts as activity (at most one write an hour)
    const { tz, period } = await currentPeriodFor(req.projectId);
    const plan = await WeeklyPlan.findOne({ projectId: req.projectId, weekKey: period.weekKey }).lean();
    const previous = await WeeklyPlan.findOne({ projectId: req.projectId, status: 'ready', periodStart: { $lt: period.periodStart } }).sort({ periodStart: -1 }).lean();
    const body = plan ? await planPayload(plan) : { plan: null, tasks: [] };
    const prev = previous ? await planPayload(previous) : null;
    // Opening the board starts this week's video if it has never been made, so it is ready by the time the Video tab is opened.
    if (plan?.status === 'ready' && !plan.video?.status) prepareWeeklyVideo(req.projectId, { userId: userIdOf(req) });
    return res.json({
      success: true, weekKey: period.weekKey, timezone: tz, periodStart: period.periodStart, periodEnd: period.periodEnd,
      ...body,
      // Last week's open tasks that were NOT carried into this week (carried ones show in this plan).
      previous: prev ? { plan: prev.plan, openTasks: prev.tasks.filter((t) => !t.carriedTo && ['suggested', 'approved', 'applied', 'in_progress', 'failed'].includes(t.status)) } : null,
    });
  } catch (error) { return sendError(res, error, 'current'); }
}

/**
 * Start this week's video in the background when the plan is ready and no video was ever made for it, so the video
 * is waiting when someone opens the Video tab. Fire-and-forget: never throws, and never retries a failed video
 * (that stays a click on "Try again", so a broken worker cannot start video after video).
 */
export async function prepareWeeklyVideo(projectId, { userId = null } = {}) {
  try {
    const { period } = await currentPeriodFor(projectId);
    const plan = await WeeklyPlan.findOne({ projectId, weekKey: period.weekKey }).lean();
    if (!plan || plan.status !== 'ready' || plan.video?.status) return;
    const previous = await WeeklyPlan.findOne({ projectId, status: 'ready', periodStart: { $lt: period.periodStart } }).sort({ periodStart: -1 }).lean();
    const payload = await planPayload(plan);
    if (!payload.tasks.length) return;
    const prev = previous ? await planPayload(previous) : null;
    const previousOpen = prev ? prev.tasks.filter((t) => !t.carriedTo && ['suggested', 'approved', 'applied', 'in_progress', 'failed'].includes(t.status)) : [];
    if (!userId) {
      const project = await mongoose.connection.db.collection('seoprojects').findOne({ _id: new mongoose.Types.ObjectId(String(projectId)) }, { projection: { user_id: 1 } });
      userId = project?.user_id || null;
    }
    const out = await initiateVideo({ plan, payload, previousOpen, userId, force: false });
    if (out.started) LoggerUtil.info('weekly video started automatically', { projectId: String(projectId), planId: String(plan._id) });
  } catch (error) {
    LoggerUtil.warn('weekly video auto-start skipped', { projectId: String(projectId), name: error?.name, code: error?.code, message: error?.message });
  }
}

/** GET /api/projects/:projectId/weekly-plans/current/video — this week's video state (null status = none yet). */
export async function getWeeklyVideo(req, res) {
  try {
    const { period } = await currentPeriodFor(req.projectId);
    const plan = await WeeklyPlan.findOne({ projectId: req.projectId, weekKey: period.weekKey }).lean();
    return res.json({ success: true, video: await videoStatus(plan) });
  } catch (error) { return sendError(res, error, 'video status'); }
}

/**
 * POST /api/projects/:projectId/weekly-plans/current/video { regenerate?: boolean } — make (or return) the narrated
 * video of every task on this week's board. Returns the existing video when the tasks have not changed, unless
 * regenerate is true.
 */
export async function createWeeklyVideo(req, res) {
  try {
    const { period } = await currentPeriodFor(req.projectId);
    const plan = await WeeklyPlan.findOne({ projectId: req.projectId, weekKey: period.weekKey }).lean();
    if (!plan) return res.status(404).json({ success: false, code: 'NO_PLAN', message: 'Create this week\'s plan first.' });
    const previous = await WeeklyPlan.findOne({ projectId: req.projectId, status: 'ready', periodStart: { $lt: period.periodStart } }).sort({ periodStart: -1 }).lean();
    const payload = await planPayload(plan);
    const prev = previous ? await planPayload(previous) : null;
    const previousOpen = prev ? prev.tasks.filter((t) => !t.carriedTo && ['suggested', 'approved', 'applied', 'in_progress', 'failed'].includes(t.status)) : [];
    const out = await initiateVideo({ plan, payload, previousOpen, userId: userIdOf(req), force: req.body?.regenerate === true });
    return res.status(out.started ? 202 : 200).json({ success: true, started: out.started, video: out.video });
  } catch (error) { return sendError(res, error, 'video create'); }
}

/** GET /api/projects/:projectId/weekly-plans?limit= — past plans, newest first (summary only). */
export async function listPlans(req, res) {
  try {
    const limit = Math.min(26, Math.max(1, Number.parseInt(req.query.limit, 10) || 8));
    const plans = await WeeklyPlan.find({ projectId: req.projectId }).sort({ periodStart: -1 }).limit(limit).lean();
    return res.json({ success: true, items: plans.map(toPublicPlan) });
  } catch (error) { return sendError(res, error, 'list'); }
}

/** GET /api/projects/:projectId/weekly-plans/:planId — one past (or current) week, read-only view with its tasks. */
export async function getPlan(req, res) {
  try {
    if (!mongoose.isValidObjectId(req.params.planId)) return res.status(404).json({ success: false, code: 'NOT_FOUND', message: 'Plan not found.' });
    const plan = await WeeklyPlan.findOne({ _id: req.params.planId, projectId: req.projectId }).lean();
    if (!plan) return res.status(404).json({ success: false, code: 'NOT_FOUND', message: 'Plan not found.' });
    const tasks = await WeeklyTask.find({ planId: plan._id, projectId: req.projectId }).sort({ 'score.total': -1, _id: 1 }).lean();
    return res.json({ success: true, plan: toPublicPlan(plan), tasks: tasks.map(toPublicTask) });
  } catch (error) { return sendError(res, error, 'plan'); }
}

/** POST /api/projects/:projectId/weekly-plans/generate — manual "Generate now" (once per week; a failed plan is retried). */
export async function generateNow(req, res) {
  try {
    const out = await getGenerator().generatePlan({ projectId: req.projectId, trigger: 'manual', userId: userIdOf(req) });
    const body = await planPayload(out.plan);
    return res.status(out.created ? 201 : 200).json({ success: true, created: out.created, ...body });
  } catch (error) { return sendError(res, error, 'generate'); }
}

/** GET /api/projects/:projectId/weekly-tasks/:taskId */
export async function getTask(req, res) {
  try {
    const { task, events, changes } = await getWeeklyTaskService().getTask({ projectId: req.projectId, taskId: req.params.taskId });
    return res.json({ success: true, task: toPublicTask(task), changes: changes.map(toPublicChange), events: events.map(toPublicEvent) });
  } catch (error) { return sendError(res, error, 'get'); }
}

function readValues(body) {
  const raw = body?.values;
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new WeeklyTaskError('INVALID_BODY', 400, 'values must be an object of page URL -> text.');
  const entries = Object.entries(raw);
  if (entries.length > MAX_TARGETS) throw new WeeklyTaskError('INVALID_BODY', 400, 'Too many values.');
  const out = {};
  for (const [k, v] of entries) {
    if (typeof k !== 'string' || typeof v !== 'string' || v.length > MAX_VALUE_CHARS) throw new WeeklyTaskError('INVALID_BODY', 400, 'Each value must be text of at most 300 characters.');
    out[k] = v;
  }
  return out;
}

async function respondWithTask(res, out) {
  const { task, changes, events } = await getWeeklyTaskService().getTask({ projectId: out.task.projectId, taskId: out.task._id });
  return res.json({ success: true, task: toPublicTask(task), changes: changes.map(toPublicChange), events: events.map(toPublicEvent), results: out.results || [] });
}

/** POST .../weekly-tasks/:taskId/preview  body { values?: { [pageUrl]: title } } */
export async function previewTask(req, res) {
  try {
    const out = await getWeeklyTaskService().preview({ projectId: req.projectId, taskId: req.params.taskId, values: readValues(req.body), userId: userIdOf(req) });
    return respondWithTask(res, out);
  } catch (error) { return sendError(res, error, 'preview'); }
}

/** POST .../weekly-tasks/:taskId/approve  body { changes: [{ changeId, fingerprint }] } */
export async function approveTask(req, res) {
  try {
    const list = Array.isArray(req.body?.changes) ? req.body.changes.slice(0, MAX_TARGETS) : null;
    if (!list) throw new WeeklyTaskError('INVALID_BODY', 400, 'changes must be a list of { changeId, fingerprint }.');
    const changes = list.map((c) => ({ changeId: typeof c?.changeId === 'string' ? c.changeId : null, fingerprint: typeof c?.fingerprint === 'string' ? c.fingerprint : null }));
    const out = await getWeeklyTaskService().approve({ projectId: req.projectId, taskId: req.params.taskId, changes, userId: userIdOf(req) });
    return respondWithTask(res, out);
  } catch (error) { return sendError(res, error, 'approve'); }
}

/** POST .../weekly-tasks/:taskId/apply */
export async function applyTask(req, res) {
  try {
    const out = await getWeeklyTaskService().apply({ projectId: req.projectId, taskId: req.params.taskId, userId: userIdOf(req), planId: req.user?.subscription?.plan ?? null });
    return respondWithTask(res, out);
  } catch (error) { return sendError(res, error, 'apply'); }
}

/** POST .../weekly-tasks/:taskId/undo  body { changeIds?: string[] } */
export async function undoTask(req, res) {
  try {
    const ids = Array.isArray(req.body?.changeIds) ? req.body.changeIds.filter((x) => typeof x === 'string').slice(0, MAX_TARGETS) : null;
    const out = await getWeeklyTaskService().undo({ projectId: req.projectId, taskId: req.params.taskId, userId: userIdOf(req), changeIds: ids });
    return respondWithTask(res, out);
  } catch (error) { return sendError(res, error, 'undo'); }
}

/** POST .../weekly-tasks/:taskId/mark-done */
export async function markTaskDone(req, res) {
  try {
    const out = await getWeeklyTaskService().markDone({ projectId: req.projectId, taskId: req.params.taskId, userId: userIdOf(req) });
    return respondWithTask(res, out);
  } catch (error) { return sendError(res, error, 'mark-done'); }
}

/** POST .../weekly-tasks/:taskId/unmark */
export async function unmarkTask(req, res) {
  try {
    const out = await getWeeklyTaskService().unmark({ projectId: req.projectId, taskId: req.params.taskId, userId: userIdOf(req) });
    return respondWithTask(res, out);
  } catch (error) { return sendError(res, error, 'unmark'); }
}

/** POST .../weekly-tasks/:taskId/skip  body { reason: not_relevant|already_done|too_hard|later|other, note? } */
export async function skipTask(req, res) {
  try {
    const out = await getWeeklyTaskService().skip({
      projectId: req.projectId, taskId: req.params.taskId, userId: userIdOf(req),
      reason: typeof req.body?.reason === 'string' ? req.body.reason : null, note: typeof req.body?.note === 'string' ? req.body.note : null,
    });
    return respondWithTask(res, out);
  } catch (error) { return sendError(res, error, 'skip'); }
}

/** POST .../weekly-tasks/:taskId/snooze  body { weeks: 1-4 } */
export async function snoozeTask(req, res) {
  try {
    const out = await getWeeklyTaskService().snooze({ projectId: req.projectId, taskId: req.params.taskId, userId: userIdOf(req), weeks: req.body?.weeks });
    return respondWithTask(res, out);
  } catch (error) { return sendError(res, error, 'snooze'); }
}

/** POST .../weekly-tasks/:taskId/agent — opens (or reuses) the AI Agent conversation for this task. */
export async function agentHandoff(req, res) {
  try {
    const out = await getWeeklyTaskService().handoffToAgent({ projectId: req.projectId, taskId: req.params.taskId, userId: userIdOf(req), planId: req.user?.subscription?.plan ?? null });
    return res.status(out.created ? 201 : 200).json({ success: true, created: out.created, conversationId: out.conversationId, runId: out.runId, task: toPublicTask(out.task) });
  } catch (error) { return sendError(res, error, 'agent'); }
}

const toPublicSettings = (s) => ({
  enabled: s.enabled, includeDev: s.includeDev, maxTasks: s.maxTasks, skipCooldownWeeks: s.skipCooldownWeeks, timezone: s.timezone ?? null,
  dayOfWeek: s.dayOfWeek, localTime: s.localTime, emailEnabled: s.emailEnabled !== false, rankRescanMax: s.rankRescanMax,
  schedulerOn: weeklyConfig().scheduler.enabled,
});

/** The user-facing settings fields only (what toPublicSettings shows, minus schedulerOn, which comes from env on every request). */
const SETTINGS_FIELDS = ['enabled', 'includeDev', 'maxTasks', 'skipCooldownWeeks', 'timezone', 'dayOfWeek', 'localTime', 'emailEnabled', 'rankRescanMax'];
const pickSettings = (s) => Object.fromEntries(SETTINGS_FIELDS.map((k) => [k, s[k] ?? null]));

/** GET /api/projects/:projectId/weekly-settings  (read cache per project; every model write clears it, see WeeklyTaskSettings.js) */
export async function getSettings(req, res) {
  try {
    const saved = await cache.getOrSet(weeklySettingsCacheKey(req.projectId), WEEKLY_SETTINGS_CACHE_TTL_SECONDS, async () => pickSettings(await settingsFor(req.projectId)));
    return res.json({ success: true, settings: toPublicSettings(saved) });
  } catch (error) { return sendError(res, error, 'settings'); }
}

/** PUT /api/projects/:projectId/weekly-settings  body { includeDev?, maxTasks?, skipCooldownWeeks?, timezone? } (only these) */
export async function putSettings(req, res) {
  try {
    const b = req.body && typeof req.body === 'object' ? req.body : {};
    const set = {};
    if (b.includeDev !== undefined) {
      if (typeof b.includeDev !== 'boolean') throw new WeeklyTaskError('INVALID_BODY', 400, 'includeDev must be true or false.');
      set.includeDev = b.includeDev;
    }
    if (b.maxTasks !== undefined) {
      if (!Number.isInteger(b.maxTasks) || b.maxTasks < 5 || b.maxTasks > 8) throw new WeeklyTaskError('INVALID_BODY', 400, 'maxTasks must be 5-8.');
      set.maxTasks = b.maxTasks;
    }
    if (b.skipCooldownWeeks !== undefined) {
      if (!Number.isInteger(b.skipCooldownWeeks) || b.skipCooldownWeeks < 1 || b.skipCooldownWeeks > 12) throw new WeeklyTaskError('INVALID_BODY', 400, 'skipCooldownWeeks must be 1-12.');
      set.skipCooldownWeeks = b.skipCooldownWeeks;
    }
    if (b.timezone !== undefined) {
      if (b.timezone !== null && !isValidTimezone(b.timezone)) throw new WeeklyTaskError('INVALID_BODY', 400, 'timezone must be an IANA timezone name or null.');
      set.timezone = b.timezone;
    }
    if (b.dayOfWeek !== undefined) {
      if (!Number.isInteger(b.dayOfWeek) || b.dayOfWeek < 1 || b.dayOfWeek > 7) throw new WeeklyTaskError('INVALID_BODY', 400, 'dayOfWeek must be 1 (Monday) to 7 (Sunday).');
      set.dayOfWeek = b.dayOfWeek;
    }
    if (b.localTime !== undefined) {
      if (typeof b.localTime !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(b.localTime)) throw new WeeklyTaskError('INVALID_BODY', 400, 'localTime must be HH:mm.');
      set.localTime = b.localTime;
    }
    if (b.emailEnabled !== undefined) {
      if (typeof b.emailEnabled !== 'boolean') throw new WeeklyTaskError('INVALID_BODY', 400, 'emailEnabled must be true or false.');
      set.emailEnabled = b.emailEnabled;
      if (b.emailEnabled) set.emailUnsubscribedAt = null;
    }
    if (b.rankRescanMax !== undefined) {
      if (!Number.isInteger(b.rankRescanMax) || b.rankRescanMax < 0 || b.rankRescanMax > 50) throw new WeeklyTaskError('INVALID_BODY', 400, 'rankRescanMax must be 0-50.');
      set.rankRescanMax = b.rankRescanMax;
    }
    if (!Object.keys(set).length) throw new WeeklyTaskError('INVALID_BODY', 400, 'Nothing to change.');
    await WeeklyTaskSettings.findOneAndUpdate({ projectId: req.projectId }, { $set: { ...set, updatedBy: userIdOf(req) }, $setOnInsert: { projectId: req.projectId } }, { upsert: true, returnDocument: 'after' });
    return res.json({ success: true, settings: toPublicSettings(await settingsFor(req.projectId)) });
  } catch (error) { return sendError(res, error, 'settings'); }
}

export default { getPlan, getSettings, putSettings, skipTask, snoozeTask, agentHandoff, getCurrentPlan, listPlans, generateNow, getTask, previewTask, approveTask, applyTask, undoTask, markTaskDone, unmarkTask, toPublicTask, toPublicPlan };
