/**
 * Weekly Tasks video: a narrated Remotion video of one week's plan, rendered by the shared video worker
 * (videoType WEEKLY_TASKS). State lives on WeeklyPlan.video; the job is a normal Job (WEEKLY_VIDEO_GENERATION) so the
 * worker's /api/jobs/update-status callbacks and the frontend's /jobs/:id/status polling work unchanged.
 *
 *   initiate()  snapshot the board -> claim plan.video (compare-and-set on jobId) -> create Job -> push to worker
 *   status()    plan.video + live job progress + "stale" when the tasks changed since the video was made
 *   onJobUpdate() called from jobRoutes for processing/completed/failed callbacks
 *
 * The snapshot is built from the same task payload the board renders, grouped and labelled with the same rules as
 * frontend lib/weekly/weeklyView.js, so the video says what the page shows: every task on the board, open ones first,
 * then done, then skipped and snoozed.
 */
import crypto from 'node:crypto';
import axios from 'axios';
import mongoose from 'mongoose';
import WeeklyPlan from '../model/WeeklyPlan.js';
import WeeklyTask from '../model/WeeklyTask.js';
import Job from '../../jobs/model/Job.js';
import { JOB_TYPES, JOB_TYPE_CONFIG } from '../../jobs/constants/jobTypes.js';
import { WeeklyTaskError } from '../model/weeklyTaskStatus.js';
import { LoggerUtil } from '../../../utils/LoggerUtil.js';
import { videoLinks } from '../../../utils/signedAccess.js';
import { workerAuthHeaders } from '../../../middleware/workerAuth.js';

const OPEN = new Set(['suggested', 'approved', 'applied', 'in_progress', 'failed', 'rolled_back']);
const DONE = new Set(['verified', 'done']);
const HIDDEN = new Set(['skipped', 'snoozed']);
const IN_FLIGHT = ['PENDING', 'PROCESSING'];
const LIVE_JOB = ['pending', 'processing', 'retrying'];
// A render that has not reported for this long is treated as dead (worker restarted mid-job), so a new one may start.
const STALE_AFTER_MS = 20 * 60 * 1000;

const TYPE_LABEL = { auto: 'Auto', diy: 'Do it yourself', dev: 'Developer' };
const STATUS_LABEL = {
  suggested: 'To do', approved: 'Approved', applied: 'Applied', in_progress: 'Marked done', verified: 'Verified',
  done: 'Done', skipped: 'Skipped', snoozed: 'Snoozed', failed: 'Failed', rolled_back: 'Undone',
};

function err(statusCode, code, message) {
  return new WeeklyTaskError(code, statusCode, message);
}

function pagePath(url) {
  try { return decodeURIComponent(new URL(url).pathname) || '/'; } catch { return url || ''; }
}

/** Same wording as weeklyView.targetLabel. */
function targetLabel(task) {
  const t = task?.targets || [];
  const pages = t.filter((x) => x.kind === 'page');
  const images = t.filter((x) => x.kind === 'image');
  if (images.length) return `${images.length} image${images.length > 1 ? 's' : ''}`;
  if (t.some((x) => x.kind === 'keyword')) return `“${t.find((x) => x.keyword)?.keyword || ''}”`;
  if (t.some((x) => x.kind === 'review')) return `${t.length} review${t.length > 1 ? 's' : ''}`;
  if (pages.length === 1) return pagePath(pages[0].url);
  if (pages.length > 1) return `${pages.length} pages`;
  if (t.some((x) => x.kind === 'gbp_location')) return 'Google Business Profile';
  return '';
}

const level = (n) => (typeof n !== 'number' ? null : n >= 4 ? 'High' : n >= 3 ? 'Medium' : 'Low');

function weekLabel(periodStart, periodEnd, timezone) {
  if (!periodStart || !periodEnd) return '';
  try {
    const fmt = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', timeZone: timezone || 'UTC' });
    return `${fmt.format(new Date(periodStart))} – ${fmt.format(new Date(new Date(periodEnd).getTime() - 1))}`;
  } catch { return ''; }
}

function hostOf(url) {
  try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return url || ''; }
}

const uniq = (xs) => [...new Set(xs.filter(Boolean))];
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/**
 * The real numbers behind a task, for the video script (no review text, names or other personal data): page paths,
 * lengths, counts, ranks. Read from the task's evidence, which the rules wrote from the audit / Search Console / GBP data.
 */
export function videoFacts(t) {
  const v = t.evidence?.values || {};
  const sources = uniq((t.evidence?.sources || []).map((x) => x.source));
  const pageRows = Array.isArray(v.pages) ? v.pages : [];
  const pages = pageRows.slice(0, 8).map((p) => ({
    path: pagePath(p.url),
    ...(num(p.currentLength) !== null ? { length: p.currentLength } : {}),
    ...(Array.isArray(p.issueCodes) ? { codes: p.issueCodes.slice(0, 4) } : p.issueCode ? { codes: [p.issueCode] } : {}),
    ...(p.details?.multiple_h1_tags?.h1Count ? { h1Count: p.details.multiple_h1_tags.h1Count } : {}),
    ...(Array.isArray(p.brokenLinks) ? { broken: p.brokenLinks.length, serverErrors: p.brokenLinks.filter((l) => Number(l.statusCode) >= 500).length } : {}),
  }));
  const images = Array.isArray(v.images) ? v.images : [];
  const facts = {
    rule: t.catalogId || null,
    sources,
    pages,
    pageCount: num(v.pageCount) ?? (pageRows.length || (images.length ? uniq(images.map((i) => pagePath(i.pageUrl))).length : 0)),
  };
  if (images.length) Object.assign(facts, { imageCount: num(v.imageCount) ?? images.length, imagePages: uniq(images.map((i) => pagePath(i.pageUrl))).slice(0, 6) });
  if (t.catalogId === 'AUTO-CTR') Object.assign(facts, { path: pagePath(v.pageUrl), impressions: num(v.impressions), clicks: num(v.clicks), ctrPct: num(v.ctr) !== null ? Math.round(v.ctr * 1000) / 10 : null, position: num(v.position), expectedCtrPct: num(v.expectedCtr) !== null ? Math.round(v.expectedCtr * 1000) / 10 : null });
  if (t.catalogId === 'DIY-RANK-DROP') Object.assign(facts, { keyword: typeof v.keyword === 'string' ? v.keyword.slice(0, 80) : null, currentRank: num(v.currentRank), weekAgoRank: num(v.weekAgoRank), path: v.rankingUrl ? pagePath(v.rankingUrl) : null });
  if (t.catalogId === 'DIY-GBP-POST') Object.assign(facts, { daysSinceLastPost: num(v.daysSinceLastPost), livePosts: num(v.livePostsStored) });
  if (t.catalogId === 'DIY-REVIEW-REPLY') Object.assign(facts, { reviewCount: num(v.count), totalUnreplied: num(v.totalUnreplied), lowRated: num(v.lowRated), windowDays: num(v.windowDays) });
  return facts;
}

function toVideoTask(t, group) {
  const typeLabel = t.type === 'auto' && t.manualFallback ? TYPE_LABEL.diy : (TYPE_LABEL[t.type] || TYPE_LABEL.diy);
  return {
    id: t.id,
    group,
    title: t.explanation?.title || t.catalogId || 'Task',
    type: t.type === 'auto' && t.manualFallback ? 'diy' : t.type,
    typeLabel,
    statusLabel: STATUS_LABEL[t.status] || 'To do',
    target: targetLabel(t),
    impact: level(t.score?.impact),
    effort: level(t.score?.effort),
    why: t.explanation?.why || '',
    steps: (t.explanation?.steps || []).slice(0, 4),
    catalogId: t.catalogId || null,
    batch: t.batch?.of ? { index: t.batch.index, of: t.batch.of } : null,
    facts: videoFacts(t),
  };
}

/**
 * Board payload -> the worker's weeklySnapshot.
 * @param {{ plan: object, tasks: object[], previousOpen: object[], project: { project_name?, main_url? }, timezone?: string }} p
 *   plan/tasks are the public shapes (toPublicPlan / toPublicTask).
 */
export function buildSnapshot({ plan, tasks = [], previousOpen = [], project = {}, timezone }) {
  const thisWeek = tasks.filter((t) => OPEN.has(t.status) && !t.carriedFrom).map((t) => toVideoTask(t, 'thisWeek'));
  const carried = [
    ...tasks.filter((t) => OPEN.has(t.status) && t.carriedFrom),
    ...previousOpen,
  ].map((t) => toVideoTask(t, 'carried'));
  const done = tasks.filter((t) => DONE.has(t.status)).map((t) => toVideoTask(t, 'done'));
  const skipped = tasks.filter((t) => HIDDEN.has(t.status)).map((t) => toVideoTask(t, 'skipped'));

  const visible = tasks.filter((t) => !HIDDEN.has(t.status));
  const doneCount = tasks.filter((t) => DONE.has(t.status)).length;

  return {
    projectName: project.project_name || hostOf(project.main_url) || '',
    business: { type: project.business_type || null, industry: project.industry || null, location: project.location || null },
    domain: hostOf(project.main_url),
    weekKey: plan.weekKey,
    weekLabel: weekLabel(plan.periodStart, plan.periodEnd, timezone || plan.timezone),
    counts: { thisWeek: thisWeek.length, carried: carried.length, done: done.length, skipped: skipped.length },
    progress: { total: visible.length, done: doneCount, percent: visible.length ? Math.round((doneCount / visible.length) * 100) : 0 },
    tasks: [...thisWeek, ...carried, ...done, ...skipped],
  };
}

/** What the video depends on: this plan's tasks (id, status, title). Cheap enough to compute on every status read. */
export function fingerprintOf(tasks) {
  const rows = (tasks || [])
    .map((t) => `${String(t.id || t._id)}:${t.status}:${t.explanation?.title || ''}`)
    .sort();
  return crypto.createHash('sha1').update(rows.join('|')).digest('hex').slice(0, 16);
}

async function currentFingerprint(planId, projectId) {
  const rows = await WeeklyTask.find({ planId, projectId }).select('status explanation.title').lean();
  return fingerprintOf(rows);
}

function workerUrl() {
  return process.env.VIDEO_WORKER_INTERNAL_URL || process.env.VIDEO_WORKER_URL || null;
}

function isDead(video, job) {
  if (!job || !LIVE_JOB.includes(job.status)) return true;
  const last = job.updated_at || video?.requestedAt;
  return last ? Date.now() - new Date(last).getTime() > STALE_AFTER_MS : false;
}

// When the video worker is down or still starting, keep the video waiting and keep trying, instead of failing at once.
const DISPATCH_RETRY_MS = 10 * 1000;
const DISPATCH_WAIT_MS = 10 * 60 * 1000;
const WORKER_DOWN = ['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EHOSTUNREACH', 'ENOTFOUND'];

async function sendOnce(base, body) {
  await axios.post(`${base}/jobs/video-generation`, body, { timeout: 15000, headers: { 'Content-Type': 'application/json', ...workerAuthHeaders() } });
}

async function failVideo(jobId, planId, message) {
  await Job.updateOne({ _id: jobId }, { $set: { status: 'failed', failed_at: new Date(), error: { message, timestamp: new Date() } } });
  await WeeklyPlan.updateOne({ _id: planId, 'video.jobId': jobId }, { $set: { 'video.status': 'FAILED', 'video.error': message } });
}

/** Still the video the plan is waiting for (not replaced or cancelled meanwhile). */
async function stillWanted(jobId, planId) {
  const p = await WeeklyPlan.findOne({ _id: planId, 'video.jobId': jobId, 'video.status': 'PENDING' }).select('_id').lean();
  return !!p;
}

async function dispatchToWorker({ base, body, jobId, planId }) {
  const since = Date.now();
  const attempt = async (first) => {
    try {
      await Job.updateOne({ _id: jobId }, { $set: { status: 'processing', started_at: new Date(), last_attempted_at: new Date(), progress: 5, currentStep: 'Sent to the video service' } });
      await sendOnce(base, body);
    } catch (dispatchError) {
      const down = WORKER_DOWN.includes(dispatchError.code);
      if (down && Date.now() - since < DISPATCH_WAIT_MS) {
        if (first) LoggerUtil.warn('weekly video worker not reachable, will keep trying', { planId: String(planId), code: dispatchError.code });
        // 'pending' + a fresh updated_at keeps the stale-job checks from calling it dead while it waits.
        await Job.updateOne({ _id: jobId }, { $set: { status: 'pending', progress: 0, currentStep: 'Waiting for the video service to start' } });
        setTimeout(async () => {
          try { if (await stillWanted(jobId, planId)) await attempt(false); } catch (e) { LoggerUtil.error('weekly video retry failed', { planId: String(planId), message: e.message }); }
        }, DISPATCH_RETRY_MS).unref?.();
        return;
      }
      const message = down
        ? 'The video service is not running. Start it and try again.'
        : 'The video service could not take this video. Try again in a moment.';
      LoggerUtil.error('weekly video dispatch failed', { planId: String(planId), code: dispatchError.code, message: dispatchError.message });
      await failVideo(jobId, planId, message);
    }
  };
  await attempt(true);
}

/** Public view of plan.video for the board. */
async function present(plan, { withJob = true } = {}) {
  const v = plan.video || {};
  let status = v.status || null;
  let progress = status === 'RENDERED' ? 100 : 0;
  let step = null;
  let error = v.error || null;

  if (withJob && IN_FLIGHT.includes(status) && v.jobId) {
    const job = await Job.findById(v.jobId).select('status progress currentStep updated_at error').lean();
    if (isDead(v, job)) {
      status = 'FAILED';
      error = job?.error?.message || 'The video stopped before it finished. Try again.';
    } else {
      progress = job.progress || 0;
      step = job.currentStep || null;
    }
  }

  const fingerprint = await currentFingerprint(plan._id, plan.projectId);
  return {
    status,
    jobId: v.jobId ? String(v.jobId) : null,
    // Stored URLs do not open by themselves: the owner gets a signed play link and a longer one for "Copy link".
    ...(status === 'RENDERED' && v.videoUrl ? videoLinks(v.videoUrl) : { videoUrl: null, shareUrl: null }),
    durationSeconds: v.durationSeconds ?? null,
    generatedAt: v.generatedAt || null,
    progress,
    step,
    error: status === 'FAILED' ? error : null,
    stale: status === 'RENDERED' && !!v.fingerprint && v.fingerprint !== fingerprint,
  };
}

export async function videoStatus(plan) {
  if (!plan) return { status: null, stale: false };
  return present(plan);
}

/**
 * Start (or return) the video for this week's plan.
 * @param {{ plan: object (lean), payload: { plan, tasks }, previousOpen: object[], userId, force?: boolean }} p
 */
export async function initiateVideo({ plan, payload, previousOpen = [], userId = null, force = false }) {
  if (!plan) throw err(404, 'NO_PLAN', 'Create this week\'s plan first.');
  if (plan.status !== 'ready') throw err(409, 'GENERATION_IN_PROGRESS', 'This week\'s plan is still being created. Try again in a moment.');

  if (!(payload.tasks || []).length && !previousOpen.length) throw err(400, 'NO_TASKS', 'There are no tasks this week to put in a video.');

  const fingerprint = fingerprintOf(payload.tasks);
  const v = plan.video || {};

  if (IN_FLIGHT.includes(v.status) && v.jobId) {
    const job = await Job.findById(v.jobId).select('status updated_at').lean();
    if (!isDead(v, job)) return { started: false, video: await present(plan) };
  }
  if (!force && v.status === 'RENDERED' && v.videoUrl && v.fingerprint === fingerprint) {
    return { started: false, video: await present(plan) };
  }

  const base = workerUrl();
  if (!base) throw err(503, 'VIDEO_WORKER_NOT_CONFIGURED', 'Video generation is not set up on this server.');

  const project = await mongoose.connection.db.collection('seoprojects').findOne(
    { _id: new mongoose.Types.ObjectId(String(plan.projectId)) }, { projection: { project_name: 1, main_url: 1, business_type: 1, industry: 1, location: 1 } },
  );
  const weeklySnapshot = buildSnapshot({ plan: payload.plan, tasks: payload.tasks, previousOpen, project: project || {}, timezone: plan.timezone });

  // Claim: only one request may move plan.video off the jobId it read.
  const jobId = new mongoose.Types.ObjectId();
  const claimed = await WeeklyPlan.findOneAndUpdate(
    { _id: plan._id, 'video.jobId': v.jobId ?? null },
    { $set: { video: { status: 'PENDING', jobId, videoUrl: null, fingerprint, durationSeconds: null, requestedAt: new Date(), generatedAt: null, error: null } } },
    { returnDocument: 'after' },
  ).lean();
  if (!claimed) {
    const fresh = await WeeklyPlan.findById(plan._id).lean();
    return { started: false, video: await present(fresh) };
  }

  const config = JOB_TYPE_CONFIG[JOB_TYPES.WEEKLY_VIDEO_GENERATION];
  try {
  await Job.create({
    _id: jobId,
    jobType: JOB_TYPES.WEEKLY_VIDEO_GENERATION,
    entityType: 'project',
    project_id: plan.projectId,
    entityId: plan._id,
    ...(userId ? { user_id: userId } : {}),
    input_data: { planId: String(plan._id), weekKey: plan.weekKey, fingerprint, taskCount: weeklySnapshot.tasks.length },
    status: 'pending',
    priority: config?.priority || 6,
    attempts: 0,
    max_attempts: config?.maxAttempts || 2,
  });
  } catch (createError) {
    // Never leave plan.video PENDING on a job that does not exist: the page would show a video that never finishes.
    LoggerUtil.error('weekly video job create failed', { planId: String(plan._id), name: createError.name, message: createError.message });
    await WeeklyPlan.updateOne({ _id: plan._id, 'video.jobId': jobId }, { $set: { 'video.status': 'FAILED', 'video.error': 'The video could not be started. Try again.' } });
    throw createError;
  }

  const body = { jobId: String(jobId), videoType: 'WEEKLY_TASKS', planId: String(plan._id), projectId: String(plan.projectId), weeklySnapshot };
  await dispatchToWorker({ base, body, jobId, planId: plan._id });

  const latest = await WeeklyPlan.findById(plan._id).lean();
  return { started: true, video: await present(latest) };
}

/**
 * Worker callback hook (jobRoutes /update-status). Only the job the plan is waiting for may change it, so a late
 * callback from an older render never overwrites a newer one.
 */
export async function onWeeklyVideoJobUpdate(job, status, data = {}) {
  const planId = job?.input_data?.planId || job?.entityId;
  if (!planId || !mongoose.isValidObjectId(String(planId))) return;
  const filter = { _id: planId, 'video.jobId': job._id };

  if (status === 'processing') {
    await WeeklyPlan.updateOne({ ...filter, 'video.status': 'PENDING' }, { $set: { 'video.status': 'PROCESSING' } });
  } else if (status === 'completed') {
    const r = data.result_data || {};
    if (r.videoUrl) {
      await WeeklyPlan.updateOne(filter, { $set: {
        'video.status': 'RENDERED', 'video.videoUrl': r.videoUrl, 'video.durationSeconds': r.durationSeconds ?? null,
        'video.generatedAt': new Date(), 'video.error': null,
      } });
    } else {
      await WeeklyPlan.updateOne(filter, { $set: { 'video.status': 'FAILED', 'video.error': 'The video finished without a file. Try again.' } });
    }
  } else if (status === 'failed') {
    const message = typeof data.error === 'string' ? data.error : data.error?.message;
    await WeeklyPlan.updateOne(filter, { $set: { 'video.status': 'FAILED', 'video.error': message ? String(message).slice(0, 300) : 'The video could not be made. Try again.' } });
  }
}
