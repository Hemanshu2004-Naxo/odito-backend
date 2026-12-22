/**
 * Weekly task actions: refresh (link AI Agent changes, mirror AgentChange statuses, verify), preview / approve / apply /
 * undo for auto tasks through the existing AgentChange service, start / mark done / unmark for DIY and dev tasks,
 * skip (reason + cooldown) and snooze for every task, and the AI Agent handoff.
 *
 * Auto-fix safety (design §4 + §9):
 *   - nothing is written without a preview (live read) and an approval of the exact fingerprint the user saw;
 *   - the backup is the AgentChange itself (`before` read live, `afterObserved` read back) — fix_backups is a read model;
 *   - one-click undo = changeService.undo, which refuses when the live value is no longer what Odito wrote;
 *   - per-site limits count APPLIED TASKS (5/day, 15/week) and FIELD WRITES (50/day), from task_events;
 *   - at most one apply/undo in flight per site (weekly_site_locks); writes inside a task are sequential with spacing;
 *   - a site that cannot be reached / has no Bridge is refused BEFORE any change is executed; an ambiguous write stays
 *     apply_uncertain on the AgentChange and is decided by its sweep, by reading, never by repeating.
 */
import os from 'os';
import mongoose from 'mongoose';
import WeeklyTask from '../model/WeeklyTask.js';
import WeeklyPlan from '../model/WeeklyPlan.js';
import WeeklyTaskEvent from '../model/WeeklyTaskEvent.js';
import WeeklySiteLock from '../model/WeeklySiteLock.js';
import { settingsFor } from '../model/WeeklyTaskSettings.js';
import { WeeklyTaskError, statusFromChanges, canTransition, CLOSED_STATUSES } from '../model/weeklyTaskStatus.js';
import { weeklyConfig, planLimitsFor } from '../config.js';
import { normalizeUrlKey } from '../rules/urlKey.js';
import { FIELDS, fieldsOf, valueKey, linkToolsOf, isWixTool, WIX_KEY } from './fields.js';
import { loadSiteConnections, canApply, applyPlatform } from './sitePlatform.js';
import { templateExplanation } from './explanations.js';
import { verifyTask } from './verifier.js';
import { recordEvent, emitWeekly } from './taskEvents.js';
import { isSiteAccessError } from '../../external_integration/signing/pushErrors.js';
import { buildAgentMessage, changeMatchesTask } from './agentHandoff.js';

const DAY = 24 * 60 * 60 * 1000;
const WEEK = 7 * DAY;
const RENEWABLE = ['suggested', 'failed', 'rolled_back'];
const WRITTEN_OR_GOING = ['executed', 'verified', 'executing', 'apply_uncertain', 'rolling_back'];
export const SKIP_REASONS = Object.freeze(['not_relevant', 'already_done', 'too_hard', 'later', 'other']);
const clean = (s) => (typeof s === 'string' ? s.replace(/\s+/g, ' ').trim() : '');

export function createWeeklyTaskService({
  Task = WeeklyTask,
  Plan = WeeklyPlan,
  Event = WeeklyTaskEvent,
  Lock = WeeklySiteLock,
  changeService: injectedChangeService = null,
  ChangeModel = null,
  RunModel = null,
  agentRunner = null,
  siteContext = null,
  wix = null,
  siteConnections = null,
  db = null,
  config = weeklyConfig(),
  now = () => new Date(),
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  holder = `${os.hostname()}:${process.pid}`,
} = {}) {
  const getDb = () => db || mongoose.connection.db;
  async function changes() {
    if (injectedChangeService) return injectedChangeService;
    return (await import('../../agent/service/changeService.js')).getChangeService();
  }
  async function changeModel() {
    if (ChangeModel) return ChangeModel;
    return (await import('../../agent/model/AgentChange.js')).default;
  }
  async function runModel() {
    if (RunModel) return RunModel;
    return (await import('../../agent/model/AgentRun.js')).default;
  }
  async function runner() {
    if (agentRunner) return agentRunner;
    return (await import('../../agent/service/agentRunner.js')).getAgentRunner();
  }
  async function site(projectId) {
    if (siteContext) return siteContext(projectId);
    return (await import('../../agent/service/changeService.js')).defaultSiteContext(projectId);
  }

  async function wixApi() {
    if (wix) return wix;
    return (await import('../../external_integration/wix/wixService.js')).default;
  }
  async function connectionsOf(projectId) {
    if (siteConnections) return siteConnections(projectId);
    return loadSiteConnections(projectId, { db: getDb() });
  }
  /** Where this task's fix is written: 'wix' only when the task was made (or switched) for a Wix site. */
  const platformOfTask = (task) => (task.fix?.platform === 'wix' ? 'wix' : 'wordpress');

  async function loadOwned(projectId, taskId) {
    if (!mongoose.isValidObjectId(taskId) || !mongoose.isValidObjectId(projectId)) throw new WeeklyTaskError('NOT_FOUND', 404, 'Task not found.');
    const task = await Task.findOne({ _id: taskId, projectId });
    if (!task) throw new WeeklyTaskError('NOT_FOUND', 404, 'Task not found.');
    return task;
  }

  async function linkedChanges(task) {
    const ids = (task.fix?.changes || []).map((c) => c.changeId);
    if (!ids.length) return [];
    const M = await changeModel();
    return M.find({ _id: { $in: ids }, projectId: task.projectId }).lean();
  }

  /** Moves a task through intermediate states when needed (e.g. suggested -> in_progress -> verified). */
  async function moveTo(task, to, { actor, code = null, set = {} } = {}) {
    if (task.status === to) {
      if (Object.keys(set).length) return Task.findOneAndUpdate({ _id: task._id, projectId: task.projectId }, { $set: set }, { returnDocument: 'after' });
      return task;
    }
    const path = [];
    if (canTransition(task.type, task.status, to)) path.push(to);
    else if (task.type !== 'auto' && task.status === 'suggested' && to === 'verified') path.push('in_progress', 'verified');
    else if (task.type === 'auto' && task.status === 'rolled_back' && to === 'approved') path.push('suggested', 'approved');
    else if (task.type === 'auto' && ['suggested', 'failed'].includes(task.status) && to === 'applied') path.push('approved', 'applied');
    else if (task.type === 'auto' && task.status === 'suggested' && to === 'failed') path.push('approved', 'failed');
    else if (task.type === 'auto' && task.status === 'rolled_back' && to === 'applied') path.push('suggested', 'approved', 'applied');
    else return null;
    let current = task;
    for (let i = 0; i < path.length; i += 1) {
      const next = await Task.transition({ id: current._id, projectId: current.projectId, type: current.type, from: current.status, to: path[i], now: now(), set: i === path.length - 1 ? set : {} });
      if (!next) return null;
      await recordEvent({ task: next, type: 'status_synced', actor, from: current.status, to: next.status, code }, { Model: Event });
      current = next;
    }
    emitWeekly('taskUpdated', { projectId: current.projectId, planId: current.planId, taskId: current._id, status: current.status });
    return current;
  }

  /** Links changes the AI Agent proposed in this task's conversation for THIS task's targets (source 'agent'). */
  async function linkAgentChanges(task) {
    const cid = task.agent?.conversationId;
    if (!cid || task.type !== 'auto') return task;
    const Run = await runModel();
    const runs = await Run.find({ projectId: task.projectId, $or: [{ _id: cid }, { conversationId: cid }] }, { _id: 1 }).lean();
    const runIds = runs.map((r) => r._id);
    if (!runIds.length) return task;
    const M = await changeModel();
    const found = await M.find({ projectId: task.projectId, runId: { $in: runIds }, tool: { $in: linkToolsOf(task.catalogId) }, status: { $nin: ['rejected', 'expired'] } }).lean();
    const have = new Set((task.fix?.changes || []).map((c) => String(c.changeId)));
    const add = found.filter((c) => !have.has(String(c._id)) && changeMatchesTask(task, c))
      .map((c) => ({ changeId: c._id, targetUrl: c.target?.url ?? null, tool: c.tool, source: 'agent', status: c.status }));
    const knownRuns = new Set((task.agent?.runIds || []).map(String));
    const newRuns = runIds.filter((r) => !knownRuns.has(String(r)));
    if (!add.length && !newRuns.length) return task;
    const updated = await Task.findOneAndUpdate(
      { _id: task._id, projectId: task.projectId },
      { $push: { 'fix.changes': { $each: add } }, $addToSet: { 'agent.runIds': { $each: newRuns } }, $set: { 'fix.channel': 'agent_change' } },
      { returnDocument: 'after' },
    );
    for (const c of add) await recordEvent({ task: updated, type: 'preview_created', actor: { kind: 'llm' }, code: 'AGENT_PROPOSAL_LINKED', data: { changeId: String(c.changeId), tool: c.tool } }, { Model: Event });
    return updated;
  }

  /** Snoozed task whose time has come goes back to suggested (only while its plan is the current one is not required). */
  async function wake(task) {
    if (task.status !== 'snoozed' || !task.snoozedUntil || new Date(task.snoozedUntil) > now()) return task;
    return (await moveTo(task, 'suggested', { actor: { kind: 'system' }, code: 'SNOOZE_ENDED', set: { snoozedUntil: null } })) || task;
  }

  /**
   * Links agent changes, mirrors the linked AgentChange statuses onto the task and runs its verification. Safe to call
   * on every read: it only reads data Odito already stored.
   */
  /**
   * An auto task shown as DIY (nothing could write it when the plan was made) becomes one-click once the project can
   * write its fields: WordPress connected, or a tested Wix connection for titles / meta descriptions. Never the reverse:
   * a lost connection is reported when the owner previews or applies.
   */
  async function syncApplyability(task) {
    if (task.type !== 'auto' || task.manualFallback !== true || CLOSED_STATUSES.includes(task.status) || !fieldsOf(task.catalogId)) return task;
    let conn;
    try { conn = await connectionsOf(task.projectId); } catch { return task; }
    if (!canApply(conn, task.catalogId)) return task;
    const platform = applyPlatform(conn);
    const connectionId = conn[platform]?.connectionId;
    const plain = typeof task.toObject === 'function' ? task.toObject() : task;
    const explanation = templateExplanation({ ...plain, manualFallback: false, fix: { ...(plain.fix || {}), platform } });
    const next = await Task.findOneAndUpdate(
      { _id: task._id, projectId: task.projectId, manualFallback: true },
      { $set: { manualFallback: false, 'fix.channel': 'agent_change', 'fix.platform': platform, 'fix.connectionId': connectionId && mongoose.isValidObjectId(connectionId) ? new mongoose.Types.ObjectId(connectionId) : null, explanation } },
      { returnDocument: 'after' },
    );
    if (next) await recordEvent({ task: next, type: 'status_synced', actor: { kind: 'system' }, from: next.status, to: next.status, code: 'NOW_APPLIABLE', data: { platform } }, { Model: Event });
    return next || task;
  }

  async function refresh(task, { plan = null } = {}) {
    let current = await syncApplyability(await wake(task));
    current = await linkAgentChanges(current);
    const list = await linkedChanges(current);
    if (current.type === 'auto' && list.length) {
      const byId = new Map(list.map((c) => [String(c._id), c.status]));
      const links = (current.fix.changes || []).map((l) => ({ changeId: l.changeId, targetUrl: l.targetUrl, tool: l.tool ?? null, source: l.source || 'drawer', status: byId.get(String(l.changeId)) ?? l.status }));
      const changed = links.some((l, i) => l.status !== current.fix.changes[i].status);
      if (changed) current = await Task.findOneAndUpdate({ _id: current._id, projectId: current.projectId }, { $set: { 'fix.changes': links } }, { returnDocument: 'after' });
      const derived = statusFromChanges(list);
      // A verified task stays verified while its changes are simply written; an undo (full or partial) moves it back.
      const undoTouched = list.some((c) => ['rolling_back', 'rolled_back', 'rollback_conflict'].includes(c.status));
      const keep = ['done', 'skipped', 'snoozed'].includes(current.status) || (current.status === 'verified' && !undoTouched);
      if (derived && derived !== current.status && !keep) {
        current = (await moveTo(current, derived, { actor: { kind: 'system' }, code: 'CHANGE_STATUS' })) || current;
      }
    }
    if (['applied', 'suggested', 'in_progress', 'verified'].includes(current.status)) {
      const p = plan || await Plan.findById(current.planId).lean();
      const verification = await verifyTask(current, { db: getDb(), changes: list, plan: p, now: now() });
      if (verification) {
        current = await Task.findOneAndUpdate({ _id: current._id, projectId: current.projectId }, { $set: { verification } }, { returnDocument: 'after' });
        if (verification.status === 'verified' && current.status !== 'verified') {
          const moved = await moveTo(current, 'verified', { actor: { kind: 'system' }, code: 'VERIFIED' });
          if (moved) { current = moved; await recordEvent({ task: current, type: 'verified', actor: { kind: 'system' }, data: { text: verification.outcome?.text ?? null } }, { Model: Event }); }
        } else if (verification.status === 'not_fixed' && current.status === 'verified') {
          current = (await moveTo(current, current.type === 'auto' ? 'applied' : 'in_progress', { actor: { kind: 'system' }, code: 'NO_LONGER_HOLDS' })) || current;
        }
      }
    }
    return current;
  }

  // ── auto tasks ──────────────────────────────────────────────────────────────────────────────────────────────────
  function assertAuto(task) {
    if (task.type !== 'auto' || !fieldsOf(task.catalogId)) throw new WeeklyTaskError('NOT_AUTO', 409, 'Only auto tasks can be previewed or applied.');
    if (task.manualFallback && platformOfTask(task) === 'wix') {
      if (task.catalogId === 'AUTO-ALT') throw new WeeklyTaskError('NOT_ON_WIX', 409, 'Odito cannot change image alt text on Wix: add it in the Wix editor, using the steps in this task.');
      throw new WeeklyTaskError('WIX_NOT_CONNECTED', 409, 'Connect Wix (Settings → Connected accounts → Wix) to let Odito apply this task.');
    }
    if (task.manualFallback) throw new WeeklyTaskError('WORDPRESS_NOT_CONNECTED', 409, 'Connect WordPress to let Odito apply this task.');
    if (!config.autofixEnabled) throw new WeeklyTaskError('AUTOFIX_DISABLED', 503, 'One-click fixes are switched off right now.');
  }

  const sameTarget = (change, target) => (change.tool === 'image_alt'
    ? change.target?.url === target.url || String(change.target?.id) === String(target.refId)
    : normalizeUrlKey(change.target?.url) === normalizeUrlKey(target.url));

  /** The image's media-library file must be the file the crawl saw (guards a wrong wp-image-N class). */
  function sameFile(change, target) {
    const file = String(change.target?.file || '').replace(/^\/+/, '');
    if (!file) return false;
    try { return decodeURIComponent(new URL(target.url).pathname).endsWith(file) || decodeURIComponent(new URL(target.url).pathname).includes(file.replace(/\.[a-z0-9]+$/i, '')); } catch { return false; }
  }

  /**
   * Reads the live values and creates (or reuses) one AgentChange proposal per target and field. `values` lets the
   * owner edit the suggestions; every value is checked by the weekly bounds AND the agent writer.
   */
  async function preview({ projectId, taskId, values = {}, userId }) {
    if (!userId) throw new WeeklyTaskError('UNAUTHENTICATED', 401, 'A signed-in user is required.');
    let task = await refresh(await loadOwned(projectId, taskId));
    assertAuto(task);
    if (!RENEWABLE.includes(task.status) && task.status !== 'approved' && task.status !== 'applied') throw new WeeklyTaskError('NOT_PREVIEWABLE', 409, `A task that is ${task.status} cannot be previewed again.`);
    if (platformOfTask(task) === 'wix') return previewOnWix({ projectId, task, values, userId });
    const svc = await changes();
    const spec = fieldsOf(task.catalogId);
    const existing = await linkedChanges(task);
    const results = [];
    const links = [];
    let stop = null;
    for (const target of task.targets.filter((t) => t.url && (t.kind === 'page' || t.kind === 'image'))) {
      const entered = spec.fields.map((field) => {
        const key = valueKey(task.catalogId, field, target);
        const raw = Object.prototype.hasOwnProperty.call(values || {}, key) ? values[key] : task.suggestions?.[key]?.value;
        return { field, key, value: clean(raw) };
      });
      if (spec.optional && entered.every((e) => !e.value)) {
        results.push({ url: target.url, key: valueKey(task.catalogId, spec.fields[0], target), field: spec.fields[0], ok: false, code: 'VALUE_REQUIRED' });
        for (const c of existing.filter((x) => sameTarget(x, target) && WRITTEN_OR_GOING.includes(x.status))) links.push({ changeId: c._id, targetUrl: target.url, tool: c.tool, source: c.source || 'drawer', status: c.status });
        continue;
      }
      for (const { field, key, value } of entered) {
        const tool = FIELDS[field].tool;
        const prior = existing.filter((c) => c.tool === tool && sameTarget(c, target));
        const keepWritten = () => { for (const c of prior.filter((x) => WRITTEN_OR_GOING.includes(x.status))) links.push({ changeId: c._id, targetUrl: target.url, tool, source: 'drawer', status: c.status }); };
        if (stop) { results.push({ url: target.url, key, field, ok: false, code: stop }); keepWritten(); continue; }
        if (spec.optional && !value) { keepWritten(); continue; } // optional field left empty: unchanged
        const problems = FIELDS[field].problems(value);
        if (!value || problems.length) { results.push({ url: target.url, key, field, ok: false, code: value ? 'INVALID_VALUE' : 'VALUE_REQUIRED', problems }); keepWritten(); continue; }
        const written = prior.find((c) => WRITTEN_OR_GOING.includes(c.status));
        if (written) {
          links.push({ changeId: written._id, targetUrl: target.url, tool, source: 'drawer', status: written.status });
          results.push({ url: target.url, key, field, ok: true, changeId: String(written._id), status: written.status, before: written.before, after: written.after, fingerprint: written.fingerprint, alreadyApplied: true });
          continue;
        }
        try {
          const raw = tool === 'image_alt' ? { attachmentId: Number(target.refId), url: target.url } : { url: target.url };
          const { change } = await svc.propose({ projectId, tool, target: raw, after: value, proposedBy: { kind: 'system', model: null }, reason: `Weekly task ${task.catalogId} (${task.weekKey})` });
          if (tool === 'image_alt' && !sameFile(change, target)) {
            try { await svc.reject({ projectId, changeId: change._id, userId }); } catch { /* moved on */ }
            results.push({ url: target.url, key, field, ok: false, code: 'IMAGE_IDENTITY_MISMATCH' });
            continue;
          }
          for (const c of prior.filter((x) => ['proposed', 'approved'].includes(x.status) && String(x._id) !== String(change._id))) {
            try { await svc.reject({ projectId, changeId: c._id, userId }); } catch { /* already moved on */ }
          }
          links.push({ changeId: change._id, targetUrl: target.url, tool, source: 'drawer', status: change.status });
          results.push({ url: target.url, key, field, ok: true, changeId: String(change._id), status: change.status, before: change.before ?? null, after: change.after, fingerprint: change.fingerprint, bridgeVersion: change.bridgeVersion ?? null });
        } catch (error) {
          results.push({ url: target.url, key, field, ok: false, code: error?.code || 'PREVIEW_FAILED', message: error?.message || null });
          if (['BRIDGE_REQUIRED', 'NOT_CONNECTED'].includes(error?.code) || isSiteAccessError(error) || error?.statusCode === 404) stop = error.code || 'PREVIEW_FAILED';
        }
      }
    }
    // Agent-linked changes that the drawer did not touch stay linked.
    const kept = new Set(links.map((l) => String(l.changeId)));
    for (const l of task.fix?.changes || []) if (l.source === 'agent' && !kept.has(String(l.changeId))) links.push(l.toObject ? l.toObject() : l);
    task = await Task.findOneAndUpdate({ _id: task._id, projectId }, { $set: { 'fix.channel': 'agent_change', 'fix.changes': links, lastError: { code: null, message: null } } }, { returnDocument: 'after' });
    await recordEvent({ task, type: 'preview_created', actor: { kind: 'user', userId }, data: { ok: results.filter((r) => r.ok).length, failed: results.filter((r) => !r.ok).length } }, { Model: Event });
    return { task, results };
  }

  /**
   * Wix preview: ONE proposal per page carrying only the field(s) entered (an empty AUTO-CTR field stays as Wix has it).
   * Every value passes the weekly bounds here and the Wix writer's checks; the page must be in the Wix page index.
   */
  async function previewOnWix({ projectId, task: start, values = {}, userId }) {
    let task = start;
    const api = await wixApi();
    const svc = await changes();
    const spec = fieldsOf(task.catalogId);
    const existing = await linkedChanges(task);
    const results = [];
    const links = [];
    let stop = null;
    for (const target of task.targets.filter((t) => t.url && t.kind === 'page')) {
      const prior = existing.filter((c) => isWixTool(c.tool) && sameTarget(c, target));
      const keepWritten = () => { for (const c of prior.filter((x) => WRITTEN_OR_GOING.includes(x.status))) links.push({ changeId: c._id, targetUrl: target.url, tool: c.tool, source: c.source || 'drawer', status: c.status }); };
      const entered = spec.fields.map((field) => {
        const key = valueKey(task.catalogId, field, target);
        const raw = Object.prototype.hasOwnProperty.call(values || {}, key) ? values[key] : task.suggestions?.[key]?.value;
        return { field, key, value: clean(raw) };
      });
      const filled = entered.filter((e) => e.value);
      if (stop) { for (const e of entered) results.push({ url: target.url, key: e.key, field: e.field, ok: false, code: stop }); keepWritten(); continue; }
      const missing = spec.optional ? (filled.length ? [] : [entered[0]]) : entered.filter((e) => !e.value);
      if (missing.length) { for (const e of missing) results.push({ url: target.url, key: e.key, field: e.field, ok: false, code: 'VALUE_REQUIRED' }); keepWritten(); continue; }
      const invalid = filled.map((e) => ({ ...e, problems: FIELDS[e.field].problems(e.value) })).filter((e) => e.problems.length);
      if (invalid.length) { for (const e of invalid) results.push({ url: target.url, key: e.key, field: e.field, ok: false, code: 'INVALID_VALUE', problems: e.problems }); keepWritten(); continue; }
      const written = prior.find((c) => WRITTEN_OR_GOING.includes(c.status));
      if (written) {
        links.push({ changeId: written._id, targetUrl: target.url, tool: written.tool, source: written.source || 'drawer', status: written.status });
        for (const e of filled) results.push({ url: target.url, key: e.key, field: e.field, ok: true, changeId: String(written._id), status: written.status, before: written.before?.[WIX_KEY[e.field]] ?? null, after: written.after?.[WIX_KEY[e.field]] ?? null, fingerprint: written.fingerprint, alreadyApplied: true });
        continue;
      }
      try {
        const args = { projectId, pageUrl: target.url, reason: `Weekly task ${task.catalogId} (${task.weekKey})` };
        for (const e of filled) args[WIX_KEY[e.field]] = e.value;
        const { change } = await api.proposePageSeo(args);
        for (const c of prior.filter((x) => ['proposed', 'approved'].includes(x.status) && String(x._id) !== String(change._id))) {
          try { await svc.reject({ projectId, changeId: c._id, userId }); } catch { /* already moved on */ }
        }
        links.push({ changeId: change._id, targetUrl: target.url, tool: change.tool, source: 'drawer', status: change.status });
        for (const e of filled) results.push({ url: target.url, key: e.key, field: e.field, ok: true, changeId: String(change._id), status: change.status, before: change.before?.[WIX_KEY[e.field]] ?? null, after: change.after?.[WIX_KEY[e.field]] ?? e.value, fingerprint: change.fingerprint });
      } catch (error) {
        for (const e of filled) results.push({ url: target.url, key: e.key, field: e.field, ok: false, code: error?.code || 'PREVIEW_FAILED', message: error?.message || null });
        // The connection itself is unusable: the other pages would fail the same way.
        if (['NOT_CONNECTED', 'KEY_UNREADABLE'].includes(error?.code) || [401, 403].includes(error?.statusCode)) stop = error.code || 'PREVIEW_FAILED';
      }
    }
    const kept = new Set(links.map((l) => String(l.changeId)));
    for (const l of task.fix?.changes || []) if (l.source === 'agent' && !kept.has(String(l.changeId))) links.push(l.toObject ? l.toObject() : l);
    task = await Task.findOneAndUpdate({ _id: task._id, projectId }, { $set: { 'fix.channel': 'agent_change', 'fix.changes': links, lastError: { code: null, message: null } } }, { returnDocument: 'after' });
    await recordEvent({ task, type: 'preview_created', actor: { kind: 'user', userId }, data: { ok: results.filter((r) => r.ok).length, failed: results.filter((r) => !r.ok).length, platform: 'wix' } }, { Model: Event });
    return { task, results };
  }

  /** Approves exactly the proposals the user saw: every { changeId, fingerprint } must belong to this task and match. */
  async function approve({ projectId, taskId, changes: approvals = [], userId }) {
    if (!userId) throw new WeeklyTaskError('UNAUTHENTICATED', 401, 'A signed-in user is required.');
    let task = await refresh(await loadOwned(projectId, taskId));
    assertAuto(task);
    if (!Array.isArray(approvals) || !approvals.length) throw new WeeklyTaskError('NOTHING_TO_APPROVE', 400, 'Choose at least one change to approve.');
    const linked = await linkedChanges(task);
    const byId = new Map(linked.map((c) => [String(c._id), c]));
    const svc = await changes();
    const results = [];
    const seen = new Set();
    for (const a of approvals) {
      // On Wix one change carries a page's title AND description, so the same change can be listed twice.
      if (seen.has(String(a?.changeId))) continue;
      seen.add(String(a?.changeId));
      const c = byId.get(String(a?.changeId));
      if (!c) { results.push({ changeId: a?.changeId ?? null, ok: false, code: 'NOT_IN_TASK' }); continue; }
      if (typeof a.fingerprint !== 'string' || a.fingerprint !== c.fingerprint) { results.push({ changeId: String(c._id), ok: false, code: 'PROPOSAL_CHANGED' }); continue; }
      if (c.status === 'approved') { results.push({ changeId: String(c._id), ok: true, status: 'approved' }); continue; }
      try {
        const done = await svc.approve({ projectId, changeId: c._id, userId });
        results.push({ changeId: String(c._id), ok: true, status: done.status });
      } catch (error) {
        results.push({ changeId: String(c._id), ok: false, code: error?.code || 'APPROVE_FAILED', message: error?.message || null });
      }
    }
    task = await refresh(task);
    if (results.some((r) => r.ok)) await recordEvent({ task, type: 'approved', actor: { kind: 'user', userId }, data: { approved: results.filter((r) => r.ok).length } }, { Model: Event });
    return { task, results };
  }

  async function countSince(connectionId, type, sinceMs) {
    if (!connectionId) return 0;
    return Event.countDocuments({ connectionId, type, at: { $gte: new Date(now().getTime() - sinceMs) } });
  }

  async function checkLimits({ connectionId, plan, writes }) {
    const limits = planLimitsFor(plan);
    const [day, week, fields] = await Promise.all([
      countSince(connectionId, 'applied', DAY), countSince(connectionId, 'applied', WEEK), countSince(connectionId, 'field_written', DAY),
    ]);
    if (day >= limits.appliedTasksPerDay) throw new WeeklyTaskError('SITE_DAILY_LIMIT', 429, `This site already had ${day} tasks applied in the last 24 hours (limit ${limits.appliedTasksPerDay}). Try again tomorrow.`);
    if (week >= limits.appliedTasksPerWeek) throw new WeeklyTaskError('SITE_WEEKLY_LIMIT', 429, `This site already had ${week} tasks applied in the last 7 days (limit ${limits.appliedTasksPerWeek}).`);
    if (fields + writes > limits.fieldWritesPerDay) throw new WeeklyTaskError('SITE_WRITE_LIMIT', 429, `This would exceed ${limits.fieldWritesPerDay} field changes on this site in 24 hours.`);
  }

  async function withSiteLock(connectionId, taskId, fn) {
    const key = `site:${connectionId}`;
    const t = now();
    try {
      await Lock.findOneAndUpdate({ key, expiresAt: { $lte: t } }, { $set: { key, holder, taskId, expiresAt: new Date(t.getTime() + config.siteLockMs) } }, { upsert: true, returnDocument: 'after' });
    } catch (error) {
      if (error?.code === 11000) throw new WeeklyTaskError('SITE_BUSY', 409, 'Another change is being applied to this site. Try again in a moment.');
      throw error;
    }
    try { return await fn(); } finally { await Lock.deleteOne({ key, holder }).catch(() => {}); }
  }

  /** Executes this task's approved changes one by one. */
  async function apply({ projectId, taskId, userId, planId: ownerPlan = null }) {
    if (!userId) throw new WeeklyTaskError('UNAUTHENTICATED', 401, 'A signed-in user is required.');
    let task = await refresh(await loadOwned(projectId, taskId));
    assertAuto(task);
    const linked = await linkedChanges(task);
    const approved = linked.filter((c) => c.status === 'approved');
    if (!approved.length) throw new WeeklyTaskError('NOTHING_APPROVED', 409, 'Approve the changes first.');

    let ctx;
    if (platformOfTask(task) === 'wix') {
      // Wix: the change service writes through the Wix connection (no Bridge). Limits and the site lock use its id.
      try { ctx = await (await wixApi()).getSiteContext(projectId); } catch (error) {
        const message = 'Odito could not use your Wix connection. Check it in Settings → Connected accounts → Wix and try again.';
        await Task.findOneAndUpdate({ _id: task._id, projectId }, { $set: { lastError: { code: 'WIX_NOT_CONNECTED', message } } });
        throw new WeeklyTaskError('WIX_NOT_CONNECTED', 409, message, { cause: error?.code || null });
      }
    } else {
      try { ctx = await site(projectId); } catch (error) {
        // The plugin connection knows why (blocked, wrong clock, not allowed any more): say that instead.
        const reason = isSiteAccessError(error) ? error.message : null;
        await Task.findOneAndUpdate({ _id: task._id, projectId }, { $set: { lastError: { code: 'WP_UNREACHABLE', message: reason || 'WordPress could not be reached. Check the connection and try again.' } } });
        throw new WeeklyTaskError('WP_UNREACHABLE', 502, reason || 'WordPress could not be reached. Check the connection in Settings and try again.', { cause: error?.code || null });
      }
      if (!ctx?.bridge?.installed) throw new WeeklyTaskError('BRIDGE_REQUIRED', 422, 'Install or update the Odito plugin to apply this task.');
    }
    const connectionId = ctx?.connection?._id ? String(ctx.connection._id) : null;
    if (!connectionId) throw new WeeklyTaskError(platformOfTask(task) === 'wix' ? 'WIX_NOT_CONNECTED' : 'WP_UNREACHABLE', 502, platformOfTask(task) === 'wix' ? 'Odito could not use your Wix connection.' : 'WordPress could not be reached.');
    await checkLimits({ connectionId, plan: ownerPlan, writes: approved.length });

    const svc = await changes();
    const results = await withSiteLock(connectionId, task._id, async () => {
      await recordEvent({ task, connectionId, type: 'apply_started', actor: { kind: 'user', userId }, data: { changes: approved.length } }, { Model: Event });
      const out = [];
      for (let i = 0; i < approved.length; i += 1) {
        if (i > 0) await sleep(config.writeSpacingMs);
        const c = approved[i];
        try {
          const done = await svc.execute({ projectId, changeId: c._id, userId });
          out.push({ changeId: String(c._id), url: c.target?.url, ok: ['executed', 'verified'].includes(done.status), status: done.status, code: done.error?.code ?? null });
          if (['executed', 'verified', 'apply_uncertain'].includes(done.status)) {
            await recordEvent({ task, connectionId, type: 'field_written', actor: { kind: 'user', userId }, code: done.status, data: { changeId: String(c._id), url: c.target?.url } }, { Model: Event });
          }
        } catch (error) {
          out.push({ changeId: String(c._id), url: c.target?.url, ok: false, code: error?.code || 'APPLY_FAILED', message: error?.message || null });
        }
      }
      return out;
    });
    task = await Task.findOneAndUpdate({ _id: task._id, projectId }, { $set: { 'fix.connectionId': connectionId } }, { returnDocument: 'after' });
    task = await refresh(task);
    if (results.some((r) => r.ok)) await recordEvent({ task, connectionId, type: 'applied', actor: { kind: 'user', userId }, data: { written: results.filter((r) => r.ok).length } }, { Model: Event });
    if (results.some((r) => !r.ok)) {
      const first = results.find((r) => !r.ok);
      task = await Task.findOneAndUpdate({ _id: task._id, projectId }, { $set: { lastError: { code: first.code, message: first.message || null } } }, { returnDocument: 'after' });
      await recordEvent({ task, connectionId, type: 'apply_failed', actor: { kind: 'user', userId }, code: first.code }, { Model: Event });
    }
    return { task, results };
  }

  /** Undoes the task's written changes (all, or the listed ones). */
  async function undo({ projectId, taskId, userId, changeIds = null }) {
    if (!userId) throw new WeeklyTaskError('UNAUTHENTICATED', 401, 'A signed-in user is required.');
    let task = await refresh(await loadOwned(projectId, taskId));
    if (task.type !== 'auto') throw new WeeklyTaskError('NOT_AUTO', 409, 'Only auto tasks can be undone.');
    const linked = await linkedChanges(task);
    const wanted = Array.isArray(changeIds) && changeIds.length ? new Set(changeIds.map(String)) : null;
    const undoable = linked.filter((c) => ['executed', 'verified'].includes(c.status) && (!wanted || wanted.has(String(c._id))));
    if (!undoable.length) throw new WeeklyTaskError('NOTHING_TO_UNDO', 409, 'There is no applied change to undo.');
    const connectionId = task.fix?.connectionId ? String(task.fix.connectionId) : 'unknown';
    const svc = await changes();
    await recordEvent({ task, type: 'undo_requested', actor: { kind: 'user', userId }, data: { changes: undoable.length } }, { Model: Event });
    const results = await withSiteLock(connectionId, task._id, async () => {
      const out = [];
      for (let i = 0; i < undoable.length; i += 1) {
        if (i > 0) await sleep(config.writeSpacingMs);
        const c = undoable[i];
        try {
          const done = await svc.undo({ projectId, changeId: c._id, userId });
          out.push({ changeId: String(c._id), url: c.target?.url, ok: done.status === 'rolled_back', status: done.status, code: done.status === 'rollback_conflict' ? 'ROLLBACK_CONFLICT' : (done.rollback?.error?.code ?? null) });
        } catch (error) {
          out.push({ changeId: String(c._id), url: c.target?.url, ok: false, code: error?.code || 'UNDO_FAILED', message: error?.message || null });
        }
      }
      return out;
    });
    task = await refresh(task);
    if (results.some((r) => r.ok)) await recordEvent({ task, type: 'rolled_back', actor: { kind: 'user', userId }, data: { restored: results.filter((r) => r.ok).length } }, { Model: Event });
    return { task, results };
  }

  // ── DIY / dev tasks ─────────────────────────────────────────────────────────────────────────────────────────────
  async function markDone({ projectId, taskId, userId }) {
    if (!userId) throw new WeeklyTaskError('UNAUTHENTICATED', 401, 'A signed-in user is required.');
    let task = await loadOwned(projectId, taskId);
    if (task.type === 'auto' && !task.manualFallback) throw new WeeklyTaskError('USE_APPLY', 409, 'Odito applies this task for you: use Preview and Apply.');
    if (task.type === 'auto' && platformOfTask(task) === 'wix') {
      if (task.catalogId === 'AUTO-ALT') throw new WeeklyTaskError('CHECKED_BY_CRAWL', 409, 'Odito checks this task after the next crawl of your Wix site.');
      throw new WeeklyTaskError('CONNECT_WIX', 409, 'Odito checks this task after the next crawl. Connect Wix to apply it with one click.');
    }
    if (task.type === 'auto') throw new WeeklyTaskError('CONNECT_WORDPRESS', 409, 'Odito checks this task after the next crawl. Connect WordPress to apply it with one click.');
    if (CLOSED_STATUSES.includes(task.status)) return { task };
    const t = now();
    const next = task.status === 'in_progress'
      ? await Task.findOneAndUpdate({ _id: task._id, projectId, status: 'in_progress' }, { $set: { userMarkedDoneAt: t } }, { returnDocument: 'after' })
      : await Task.transition({ id: task._id, projectId, type: task.type, from: task.status, to: 'in_progress', now: t, set: { userMarkedDoneAt: t } });
    if (!next) throw new WeeklyTaskError('CONFLICT', 409, 'This task changed. Reload and try again.');
    task = next;
    await recordEvent({ task, type: 'marked_done', actor: { kind: 'user', userId } }, { Model: Event });
    task = await refresh(task);
    emitWeekly('taskUpdated', { projectId, planId: task.planId, taskId: task._id, status: task.status });
    return { task };
  }

  async function unmark({ projectId, taskId, userId }) {
    if (!userId) throw new WeeklyTaskError('UNAUTHENTICATED', 401, 'A signed-in user is required.');
    const task = await loadOwned(projectId, taskId);
    if (task.status !== 'in_progress') throw new WeeklyTaskError('NOT_MARKED', 409, 'This task is not marked as done.');
    const next = await Task.transition({ id: task._id, projectId, type: task.type, from: 'in_progress', to: 'suggested', now: now(), set: { userMarkedDoneAt: null, verification: { method: null, status: null, checkedAt: null, reasons: [], baseline: null, observed: null, outcome: { text: null, metrics: [] } } } });
    if (!next) throw new WeeklyTaskError('CONFLICT', 409, 'This task changed. Reload and try again.');
    await recordEvent({ task: next, type: 'unmarked', actor: { kind: 'user', userId } }, { Model: Event });
    emitWeekly('taskUpdated', { projectId, planId: next.planId, taskId: next._id, status: next.status });
    return { task: next };
  }

  // ── skip / snooze (every type) ──────────────────────────────────────────────────────────────────────────────────
  async function withdrawProposals(task, userId) {
    const svc = await changes();
    for (const c of (await linkedChanges(task)).filter((x) => x.status === 'proposed')) {
      try { await svc.reject({ projectId: task.projectId, changeId: c._id, userId }); } catch { /* moved on */ }
    }
  }

  /** Skip: the task leaves this week; the same targets are not suggested again for skipCooldownWeeks (default 4). */
  async function skip({ projectId, taskId, userId, reason = null, note = null }) {
    if (!userId) throw new WeeklyTaskError('UNAUTHENTICATED', 401, 'A signed-in user is required.');
    if (!SKIP_REASONS.includes(reason)) throw new WeeklyTaskError('INVALID_REASON', 400, `reason must be one of: ${SKIP_REASONS.join(', ')}`);
    const task = await refresh(await loadOwned(projectId, taskId));
    if (!canTransition(task.type, task.status, 'skipped')) throw new WeeklyTaskError('NOT_SKIPPABLE', 409, task.status === 'applied' ? 'Odito already changed your site for this task: undo it first, or wait for the check.' : `A task that is ${task.status} cannot be skipped.`);
    const settings = await settingsFor(projectId);
    const t = now();
    const text = typeof note === 'string' && note.trim() ? `${reason}: ${note.trim().slice(0, 200)}` : reason;
    await withdrawProposals(task, userId);
    const next = await Task.transition({ id: task._id, projectId, type: task.type, from: task.status, to: 'skipped', now: t, set: { skip: { at: t, by: userId, reason: text }, cooldownUntil: new Date(t.getTime() + settings.skipCooldownWeeks * WEEK) } });
    if (!next) throw new WeeklyTaskError('CONFLICT', 409, 'This task changed. Reload and try again.');
    await recordEvent({ task: next, type: 'skipped', actor: { kind: 'user', userId }, code: reason, data: { cooldownWeeks: settings.skipCooldownWeeks } }, { Model: Event });
    emitWeekly('taskUpdated', { projectId, planId: next.planId, taskId: next._id, status: next.status });
    return { task: next };
  }

  /** Snooze 1–4 weeks: hidden until then; when it ends and the rule still fires, the next plan carries it. */
  async function snooze({ projectId, taskId, userId, weeks = 1 }) {
    if (!userId) throw new WeeklyTaskError('UNAUTHENTICATED', 401, 'A signed-in user is required.');
    const w = Number(weeks);
    if (!Number.isInteger(w) || w < 1 || w > 4) throw new WeeklyTaskError('INVALID_WEEKS', 400, 'weeks must be 1-4.');
    const task = await refresh(await loadOwned(projectId, taskId));
    if (!canTransition(task.type, task.status, 'snoozed')) throw new WeeklyTaskError('NOT_SNOOZABLE', 409, `A task that is ${task.status} cannot be snoozed.`);
    await withdrawProposals(task, userId);
    const until = new Date(now().getTime() + w * WEEK);
    const next = await Task.transition({ id: task._id, projectId, type: task.type, from: task.status, to: 'snoozed', now: now(), set: { snoozedUntil: until } });
    if (!next) throw new WeeklyTaskError('CONFLICT', 409, 'This task changed. Reload and try again.');
    await recordEvent({ task: next, type: 'snoozed', actor: { kind: 'user', userId }, data: { weeks: w, until: until.toISOString() } }, { Model: Event });
    emitWeekly('taskUpdated', { projectId, planId: next.planId, taskId: next._id, status: next.status });
    return { task: next };
  }

  // ── AI Agent handoff ────────────────────────────────────────────────────────────────────────────────────────────
  /**
   * Opens (or reuses) an AI Agent conversation pre-loaded with this task. The conversation id is stored on the task;
   * changes the agent proposes there for the task's targets are linked on the next refresh.
   */
  async function handoffToAgent({ projectId, taskId, userId, planId = null }) {
    if (!userId) throw new WeeklyTaskError('UNAUTHENTICATED', 401, 'A signed-in user is required.');
    const task = await refresh(await loadOwned(projectId, taskId));
    if (['skipped', 'done'].includes(task.status)) throw new WeeklyTaskError('TASK_CLOSED', 409, 'This task is closed.');
    if (task.agent?.conversationId) {
      const Run = await runModel();
      const latest = await Run.findOne({ projectId: task.projectId, $or: [{ _id: task.agent.conversationId }, { conversationId: task.agent.conversationId }] }, { _id: 1, status: 1 }).sort({ createdAt: -1 }).lean();
      // A chat whose last run ended without working (failed / interrupted / cancelled) and that never proposed anything for
      // this task is not worth reopening: start a fresh one instead (e.g. after a provider outage).
      const dead = ['failed', 'interrupted', 'cancelled'].includes(latest?.status) && !(task.fix?.changes || []).some((c) => c.source === 'agent');
      if (latest && !dead) return { task, conversationId: String(task.agent.conversationId), runId: String(latest._id), created: false };
    }
    const r = await runner();
    const maxChars = r.customTextMaxChars || 1000;
    const text = buildAgentMessage(task, { maxChars });
    let started;
    try {
      // Step by step (owner decision 2026-12-02): the agent does the FIRST target only, then asks before the next one
      // ("9 more pages left, shall I do the next one?"). Each "yes" in the chat is one more proposal.
      const targetCount = Array.isArray(task.targets) ? task.targets.length : 0;
      const maxProposals = targetCount > 0 ? 1 : undefined;
      started = await r.startRun({ projectId: String(projectId), userId: String(userId), planId, task: { kind: 'custom', text, ...(maxProposals ? { maxProposals } : {}) }, weeklyTaskId: String(task._id) });
    } catch (error) {
      throw new WeeklyTaskError(error?.code || 'AGENT_UNAVAILABLE', error?.statusCode || error?.status || 503, error?.message || 'The AI Agent could not start.');
    }
    const runId = String(started.runId);
    const conversationId = String(started.run?.conversationId ?? runId);
    const next = await Task.findOneAndUpdate(
      { _id: task._id, projectId },
      { $set: { 'agent.conversationId': new mongoose.Types.ObjectId(conversationId), 'agent.startedAt': now() }, $addToSet: { 'agent.runIds': new mongoose.Types.ObjectId(runId) } },
      { returnDocument: 'after' },
    );
    await recordEvent({ task: next, type: 'started', actor: { kind: 'user', userId }, code: 'AGENT_HANDOFF', data: { conversationId, runId } }, { Model: Event });
    return { task: next, conversationId, runId, created: true };
  }

  async function getTask({ projectId, taskId }) {
    const task = await refresh(await loadOwned(projectId, taskId));
    const [events, list] = await Promise.all([
      Event.find({ taskId: task._id, projectId: task.projectId }).sort({ at: 1 }).limit(200).lean(),
      linkedChanges(task),
    ]);
    return { task, events, changes: list };
  }

  return { refresh, preview, approve, apply, undo, markDone, unmark, skip, snooze, handoffToAgent, getTask, loadOwned, linkedChanges };
}

let defaultService = null;
export function getWeeklyTaskService() {
  if (!defaultService) defaultService = createWeeklyTaskService();
  return defaultService;
}

export default { createWeeklyTaskService, getWeeklyTaskService, SKIP_REASONS };
