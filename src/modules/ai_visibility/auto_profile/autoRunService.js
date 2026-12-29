import os from 'os';
import crypto from 'crypto';
import mongoose from 'mongoose';
import { LoggerUtil } from '../../../utils/LoggerUtil.js';
import SeoProject from '../../app_user/model/SeoProject.js';
import { normalizeHost } from '../shared/services/citationNormalizationService.js';
import GoogleAioRun from '../google_aio_visibility/models/GoogleAioRun.js';
import { startManualRun } from '../google_aio_visibility/services/startRunService.js';
import { reserveSpend, settleSpend } from '../google_aio_visibility/services/spendLimits.js';
import AutoProfile from './models/AiVisibilityAutoProfile.js';
import AutoRun from './models/AiVisibilityAutoRun.js';
import { getAutoConfig, autoOnFor, autoOnAtAll } from './config.js';
import { autoFillProfile, autoFillDto } from './autoProfileService.js';
import { ensureQuestionSet } from './autoQuestions.js';

/**
 * AI Visibility without user input: profile -> questions -> run, for a new project and then once a month. It has its own job collection
 * and scheduler and shares nothing with the site audit, so neither can block or fail the other. Every step can be repeated after a crash:
 * the profile and the questions are read back when they exist, and the run has its id before it starts.
 */
const SERVICE = 'AiVisibilityAuto';
const WORKER = `${os.hostname()}:${process.pid}:${crypto.randomBytes(3).toString('hex')}`;
const round6 = (n) => Math.round(n * 1e6) / 1e6;
const hostOf = (url) => { try { return normalizeHost(new URL(/^https?:/i.test(url) ? url : `https://${url}`).hostname); } catch { return null; } };
const isDuplicateKey = (e) => e?.code === 11000;

const loadUser = (id) => mongoose.connection.collection('users').findOne({ _id: new mongoose.Types.ObjectId(String(id)) }, { projection: { isActive: 1, lastLogin: 1 } });

/** Why this project gets no automatic run, or null. */
async function skipReason(projectId) {
  const project = await SeoProject.findOne({ _id: projectId }).select('user_id main_url is_deleted').lean();
  if (!project || project.is_deleted) return { reason: 'PROJECT_DELETED' };
  const user = await loadUser(project.user_id);
  if (!user || user.isActive === false) return { reason: 'ACCOUNT_INACTIVE' };
  const host = hostOf(project.main_url);
  if (!host) return { reason: 'NO_WEBSITE' };
  const older = await SeoProject.find({ user_id: project.user_id, is_deleted: { $ne: true }, _id: { $lt: project._id } }).select('main_url').lean();
  if (older.some((p) => hostOf(p.main_url) === host)) return { reason: 'DUPLICATE_PROJECT' };
  return { reason: null, project, user };
}

/** Queue the first run of a project, if automatic runs are on for it. Safe to call twice. */
export async function enqueueFirstRun({ projectId, userId }, { config = getAutoConfig(), now = () => new Date() } = {}) {
  if (!autoOnFor(config, projectId)) return null;
  const id = `${projectId}:first`;
  try {
    await AutoRun.create({ _id: id, projectId, userId, kind: 'first', status: 'waiting', step: 'profile', nextAt: now(), runId: new mongoose.Types.ObjectId() });
  } catch (error) {
    if (!isDuplicateKey(error)) throw error;
  }
  return AutoRun.findById(id).lean();
}

/** Called after a project was created. Never throws and never waits: project creation and the audit do not depend on it. */
export function startAutoVisibilityOnCreate(project, userId) {
  if (!autoOnFor(getAutoConfig(), project?._id)) return;
  enqueueFirstRun({ projectId: project._id, userId })
    .then(() => sweep())
    .catch((error) => LoggerUtil.warn(`${SERVICE}: could not queue the first run`, { projectId: String(project?._id), code: error?.code || error?.name }));
}

/** Staged launch: the projects on the list exist already, so nothing "creates" their first run. Each gets exactly one. */
export async function enqueueListed({ config = getAutoConfig(), now = () => new Date() } = {}) {
  if (config.enabled || !config.projects.length) return 0;
  const have = new Set((await AutoRun.find({ _id: { $in: config.projects.map((id) => `${id}:first`) } }).select('_id').lean()).map((j) => j._id));
  const projects = await SeoProject.find({ _id: { $in: config.projects.filter((id) => !have.has(`${id}:first`)) }, is_deleted: { $ne: true } }).select('user_id').lean();
  for (const p of projects) await enqueueFirstRun({ projectId: p._id, userId: p.user_id }, { config, now }); // eslint-disable-line no-await-in-loop
  return projects.length;
}

/** The customer answered the one question (or saved their profile): carry on now. */
export async function resumeAfterInput(projectId, { now = () => new Date(), kick = true, ...deps } = {}) {
  const res = await AutoRun.updateOne({ projectId, status: 'needs_input' }, { $set: { status: 'waiting', nextAt: now(), attempts: 0, reason: null } });
  if (res.modifiedCount && kick) sweep(deps).catch(() => {});
  return res.modifiedCount === 1;
}

async function claim({ now, config, workerId }) {
  const at = now();
  return AutoRun.findOneAndUpdate(
    { ...(config.enabled ? {} : { projectId: { $in: config.projects } }), $or: [{ status: { $in: ['waiting', 'delayed'] }, nextAt: { $lte: at } }, { status: 'working', leaseUntil: { $lt: at } }] },
    { $set: { status: 'working', lockedBy: workerId, leaseUntil: new Date(at.getTime() + config.leaseMs) } },
    { sort: { nextAt: 1 }, returnDocument: 'after' },
  ).lean();
}

/** Runs one claimed job until it is finished or has to wait. Never throws. */
export async function processJob(job, deps = {}) {
  const config = deps.config || getAutoConfig();
  const now = deps.now || (() => new Date());
  const workerId = deps.workerId || WORKER;
  const mine = { _id: job._id, status: 'working', lockedBy: workerId };
  const save = async (patch) => (await AutoRun.updateOne(mine, { $set: patch })).matchedCount === 1;
  const stop = async (status, reason, extra = {}) => { await save({ status, reason, leaseUntil: null, ...extra }); return status; };
  const finished = (status, reason, extra = {}) => stop(status, reason, { finishedAt: now(), nextAt: null, ...extra });
  const later = (reason) => {
    const delay = config.retryDelaysMs[job.attempts];
    return delay == null ? finished('failed', reason) : stop('waiting', reason, { attempts: job.attempts + 1, nextAt: new Date(now().getTime() + delay) });
  };
  const beat = setInterval(() => { save({ leaseUntil: new Date(now().getTime() + config.leaseMs) }).catch(() => {}); }, Math.max(1_000, Math.floor(config.leaseMs / 3)));
  beat.unref?.();
  let setup = null;
  const spend = ({ held = 0, cost = 0 }) => AutoRun.updateOne({ _id: job._id }, { $inc: { costHeld: held, cost } });
  const settleSetup = async (id) => { const d = await AutoRun.findById(job._id).select('cost costHeld').lean(); await settleSpend({ id, total: round6((d?.cost || 0) + (d?.costHeld || 0)) }); };

  try {
    const check = await (deps.skipReason || skipReason)(job.projectId);
    if (check.reason) return await finished('skipped', check.reason);
    const ids = { projectId: job.projectId, userId: job.userId };
    let { step } = job;

    if (step !== 'run') {
      // Money first: the reservation of an earlier try is closed at what that try cost, then this try gets its own.
      if (job.setupRound > 0) await settleSetup(`auto:${job._id}:${job.setupRound}`);
      const before = await AutoRun.findOneAndUpdate(mine, { $inc: { setupRound: 1 } }, { returnDocument: 'after' }).lean();
      if (!before) return 'lease_lost';
      const spent = round6(before.cost + before.costHeld);
      const id = `auto:${job._id}:${before.setupRound}`;
      if (spent < config.setupCap) {
        const r = await (deps.reserve || reserveSpend)({ id, userId: String(job.userId), projectId: job.projectId, amount: round6(config.setupCap - spent), base: spent, kind: 'setup', now: now() });
        if (!r.ok) return await stop('delayed', r.code, { nextAt: r.availableAt });
        setup = id;
      }
      const underCap = async (reserve) => {
        const ok = await AutoRun.updateOne({ _id: job._id, $expr: { $lte: [{ $add: ['$cost', '$costHeld', reserve] }, config.setupCap] } }, { $inc: { costHeld: reserve } });
        if (!ok.modifiedCount) throw Object.assign(new Error('SETUP_COST_LIMIT'), { code: 'SETUP_COST_LIMIT', cost: 0 });
      };

      if (step === 'profile') {
        const profile = await (deps.autoFill || autoFillProfile)(ids, { ...(deps.profileDeps || {}), config, now, onSpend: ({ held, cost }) => (held > 0 ? underCap(held) : spend({ held, cost })) });
        if (profile.status === 'failed' && profile.retryable) return await later(profile.errorCode);
        if (profile.missing.length) return await stop('needs_input', profile.errorCode || 'NOT_ON_SITE');
        step = 'questions';
        if (!(await save({ step, attempts: 0 }))) return 'lease_lost';
        job.attempts = 0; // eslint-disable-line no-param-reassign
      }

      let held = 0;
      const result = await (deps.ensureQuestions || ensureQuestionSet)(ids, {
        ...(deps.questionDeps || {}), config, now,
        beforeSend: async () => { await underCap(config.questions.reserve); held += config.questions.reserve; },
        onCost: async (cost) => { await spend({ held: -held, cost }); held = 0; },
      });
      if (result.status !== 'ready') return await stop('needs_input', result.status === 'needs_country' ? 'NOT_ON_SITE' : 'TOO_FEW_QUESTIONS');
      step = 'run';
      if (!(await save({ step, attempts: 0 }))) return 'lease_lost';
      job.attempts = 0; // eslint-disable-line no-param-reassign
      await settleSetup(setup);
      setup = null;
    }

    const doneWith = (runId) => finished('done', null, { runId, repeatAt: new Date(now().getTime() + config.repeatEveryMs) });
    if (await GoogleAioRun.exists({ _id: job.runId })) return await doneWith(job.runId); // started before the restart
    const money = await AutoRun.findById(job._id).select('cost costHeld').lean();
    const started = await (deps.startRun || startManualRun)({ ...ids, trigger: job.kind === 'first' ? 'automatic' : 'monthly', includeClaude: true, runId: job.runId, alreadySpent: round6(money.cost + money.costHeld) }, deps.runDeps);
    if (started.scheduled) return await doneWith(job.runId);
    if (['ACCOUNT_DAILY_LIMIT', 'SYSTEM_DAILY_LIMIT'].includes(started.reason)) return await stop('delayed', started.reason, { nextAt: started.details.availableAt });
    if (started.reason === 'ACTIVE_RUN_EXISTS') return started.run ? await doneWith(started.run._id) : await later(started.reason); // the customer was faster
    if (['LOCATION_LOOKUP_FAILED', 'DISABLED', 'PROJECT_DAILY_LIMIT'].includes(started.reason)) return await later(started.reason);
    return await finished('failed', started.reason);
  } catch (error) {
    LoggerUtil.warn(`${SERVICE}: step failed`, { projectId: String(job.projectId), step: job.step, code: error?.code || error?.name });
    return later(error?.code || 'UNEXPECTED').catch(() => 'crashed');
  } finally {
    clearInterval(beat);
    if (setup) await settleSetup(setup).catch(() => {});
  }
}

let running = 0;
/** Starts every job that is due, a few at a time. @returns how many were processed */
export async function sweep(deps = {}) {
  const config = deps.config || getAutoConfig();
  const now = deps.now || (() => new Date());
  if (!autoOnAtAll(config)) return 0;
  let done = 0;
  const lane = async () => {
    while (running < config.parallel) {
      running += 1;
      try {
        const job = await claim({ now, config, workerId: deps.workerId || WORKER }); // eslint-disable-line no-await-in-loop
        if (!job) return;
        await processJob(job, { ...deps, config, now }); // eslint-disable-line no-await-in-loop
        done += 1;
      } finally { running -= 1; }
    }
  };
  await Promise.all(Array.from({ length: config.parallel }, lane));
  return done;
}

/** The monthly repeat, only for customers who still use Odito: signed in, or opened this project's AI Visibility page, in the last 30 days. */
export async function enqueueRepeats({ config = getAutoConfig(), now = () => new Date(), limit = 200 } = {}) {
  if (!config.enabled) return 0; // not in the staged launch: one run per project
  const at = now();
  let queued = 0;
  for (const job of await AutoRun.find({ repeatAt: { $lte: at } }).sort({ repeatAt: 1 }).limit(limit).lean()) {
    /* eslint-disable no-await-in-loop */
    const check = await skipReason(job.projectId);
    if (['PROJECT_DELETED', 'DUPLICATE_PROJECT', 'NO_WEBSITE'].includes(check.reason)) { await AutoRun.updateOne({ _id: job._id }, { $set: { repeatAt: null } }); continue; }
    const seen = await AutoProfile.findOne({ projectId: job.projectId }).select('viewedAt').lean();
    const last = Math.max(new Date(check.user?.lastLogin || 0).getTime(), new Date(seen?.viewedAt || 0).getTime());
    // Not used at the moment: look again tomorrow, so the repeats go on when the customer comes back.
    if (check.reason || at.getTime() - last > config.activeWithinMs) { await AutoRun.updateOne({ _id: job._id }, { $set: { repeatAt: new Date(at.getTime() + 86_400_000) } }); continue; }
    try {
      await AutoRun.create({ _id: `${job.projectId}:after:${job.runId}`, projectId: job.projectId, userId: job.userId, kind: 'monthly', status: 'waiting', step: 'questions', nextAt: at, runId: new mongoose.Types.ObjectId() });
      queued += 1;
    } catch (error) {
      if (!isDuplicateKey(error)) throw error;
    }
    await AutoRun.updateOne({ _id: job._id }, { $set: { repeatAt: null } });
    /* eslint-enable no-await-in-loop */
  }
  return queued;
}

/** The customer opened the page (written at most once a day). */
export const markViewed = (projectId, now = new Date()) => AutoProfile.updateOne({ projectId, $or: [{ viewedAt: null }, { viewedAt: { $lt: new Date(now.getTime() - 86_400_000) } }] }, { $set: { viewedAt: now } });

/** What the page shows about the automatic job. null = this project has none. */
export async function autoRunDto(project, social = null) {
  const job = await AutoRun.findOne({ projectId: project._id }).sort({ createdAt: -1 }).lean();
  if (!job) return null;
  const profile = await autoFillDto(project, social).catch(() => null);
  const asks = job.status === 'needs_input';
  return {
    kind: job.kind, status: job.status, step: job.step, reason: job.reason,
    availableAt: ['delayed', 'waiting'].includes(job.status) && job.nextAt > new Date() ? job.nextAt : null,
    question: asks ? (profile?.question || { fields: ['services'], reason: job.reason === 'TOO_FEW_QUESTIONS' ? 'too_few_questions' : 'not_on_site' }) : null,
    suspiciousPages: profile?.site?.suspiciousPages || [],
    nextRepeatAt: job.repeatAt,
  };
}

export default { enqueueFirstRun, enqueueListed, startAutoVisibilityOnCreate, resumeAfterInput, processJob, sweep, enqueueRepeats, markViewed, autoRunDto };
