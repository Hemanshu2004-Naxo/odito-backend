import { schedule } from 'node-cron';
import mongoose from 'mongoose';
import { weeklyConfig } from '../config.js';
import { settingsFor, settingsForMany } from '../model/WeeklyTaskSettings.js';
import { resolveTimezone, weekPeriod, slotFor } from '../service/week.js';
import { getGenerator } from '../service/generator.js';
import { createPreRefresh } from '../service/preRefresh.js';
import { createNotifier } from '../service/notify.js';
import { LoggerUtil } from '../../../utils/LoggerUtil.js';

const SERVICE = 'WeeklyPlanScheduler';
const DAY = 24 * 60 * 60 * 1000;

/**
 * Hourly tick (WEEKLY_TASKS_CRON, default minute 7) — same pattern as weeklyRecheckScheduler / the review snapshot
 * scheduler: a short tick decides per project whether something is due in ITS timezone; the safety comes from the
 * services (the plan's unique (projectId, weekKey) claim, the refresh's weekKey claim, the email's weekKey claim),
 * so a double tick, a restart or a second instance never does anything twice.
 *
 * Which projects (decision 2026-11-30): active, not deleted, Weekly Tasks enabled (settings; default on), owner with an
 * active subscription, and `last_active_at` within the last 30 days.
 *   slot - 3 h <= now < slot   -> pre-plan refresh (own recheck + read-only GBP/SC syncs + Standard rank rescan), once per week
 *   now >= slot                -> generate this week's plan (trigger 'scheduled'), then the email (once per week)
 * A plan is generated even if the refresh did not run or has not finished (the plan then says what was not fresh).
 *
 * OFF unless WEEKLY_TASKS_SCHEDULER_ENABLED=true (it buys rank rescans and starts rechecks for every active project).
 */
export async function runOnce({ now = new Date(), config = weeklyConfig(), db = null, generator = null, preRefresh = null, notifier = null } = {}) {
  const started = Date.now();
  const d = db || mongoose.connection.db;
  const gen = generator || getGenerator();
  const refresher = preRefresh || createPreRefresh({ config });
  const notify = notifier || createNotifier({ config });
  const summary = { projects: 0, refreshed: 0, generated: 0, emailed: 0, skipped: 0, failed: 0 };
  let projects = [];
  try {
    projects = await d.collection('seoprojects').find(
      { status: 'active', is_deleted: { $ne: true }, last_active_at: { $gte: new Date(now.getTime() - config.scheduler.activeWithinDays * DAY) } },
      { projection: { user_id: 1 } },
    ).sort({ _id: 1 }).limit(config.scheduler.maxProjectsPerTick).toArray();
  } catch (error) {
    LoggerUtil.error(`${SERVICE}: failed to load projects`, error);
    return summary;
  }
  const ownerIds = [...new Set(projects.map((p) => p.user_id && String(p.user_id)).filter(Boolean))].map((x) => new mongoose.Types.ObjectId(x));
  const owners = new Map((await d.collection('users').find({ _id: { $in: ownerIds } }, { projection: { timezone: 1, 'subscription.status': 1 } }).toArray()).map((u) => [String(u._id), u]));

  // Batched reads (were one settings + one connections or plan query per project). A failed batch read falls back to
  // the per-project read, so one bad read still fails only its own project, as before.
  const eligible = projects.filter((p) => owners.get(String(p.user_id))?.subscription?.status === 'active');
  let settingsById = null;
  try { settingsById = await settingsForMany(eligible.map((p) => p._id)); } catch (error) { LoggerUtil.warn(`${SERVICE}: batch settings read failed, reading per project`, { error: error.message }); }
  const due = new Map(); // String(projectId) -> { mode, weekKey }
  for (const p of eligible) {
    try { // same decision as the loop below; an error here is left for that loop to report against its project
      const settings = settingsById?.get(String(p._id));
      if (!settings || settings.enabled === false) continue;
      const tz = resolveTimezone({ projectTimezone: settings.timezone, ownerTimezone: owners.get(String(p.user_id)).timezone, envDefault: config.defaultTimezone });
      const period = weekPeriod(now, tz);
      const slot = slotFor(period, tz, settings.dayOfWeek, settings.localTime);
      if (now < new Date(slot.getTime() - config.scheduler.refreshLeadMs)) continue;
      if (now < slot) { if (settings.refresh?.weekKey !== period.weekKey) due.set(String(p._id), { mode: 'refresh', weekKey: period.weekKey }); } else due.set(String(p._id), { mode: 'generate', weekKey: period.weekKey });
    } catch { /* reported by the main loop */ }
  }
  const dueIds = (mode) => projects.filter((p) => due.get(String(p._id))?.mode === mode).map((p) => p._id);
  let connsById = null;
  let planById = null;
  try {
    const ids = dueIds('refresh');
    connsById = new Map(ids.map((id) => [String(id), []]));
    if (ids.length) for (const c of await d.collection('googleconnections').find({ project_id: { $in: ids }, status: 'active' }, { projection: { project_id: 1, purpose: 1, business_location_id: 1 } }).toArray()) connsById.get(String(c.project_id))?.push(c);
  } catch (error) { connsById = null; LoggerUtil.warn(`${SERVICE}: batch connections read failed, reading per project`, { error: error.message }); }
  try {
    const ids = dueIds('generate');
    planById = new Map();
    if (ids.length) {
      const weekKeys = [...new Set(ids.map((id) => due.get(String(id)).weekKey))];
      for (const pl of await d.collection('weekly_plans').find({ projectId: { $in: ids }, weekKey: { $in: weekKeys } }, { projection: { projectId: 1, weekKey: 1, status: 1 } }).toArray()) {
        if (pl.weekKey === due.get(String(pl.projectId))?.weekKey && !planById.has(String(pl.projectId))) planById.set(String(pl.projectId), pl);
      }
    }
  } catch (error) { planById = null; LoggerUtil.warn(`${SERVICE}: batch plan read failed, reading per project`, { error: error.message }); }

  for (const p of projects) {
    summary.projects += 1;
    const projectId = String(p._id);
    try {
      const owner = owners.get(String(p.user_id));
      if (!owner || owner.subscription?.status !== 'active') { summary.skipped += 1; continue; }
      const settings = settingsById?.get(projectId) ?? await settingsFor(p._id);
      if (settings.enabled === false) { summary.skipped += 1; continue; }
      const tz = resolveTimezone({ projectTimezone: settings.timezone, ownerTimezone: owner.timezone, envDefault: config.defaultTimezone });
      const period = weekPeriod(now, tz);
      const slot = slotFor(period, tz, settings.dayOfWeek, settings.localTime);
      if (now < new Date(slot.getTime() - config.scheduler.refreshLeadMs)) continue;

      if (now < slot) {
        if (settings.refresh?.weekKey === period.weekKey) continue;
        const conns = connsById?.get(projectId) ?? await d.collection('googleconnections').find({ project_id: p._id, status: 'active' }, { projection: { purpose: 1, business_location_id: 1 } }).toArray();
        const r = await refresher.refreshProject({
          projectId, userId: String(p.user_id), weekKey: period.weekKey, settings,
          connections: { gbp: conns.some((c) => c.purpose === 'business_profile' && c.business_location_id), searchConsole: conns.some((c) => c.purpose === 'search_console') },
        });
        if (r) summary.refreshed += 1;
        continue;
      }

      // A plan made after the batch read (e.g. by hand mid-tick) is still caught: generatePlan's (projectId, weekKey) claim returns created: false.
      const existing = planById && due.get(projectId)?.weekKey === period.weekKey
        ? (planById.get(projectId) ?? null)
        : await d.collection('weekly_plans').findOne({ projectId: p._id, weekKey: period.weekKey }, { projection: { status: 1 } });
      if (existing && existing.status !== 'failed') continue;
      const out = await gen.generatePlan({ projectId, trigger: 'scheduled', userId: null });
      if (!out.created) continue;
      summary.generated += 1;
      const r = await notify.planReady({ plan: out.plan, tasks: out.tasks || [] });
      if (r === 'sent') summary.emailed += 1;
    } catch (error) {
      summary.failed += 1;
      LoggerUtil.error(`${SERVICE}: project failed`, error, { projectId });
    }
  }
  LoggerUtil.service(SERVICE, 'run', 'completed', { durationMs: Date.now() - started, ...summary });
  return summary;
}

let task = null;

export function startWeeklyPlanScheduler(config = weeklyConfig()) {
  if (!config.scheduler.enabled) {
    LoggerUtil.service(SERVICE, 'init', 'disabled', { reason: 'WEEKLY_TASKS_SCHEDULER_ENABLED is not "true"' });
    return null;
  }
  if (task) return task;
  task = schedule(config.scheduler.cron, () => {
    runOnce({ config }).catch((error) => LoggerUtil.error(`${SERVICE}: run crashed unexpectedly`, error));
  }, { noOverlap: true });
  LoggerUtil.service(SERVICE, 'init', 'scheduled', { cronExpression: config.scheduler.cron });
  return task;
}

export function stopWeeklyPlanScheduler() {
  if (task) { task.stop(); task = null; }
}

export default { runOnce, startWeeklyPlanScheduler, stopWeeklyPlanScheduler };
