/**
 * Weekly plan generation (design §2.2 + §9). Manual "Generate now" (the scheduler is Step 2B).
 *
 *   1. settings + timezone (project override -> owner User.timezone -> env -> UTC) and the local ISO week
 *   2. claim the week: insert weekly_plans {status: generating} — the unique (projectId, weekKey) index is the lock.
 *      A ready plan is returned as is (created: false); a failed one, or one whose lease ran out, is retried.
 *   3. refresh/verify the previous plan's tasks
 *   4. load the read-only context and run the rules
 *   5. targets of tasks skipped (cooldown) or snoozed (not yet due) are removed from the candidates
 *   6. CARRY-OVER: open tasks of the previous plan (and snoozed tasks now due) whose rule still fires for at least one
 *      of their targets are carried into this plan (new row, carriedFrom, carryCount+1, linked changes kept) — max 3,
 *      they take slots first. A task carried 3 times is closed as skipped ('stale_carry', with cooldown), unless Odito
 *      already wrote to the site for it (applied tasks are always carried until verified).
 *   7. score, select with the type mix, label split types "(1 of 2)", attach template explanations, store
 *
 * `dryRun: true` does 1 and 4–7 in memory and writes nothing (dev check script).
 */
import os from 'os';
import mongoose from 'mongoose';
import WeeklyPlan from '../model/WeeklyPlan.js';
import WeeklyTask from '../model/WeeklyTask.js';
import WeeklyTaskEvent from '../model/WeeklyTaskEvent.js';
import { settingsFor } from '../model/WeeklyTaskSettings.js';
import { WeeklyTaskError, canTransition } from '../model/weeklyTaskStatus.js';
import { weeklyConfig, planLimitsFor, RULES_VERSION, GENERATOR_VERSION } from '../config.js';
import { runRules } from '../rules/index.js';
import { loadContext } from './contextLoader.js';
import { resolveTimezone, weekPeriod } from './week.js';
import { scoreCandidate, selectCandidates, pagesOf } from './selector.js';
import { templateExplanation } from './explanations.js';
import { applyPlatform, sitePlatformOf } from './sitePlatform.js';
import { recordEvent, emitWeekly } from './taskEvents.js';
import { getWeeklyTaskService } from './taskService.js';
import { explainTasks, rankBorderline } from '../llm/weeklyLlmService.js';
import { createWeeklyLlm } from '../llm/weeklyLlm.js';
import { LoggerUtil } from '../../../utils/LoggerUtil.js';

const WEEK = 7 * 24 * 60 * 60 * 1000;
export const MAX_CARRIED = 3;
export const MAX_CARRY_COUNT = 3;
const CARRYABLE = ['suggested', 'approved', 'applied', 'in_progress', 'failed'];

/** Identity of one target, the same for a rule's candidate and a stored task. */
export function targetKey(t) {
  return [t.kind, t.url || '', t.refId || '', (t.keyword || '').toLowerCase()].join('|');
}

/** Removes the given target keys (per catalogId) from candidates; drops candidates left with no target. */
export function withoutTargets(candidates, blockedByCatalog) {
  const out = [];
  for (const c of candidates) {
    const blocked = blockedByCatalog.get(c.catalogId);
    if (!blocked?.size) { out.push(c); continue; }
    const targets = c.targets.filter((t) => !blocked.has(targetKey(t)));
    if (!targets.length) continue;
    if (targets.length === c.targets.length) { out.push(c); continue; }
    const keep = new Set(targets.map(targetKey));
    const suggestions = c.suggestions ? Object.fromEntries(Object.entries(c.suggestions).filter(([k]) => c.targets.some((t) => keep.has(targetKey(t)) && (k === t.url || k.endsWith(`:${t.url}`))))) : null;
    out.push({ ...c, targets, suggestions, dedupeKey: `${c.catalogId}:${targets.map(targetKey).sort().join(',')}` });
  }
  return out;
}

const addBlocked = (map, catalogId, targets) => {
  if (!map.has(catalogId)) map.set(catalogId, new Set());
  for (const t of targets || []) map.get(catalogId).add(targetKey(t));
};

export function createGenerator({
  Plan = WeeklyPlan,
  Task = WeeklyTask,
  Event = WeeklyTaskEvent,
  db = null,
  config = weeklyConfig(),
  now = () => new Date(),
  taskService = null,
  llm = null,
  holder = `${os.hostname()}:${process.pid}`,
} = {}) {
  const getDb = () => db || mongoose.connection.db;
  const tasks = () => taskService || getWeeklyTaskService();
  const model = () => llm || (llm = createWeeklyLlm());

  /** Notes and cost from this week's pre-plan refresh (settings.refresh), if it ran for this week. */
  async function refreshFacts(settings, weekKey, ctx) {
    const r = settings.refresh;
    const out = { notes: [], costUsd: 0, rescan: null };
    if (!r || r.weekKey !== weekKey) return out;
    if (r.recheck?.code === 'STARTED' && r.recheck.at && (!ctx.crawl.at || new Date(ctx.crawl.at) < new Date(r.recheck.at))) {
      out.notes.push({ code: 'RECHECK_RUNNING', text: `Today's site check was still running; page tasks use the crawl from ${ctx.crawl.at ? new Date(ctx.crawl.at).toISOString().slice(0, 10) : 'an earlier date'}.` });
    }
    const ids = r.rescan?.taskIds || [];
    if (ids.length) {
      const rows = await getDb().collection('serp_standard_tasks').find({ _id: { $in: ids } }, { projection: { status: 1, cost: 1 } }).toArray();
      out.costUsd = Math.round(rows.reduce((n, x) => n + (Number(x.cost) || 0), 0) * 10000) / 10000;
      const done = rows.filter((x) => x.status === 'completed').length;
      out.rescan = { submitted: ids.length, completed: done, keywords: r.rescan.keywords || 0 };
      if (done < ids.length) out.notes.push({ code: 'RESCAN_RUNNING', text: `${ids.length - done} of ${ids.length} keyword checks were still running; ranking tasks use the last finished check.` });
    }
    return out;
  }

  async function claim({ projectId, period, timezone, trigger, userId }) {
    const t = now();
    const lease = { holder, until: new Date(t.getTime() + config.generationLeaseMs) };
    try {
      const plan = await Plan.create({ projectId, weekKey: period.weekKey, timezone, periodStart: period.periodStart, periodEnd: period.periodEnd, status: 'generating', trigger, triggeredBy: userId || null, lease, generatorVersion: GENERATOR_VERSION, rulesVersion: RULES_VERSION });
      return { plan, created: true };
    } catch (error) {
      if (error?.code !== 11000) throw error;
    }
    const existing = await Plan.findOne({ projectId, weekKey: period.weekKey });
    if (!existing) throw new WeeklyTaskError('CLAIM_FAILED', 409, 'This week\'s plan is being created. Try again in a moment.');
    // A ready plan WITH tasks is final for the week. A ready plan with NO tasks may be built again (a new audit, new
    // task types, or "Check again"): there is nothing in it to lose, and the unique (projectId, weekKey) row is reused.
    const emptyReady = existing.status === 'ready' && !(existing.taskIds?.length) && !(existing.counts?.total);
    if (existing.status === 'ready' && !emptyReady) return { plan: existing, created: false };
    const retryable = emptyReady || existing.status === 'failed' || (existing.status === 'generating' && existing.lease?.until && existing.lease.until <= t);
    if (!retryable) throw new WeeklyTaskError('GENERATION_IN_PROGRESS', 409, 'This week\'s plan is being created. Try again in a moment.');
    const reclaimed = await Plan.findOneAndUpdate(
      { _id: existing._id, status: existing.status, ...(existing.status === 'generating' ? { 'lease.until': { $lte: t } } : {}), ...(emptyReady ? { 'counts.total': { $in: [0, null] }, $or: [{ taskIds: { $size: 0 } }, { taskIds: { $exists: false } }] } : {}) },
      { $set: { status: 'generating', lease, trigger, triggeredBy: userId || null, failure: { code: null, message: null } }, $inc: { attempts: 1 } },
      { returnDocument: 'after' },
    );
    if (!reclaimed) throw new WeeklyTaskError('GENERATION_IN_PROGRESS', 409, 'This week\'s plan is being created. Try again in a moment.');
    return { plan: reclaimed, created: true };
  }

  /** Skipped (cooldown) and snoozed (not yet due) targets per catalog; carry-over candidates. */
  async function history(projectId, { planId = null, previousPlanId = null } = {}) {
    const t = now();
    const blocked = new Map();
    const cooled = await Task.find({ projectId, status: 'skipped', cooldownUntil: { $gt: t } }, { catalogId: 1, targets: 1 }).lean();
    for (const x of cooled) addBlocked(blocked, x.catalogId, x.targets);
    const snoozedLater = await Task.find({ projectId, status: 'snoozed', snoozedUntil: { $gt: t } }, { catalogId: 1, targets: 1 }).lean();
    for (const x of snoozedLater) addBlocked(blocked, x.catalogId, x.targets);
    const carry = [];
    if (previousPlanId) carry.push(...await Task.find({ projectId, planId: previousPlanId, status: { $in: CARRYABLE }, carriedTo: null }));
    carry.push(...await Task.find({ projectId, status: 'snoozed', snoozedUntil: { $lte: t }, carriedTo: null, ...(planId ? { planId: { $ne: planId } } : {}) }));
    return { blocked, carry };
  }

  /** Splits carry candidates into: carried (with their still-firing targets), closed (stale), dropped (rule no longer fires). */
  function planCarry(carry, candidates) {
    const firing = new Map();
    for (const c of candidates) { if (!firing.has(c.catalogId)) firing.set(c.catalogId, new Set()); for (const t of c.targets) firing.get(c.catalogId).add(targetKey(t)); }
    const carried = [];
    const stale = [];
    for (const task of carry) {
      const fire = firing.get(task.catalogId) || new Set();
      const remaining = (task.targets || []).filter((t) => fire.has(targetKey(t)));
      if (!remaining.length) continue; // rule no longer fires: verification decides what happened
      const written = task.status === 'applied';
      if (!written && (task.carryCount || 0) + 1 > MAX_CARRY_COUNT) { stale.push(task); continue; }
      carried.push({ task, remaining });
    }
    carried.sort((a, b) => ((b.task.status === 'applied') - (a.task.status === 'applied')) || ((b.task.score?.total || 0) - (a.task.score?.total || 0)));
    return { carried: carried.slice(0, MAX_CARRIED), stale };
  }

  function score(candidates, ctx) {
    const freshness = { crawl: ctx.crawl, gbpPosts: ctx.gbpPostsFresh, reviews: ctx.reviewsFresh, searchConsole: ctx.scFresh, ranks: ctx.ranksFresh };
    const limits = { crawl: config.freshness.crawlDays, gbpPosts: config.freshness.gbpDays, reviews: config.freshness.gbpDays, searchConsole: config.freshness.scDays, ranks: config.freshness.ranksDays };
    for (const c of candidates) c.score = scoreCandidate(c, freshness, limits);
    return freshness;
  }

  function finishNotes(notes, { ctx, selected, candidates, available = candidates, carriedCount = 0 }) {
    if (config.devFreshness) notes.unshift({ code: 'DEV_FRESHNESS', text: `Development mode: relaxed data-age limits (crawl ${config.freshness.crawlDays} days) are on.` });
    if (sitePlatformOf(ctx) === 'wix') {
      // Wix applies titles and meta descriptions only; alt text on Wix is always DIY, so it never asks to connect.
      if (!ctx.wix?.connected && selected.some((c) => c.manualFallback && c.catalogId !== 'AUTO-ALT')) notes.push({ code: 'CONNECT_WIX', text: 'Connect Wix to let Odito apply title and meta description fixes for you with one click.' });
    } else if (ctx.wordpress && !ctx.wordpress.connected && selected.some((c) => c.manualFallback)) notes.push({ code: 'CONNECT_WORDPRESS', text: 'Connect WordPress to let Odito apply page fixes for you with one click.' });
    // Only when the DATA ran out (not when the per-type caps limited the pick).
    if (selected.length && candidates.length < config.minTasks) notes.push({ code: 'FEW_TASKS', text: `Only ${selected.length} task${selected.length > 1 ? 's' : ''} could be found from the data Odito has this week.` });
    if (!selected.length && !carriedCount) notes.push(...emptyPlanNotes(ctx, { candidates, available, notes }));
  }

  /**
   * Why a plan has no tasks, from the same facts the rules read (never a guess): the audit is too old or found nothing
   * a weekly task covers, everything found is skipped / snoozed, and which data sources are not connected yet.
   */
  function emptyPlanNotes(ctx, { candidates, available, notes = [] }) {
    const out = [];
    const has = (code) => notes.some((n) => n.code === code);
    const day = (d) => (d ? new Date(d).toISOString().slice(0, 10) : null);
    let why = null;
    if (candidates.length && !available.length) why = 'Odito found tasks for your site, but you skipped or snoozed all of them, so none are due this week.';
    else if (available.length) why = 'Odito only found developer tasks for your site, and developer tasks are switched off. Turn them on in Weekly settings to see them.';
    else if (has('CRAWL_STALE')) why = null; // the rules' own note already says the audit is missing or too old
    else if (!ctx.crawl?.at) why = 'Your site has no finished audit yet, so Odito had no page problems to pick from.';
    else if (!ctx.crawl.used) why = `Your last site audit (${day(ctx.crawl.at)}) is older than ${config.freshness.crawlDays} days, so Odito did not use it. Run a recheck to get page tasks.`;
    else why = `Your last site audit (${day(ctx.crawl.at)}) found nothing a weekly task can work on. Odito looks for title, meta description, alt text, heading, structured data, author and broken link problems.`;
    if (why) out.push({ code: 'NO_TASKS', text: why });
    const missing = [];
    if (!ctx.searchConsole?.connected) missing.push('Search Console (pages that get seen but not clicked)');
    if (!ctx.gbp?.connected) missing.push('Google Business Profile (posts and review replies)');
    if (!ctx.ranksFresh?.used && !has('RANKS_STALE')) missing.push('keyword ranking checks (pages that dropped)');
    if (missing.length) out.push({ code: 'NO_TASKS_SOURCES', text: `More task types become possible with: ${missing.join('; ')}.` });
    return out;
  }

  /** Numbers split types "(1 of 2)" in display order. */
  function labelBatches(list) {
    const byCat = new Map();
    for (const c of list) { if (!byCat.has(c.catalogId)) byCat.set(c.catalogId, []); byCat.get(c.catalogId).push(c); }
    for (const group of byCat.values()) group.forEach((c, i) => { c.batch = group.length > 1 ? { index: i + 1, of: group.length } : { index: null, of: null }; });
  }

  async function generatePlan({ projectId, trigger = 'manual', userId = null, dryRun = false }) {
    if (!config.enabled) throw new WeeklyTaskError('WEEKLY_TASKS_DISABLED', 503, 'Weekly tasks are switched off.');
    if (!mongoose.isValidObjectId(projectId)) throw new WeeklyTaskError('INVALID_PROJECT', 400, 'A valid project is required.');
    const t = now();
    const settings = await settingsFor(projectId);
    const ctx = await loadContext(projectId, { db: getDb(), now: t, config });
    if (!ctx) throw new WeeklyTaskError('NOT_FOUND', 404, 'Project not found.');
    const timezone = resolveTimezone({ projectTimezone: settings.timezone, ownerTimezone: ctx.owner.timezone, envDefault: config.defaultTimezone });
    const period = weekPeriod(t, timezone);
    const maxTasks = Math.min(8, Math.max(5, settings.maxTasks || config.maxTasks));

    if (dryRun) {
      const previous = await Plan.findOne({ projectId, status: 'ready', periodStart: { $lt: period.periodStart } }).sort({ periodStart: -1 }).lean();
      const { blocked, carry } = await history(projectId, { previousPlanId: previous?._id ?? null });
      const { candidates: raw, notes } = runRules(ctx);
      const freshness = score(raw, ctx);
      const { carried } = planCarry(carry, raw);
      for (const { task, remaining } of carried) addBlocked(blocked, task.catalogId, remaining);
      const candidates = withoutTargets(raw, blocked);
      const selected = selectCandidates(candidates, { maxTasks: maxTasks - carried.length, includeDev: settings.includeDev, usedPages: carried.flatMap((c) => pagesOf({ catalogId: c.task.catalogId, targets: c.remaining })) });
      labelBatches(selected);
      finishNotes(notes, { ctx, selected, candidates: raw, available: candidates, carriedCount: carried.length });
      return { dryRun: true, weekKey: period.weekKey, timezone, settings, candidates: raw, selected, carried: carried.map((c) => ({ id: String(c.task._id), catalogId: c.task.catalogId, targets: c.remaining.length })), notes, freshness };
    }

    const { plan, created } = await claim({ projectId, period, timezone, trigger, userId });
    if (!created) return { plan, created: false };
    try {
      // 3. previous plan first, so its tasks show their real state before carry-over is decided.
      const previous = await Plan.findOne({ projectId, periodStart: { $lt: plan.periodStart }, status: 'ready' }).sort({ periodStart: -1 }).lean();
      let checked = 0;
      if (previous) {
        for (const task of await Task.find({ planId: previous._id, projectId })) { try { await tasks().refresh(task, { plan: previous }); checked += 1; } catch { /* never stops the plan */ } }
      }
      // 4–6.
      const { blocked, carry } = await history(plan.projectId, { planId: plan._id, previousPlanId: previous?._id ?? null });
      const { candidates: raw, notes } = runRules(ctx);
      const freshness = score(raw, ctx);
      const { carried, stale } = planCarry(carry, raw);
      for (const { task, remaining } of carried) addBlocked(blocked, task.catalogId, remaining);
      for (const task of stale) addBlocked(blocked, task.catalogId, task.targets);
      const candidates = withoutTargets(raw, blocked);
      const selectOpts = { maxTasks: maxTasks - carried.length, includeDev: settings.includeDev, usedPages: carried.flatMap((c) => pagesOf({ catalogId: c.task.catalogId, targets: c.remaining })) };
      let selected = selectCandidates(candidates, selectOpts);
      // 8. Claude orders ONLY the candidates tied at the cut-off; the selection constraints are applied again after.
      const llmUsage = { calls: 0, inputTokens: 0, outputTokens: 0, fallbacks: 0 };
      const llmErrors = new Set();
      const budget = planLimitsFor(ctx.owner.plan).llmTokensPerPlan;
      const business = { name: ctx.project.name, city: ctx.project.city, industry: ctx.project.industry };
      const border = candidates.filter((c) => c.score.borderline);
      if (border.length >= 2 && border.some((c) => selected.includes(c)) && border.some((c) => !selected.includes(c))) {
        border.forEach((c, i) => { c.id = `c${i}`; });
        const r = await rankBorderline(border, { llm: model(), business, config, budgetTokens: Math.min(4000, budget) });
        for (const k of Object.keys(r.usage)) llmUsage[k] += r.usage[k];
        if (r.error) llmErrors.add(r.error);
        if (r.order) {
          r.order.forEach((id, i) => { const c = border.find((x) => x.id === id); if (c) c.score.llmRank = i; });
          for (const c of candidates) if (!border.includes(c)) c.score.borderline = false;
          selected = selectCandidates(candidates, selectOpts);
        }
      }
      finishNotes(notes, { ctx, selected, candidates: raw, available: candidates, carriedCount: carried.length });
      const refresh = await refreshFacts(settings, plan.weekKey, ctx);
      notes.push(...refresh.notes);

      // Stale carries are closed as skipped with a cooldown.
      for (const task of stale) {
        if (!canTransition(task.type, task.status, 'skipped')) continue;
        const closed = await Task.transition({ id: task._id, projectId: task.projectId, type: task.type, from: task.status, to: 'skipped', now: t, set: { skip: { at: t, by: null, reason: 'stale_carry' }, cooldownUntil: new Date(t.getTime() + settings.skipCooldownWeeks * WEEK) } });
        if (closed) await recordEvent({ task: closed, type: 'skipped', actor: { kind: 'system' }, code: 'STALE_CARRY' }, { Model: Event });
      }

      // 7. store: carried first (they keep their status, links and frozen evidence), then the new picks.
      const carriedDocs = carried.map(({ task: doc, remaining }) => {
        const task = doc.toObject ? doc.toObject() : doc;
        const keep = new Set(remaining.map(targetKey));
        const urls = new Set(remaining.map((x) => x.url).filter(Boolean));
        return {
          planId: plan._id, projectId: plan.projectId, weekKey: plan.weekKey, catalogId: task.catalogId, type: task.type,
          dedupeKey: `${task.catalogId}:${remaining.map(targetKey).sort().join(',')}`,
          status: task.status === 'snoozed' ? 'suggested' : task.status, statusChangedAt: t,
          targets: task.targets.filter((x) => keep.has(targetKey(x))), evidence: task.evidence, suggestions: task.suggestions, score: task.score,
          manualFallback: task.manualFallback, userMarkedDoneAt: task.userMarkedDoneAt ?? null,
          fix: { channel: task.fix?.channel || 'none', connectionId: task.fix?.connectionId ?? null, changes: (task.fix?.changes || []).filter((c) => !c.targetUrl || urls.has(c.targetUrl)) },
          ...(task.agent?.conversationId ? { agent: task.agent } : {}),
          carriedFrom: task._id, carryCount: (task.carryCount || 0) + 1,
        };
      });
      const newDocs = selected.map((c) => ({
        planId: plan._id, projectId: plan.projectId, weekKey: plan.weekKey, catalogId: c.catalogId, type: c.type, dedupeKey: c.dedupeKey,
        status: 'suggested', statusChangedAt: t, targets: c.targets, evidence: c.evidence, suggestions: c.suggestions ?? null, score: c.score,
        manualFallback: !!c.manualFallback,
        fix: { channel: c.type === 'auto' && !c.manualFallback ? 'agent_change' : 'none', changes: [], connectionId: (applyPlatform(ctx) === 'wix' ? ctx.wix?.connectionId : ctx.wordpress?.connectionId) || null, platform: sitePlatformOf(ctx) },
      }));
      const all = [...carriedDocs, ...newDocs];
      labelBatches(all);
      for (const d of all) { d._id = new mongoose.Types.ObjectId(); d.explanation = templateExplanation(d); }
      // 9. Claude rewrites the text of NEW tasks for their own pages/keywords; the guard checks it against the facts.
      const fresh2 = all.filter((d) => !d.carriedFrom);
      const ex = await explainTasks(fresh2, { llm: model(), business, config, budgetTokens: Math.max(0, budget - llmUsage.inputTokens - llmUsage.outputTokens) });
      for (const k of Object.keys(ex.usage)) llmUsage[k] += ex.usage[k];
      if (ex.error) llmErrors.add(ex.error);
      if (llmErrors.has('LLM_NO_CREDIT')) {
        notes.push({ code: 'LLM_NO_CREDIT', text: 'Task texts are the standard wording this week: the AI account behind Odito is out of credit. The tasks themselves are not affected.' });
      }
      for (const d of fresh2) { const e = ex.explanations.get(String(d._id)); if (e) d.explanation = e; }
      const inserted = all.length ? await Task.insertMany(all) : [];
      for (const task of inserted) {
        if (task.carriedFrom) {
          await Task.updateOne({ _id: task.carriedFrom, projectId: task.projectId }, { $set: { carriedTo: task._id } });
          await recordEvent({ task, type: 'carried_over', actor: { kind: trigger === 'manual' ? 'user' : 'scheduler', userId }, data: { from: String(task.carriedFrom), carryCount: task.carryCount } }, { Model: Event });
        } else {
          await recordEvent({ task, type: 'created', actor: { kind: trigger === 'manual' ? 'user' : 'scheduler', userId }, data: { catalogId: task.catalogId, score: task.score?.total ?? null } }, { Model: Event });
        }
      }
      // Open tasks beyond the carry cap whose targets were picked again as NEW tasks: link them, so the old one does not
      // show twice and its carry count continues (the stale_carry rule then still applies).
      const carriedIds = new Set(carried.map((c) => String(c.task._id)));
      const staleIds = new Set(stale.map((x) => String(x._id)));
      const fresh = inserted.filter((x) => !x.carriedFrom);
      let relinked = 0;
      for (const old of carry) {
        if (carriedIds.has(String(old._id)) || staleIds.has(String(old._id))) continue;
        const keys = new Set((old.targets || []).map(targetKey));
        const next = fresh.find((x) => x.catalogId === old.catalogId && !x.carriedFrom && x.targets.some((tt) => keys.has(targetKey(tt))));
        if (!next) continue;
        const count = (old.carryCount || 0) + 1;
        if (old.status !== 'applied' && count > MAX_CARRY_COUNT) continue; // treated like a stale carry next time round
        next.carriedFrom = old._id;
        next.carryCount = count;
        await Task.updateOne({ _id: next._id }, { $set: { carriedFrom: old._id, carryCount: count } });
        await Task.updateOne({ _id: old._id, projectId: old.projectId }, { $set: { carriedTo: next._id } });
        await recordEvent({ task: next, type: 'carried_over', actor: { kind: 'system' }, code: 'RESELECTED', data: { from: String(old._id), carryCount: count } }, { Model: Event });
        relinked += 1;
      }
      const counts = { total: inserted.length, auto: 0, diy: 0, dev: 0, carried: carriedDocs.length + relinked, candidates: raw.length };
      for (const task of inserted) counts[task.type] += 1;
      const ready = await Plan.findOneAndUpdate(
        { _id: plan._id, status: 'generating' },
        { $set: {
          status: 'ready', generatedAt: now(), taskIds: inserted.map((x) => x._id), counts, notes,
          freshness: { crawl: freshness.crawl, gbpPosts: freshness.gbpPosts, ranks: freshness.ranks },
          verifiedPrevious: { planId: previous?._id ?? null, checked }, 'lease.holder': null, 'lease.until': null, 'notification.socketAt': now(),
          llm: llmUsage, 'cost.dataforseoUsd': refresh.costUsd,
        } },
        { returnDocument: 'after' },
      );
      emitWeekly('planReady', { projectId: plan.projectId, planId: plan._id, weekKey: plan.weekKey, tasks: inserted.length });
      // Make the week's video straight away, in the background, so it is ready before anyone opens the Video tab.
      if (inserted.length) {
        import('../controller/weeklyTaskController.js')
          .then((m) => m.prepareWeeklyVideo(plan.projectId, { userId: userId ?? null }))
          .catch((e) => LoggerUtil.warn('weekly video auto-start failed to load', { message: e?.message }));
      }
      return { plan: ready, tasks: inserted, created: true };
    } catch (error) {
      LoggerUtil.error('weekly_plan_generation_failed', { projectId: String(projectId), name: error?.name, code: error?.code });
      await Plan.updateOne({ _id: plan._id, status: 'generating' }, { $set: { status: 'failed', failure: { code: error?.code || 'GENERATION_FAILED', message: 'The plan could not be created. Try again.' }, 'lease.holder': null, 'lease.until': null } });
      throw error instanceof WeeklyTaskError ? error : new WeeklyTaskError('GENERATION_FAILED', 500, 'The plan could not be created. Try again.');
    }
  }

  return { generatePlan };
}

let defaultGenerator = null;
export function getGenerator() {
  if (!defaultGenerator) defaultGenerator = createGenerator();
  return defaultGenerator;
}

export default { createGenerator, getGenerator, targetKey, withoutTargets };
