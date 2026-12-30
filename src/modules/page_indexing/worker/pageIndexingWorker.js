import os from 'node:os';
import crypto from 'node:crypto';
import { schedule } from 'node-cron';
import { LoggerUtil } from '../../../utils/LoggerUtil.js';
import GoogleConnection from '../../app_user/model/GoogleConnection.js';
import SeoProject from '../../app_user/model/SeoProject.js';
import PageIndexScan, { SCAN_STATUS } from '../model/PageIndexScan.js';
import PageIndexUrl from '../model/PageIndexUrl.js';
import PageIndexDaily from '../model/PageIndexDaily.js';
import PageIndexProperty from '../model/PageIndexProperty.js';
import { getPageIndexingConfig } from '../config.js';
import { classifyIndexStatus } from '../classify.js';
import { createGoogleClient, GoogleFailure } from '../service/googleClient.js';
import { collectUrls } from '../service/urlCollector.js';
import { acquireLease, renewLease, releaseLease, reserveCall, nextQuotaDay } from '../service/propertyStore.js';
import { dueScans, isOpen, nextUrls } from '../service/scanStore.js';
import { saveSnapshot, utcDay } from '../service/snapshot.js';

/**
 * The background job. Everything it needs to continue is in MongoDB, so a restart loses at most the calls in flight:
 *   - a property is worked on by one worker at a time (a lease in page_index_properties that a dead worker loses by itself);
 *   - "what is left" is a query (URLs not tried since the scan started), not a list in memory;
 *   - every call to Google first takes one unit of the property's daily quota, retries included.
 */
const SERVICE = 'PageIndexing';
const HOUR = 60 * 60_000;
const BATCH = 60;
const MAX_FAILURES_IN_A_ROW = 10;
const wait = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

/** Ends a turn: the scan waits, with a reason the owner can read. */
class Pause extends Error {
  constructor(status, resumeAt, message) { super(message); this.name = 'Pause'; this.status = status; this.resumeAt = resumeAt; }
}
const inMs = (ms) => new Date(Date.now() + ms);
const pauseFor = (failure) => (failure.kind === 'auth' ? new Pause(SCAN_STATUS.RECONNECT, inMs(HOUR), failure.message)
  : new Pause(SCAN_STATUS.BLOCKED, inMs(24 * HOUR), `Google refused this property: ${failure.message}`));

const date = (v) => { const d = v ? new Date(v) : null; return d && !Number.isNaN(d.getTime()) ? d : null; };
const list = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string') : []);

export function resultFields(result, now = new Date()) {
  const s = result.indexStatusResult;
  return {
    reason: classifyIndexStatus(s).reason,
    verdict: s.verdict ?? null,
    coverage_state: s.coverageState ?? null,
    robots_txt_state: s.robotsTxtState ?? null,
    indexing_state: s.indexingState ?? null,
    page_fetch_state: s.pageFetchState ?? null,
    google_canonical: s.googleCanonical ?? null,
    user_canonical: s.userCanonical ?? null,
    last_crawl_time: date(s.lastCrawlTime),
    referring_urls: list(s.referringUrls),
    sitemaps: list(s.sitemap),
    raw: result,
    last_inspected_at: now,
    last_attempt_at: now,
    last_error: null,
  };
}

/** One URL: quota, pace, call, and exponential backoff on 429 / 5xx / network. Throws Pause or GoogleFailure. */
async function inspectWithRetry(turn, url) {
  const { config, siteUrl, google } = turn;
  for (let attempt = 1; ; attempt += 1) {
    const at = Math.max(Date.now(), turn.nextCallAt);
    turn.nextCallAt = at + 60_000 / config.perMinute;
    await wait(at - Date.now());
    if (turn.stopped()) return null;
    if (!await reserveCall(siteUrl, config.dailyLimit)) throw new Pause(SCAN_STATUS.WAITING_QUOTA, nextQuotaDay(), `Today's ${config.dailyLimit.toLocaleString('en-US')} checks for this property are used.`);
    try {
      return await google.inspect(url);
    } catch (error) {
      if (!(error instanceof GoogleFailure)) throw error;
      if (error.kind === 'blocked') throw pauseFor(error);
      // The first 401 can be an access token that just ended: the client drops it, so the second try uses a new one.
      if (error.kind === 'auth' && (error.code !== 'HTTP_401' || attempt > 1)) throw pauseFor(error);
      if (error.kind === 'request') throw error;
      if (attempt >= config.maxAttempts) {
        if (error.kind === 'rate') throw new Pause(SCAN_STATUS.WAITING_QUOTA, inMs(HOUR), 'Google says the quota for this property is used up for now.');
        throw error;
      }
      if (error.kind !== 'auth') await wait(config.backoffBaseMs * 2 ** (attempt - 1) * (1 + Math.random() * 0.3));
    }
  }
}

async function inspectAndSave(turn, doc) {
  try {
    const result = await inspectWithRetry(turn, doc.url);
    if (!result) return;
    await PageIndexUrl.updateOne({ _id: doc._id }, { $set: { ...resultFields(result), recheck_requested_at: null } });
    turn.failures = 0;
    turn.inspected += 1;
  } catch (error) {
    if (!(error instanceof GoogleFailure)) throw error;
    // Not a page issue: the last answer from Google stays as it is.
    const now = new Date();
    await PageIndexUrl.updateOne({ _id: doc._id }, { $set: { last_attempt_at: now, recheck_requested_at: null, last_error: { code: error.code, message: error.message, at: now } } });
    turn.failures += 1;
    if (turn.failures >= MAX_FAILURES_IN_A_ROW) throw new Pause(SCAN_STATUS.RETRY_LATER, inMs(15 * 60_000), `Google keeps failing (${error.code}). Trying again in 15 minutes.`);
  }
}

async function inspectBatch(turn, docs) {
  const queue = [...docs];
  let failure = null;
  await Promise.all(Array.from({ length: turn.config.concurrency }, async () => {
    while (queue.length && !failure && !turn.stopped()) {
      try { await inspectAndSave(turn, queue.shift()); } catch (error) { failure ??= error; }
    }
  }));
  if (failure) throw failure;
}

async function work(scan, turn, deps) {
  const project = await SeoProject.findById(scan.project_id).select('main_url is_deleted').lean();
  if (!project || project.is_deleted) throw new Pause(SCAN_STATUS.RETRY_LATER, inMs(24 * HOUR), 'This project is in the trash.');
  const connection = await GoogleConnection.findOne({ user_id: scan.user_id, project_id: scan.project_id, purpose: 'search_console', status: 'active' }).select('search_console_site_url').lean();
  if (!connection) throw pauseFor(new GoogleFailure('auth', 'NOT_CONNECTED', 'Google access has expired or was removed. Reconnect Google to continue.'));
  if (connection.search_console_site_url !== scan.site_url) {
    await PageIndexScan.updateOne({ _id: scan._id, site_url: scan.site_url }, { $set: { status: SCAN_STATUS.IDLE, started_at: null, recheck_pending: false, resume_at: null, pause_message: null } });
    return;
  }

  let current = scan;
  const save = async (set) => { current = await PageIndexScan.findOneAndUpdate({ _id: scan._id, site_url: scan.site_url }, { $set: set }, { returnDocument: 'after' }).lean() ?? { ...current, gone: true }; };
  if (isOpen(current) && !current.collected_at) {
    await save({ status: SCAN_STATUS.COLLECTING, resume_at: null, pause_message: null });
    const sources = await deps.collect({ projectId: scan.project_id, siteUrl: scan.site_url, projectUrl: project.main_url }, { google: turn.google, config: turn.config, shouldStop: turn.lost });
    if (turn.lost()) return;
    await save({ sources, collected_at: new Date(), status: SCAN_STATUS.RUNNING });
  } else {
    await save({ status: isOpen(current) ? SCAN_STATUS.RUNNING : current.finished_at ? SCAN_STATUS.COMPLETED : SCAN_STATUS.IDLE, resume_at: null, pause_message: null });
  }

  while (!turn.stopped()) {
    await save({ recheck_pending: false }); // before reading, so a request made meanwhile sets it again
    if (current.gone) return;
    const docs = await nextUrls(current, BATCH);
    if (!docs.length) {
      if (isOpen(current)) await PageIndexScan.updateOne({ _id: scan._id, started_at: current.started_at }, { $set: { status: SCAN_STATUS.COMPLETED, finished_at: new Date() } });
      return;
    }
    await inspectBatch(turn, docs);
  }
}

/** One turn on one property. @returns {Promise<string>} what happened (for logs and tests) */
export async function runScan(scan, { config = getPageIndexingConfig(), google = null, collect = collectUrls } = {}) {
  const owner = `${os.hostname()}:${process.pid}:${crypto.randomUUID()}`;
  const siteUrl = scan.site_url;
  if (!await acquireLease(siteUrl, owner, config.leaseMs)) return 'busy';
  const endsAt = Date.now() + config.sliceMs;
  let leaseLost = false;
  const heartbeat = setInterval(() => {
    renewLease(siteUrl, owner, config.leaseMs).then((ok) => { if (!ok) leaseLost = true; }, () => { leaseLost = true; });
  }, Math.max(250, config.leaseMs / 3));
  heartbeat.unref?.();
  const turn = {
    config, siteUrl, failures: 0, inspected: 0, nextCallAt: 0,
    google: google ?? createGoogleClient({ userId: scan.user_id, projectId: scan.project_id, siteUrl }),
    lost: () => leaseLost,
    stopped: () => leaseLost || Date.now() >= endsAt,
  };
  let outcome = 'done';
  try {
    // Read again under the lease: the copy from the queue can be older than the last worker's turn.
    const fresh = await PageIndexScan.findById(scan._id).lean();
    if (fresh?.site_url === siteUrl && !(fresh.resume_at > new Date()) && (isOpen(fresh) || fresh.recheck_pending)) await work(fresh, turn, { collect });
  } catch (error) {
    const pause = error instanceof Pause ? error
      : error instanceof GoogleFailure && (error.kind === 'auth' || error.kind === 'blocked') ? pauseFor(error)
        : new Pause(SCAN_STATUS.RETRY_LATER, inMs(15 * 60_000), 'Something went wrong. Trying again in 15 minutes.');
    if (!(error instanceof Pause || error instanceof GoogleFailure)) LoggerUtil.error(`${SERVICE}: scan failed`, error, { projectId: String(scan.project_id) });
    outcome = pause.status;
    if (!leaseLost) await PageIndexScan.updateOne({ _id: scan._id, site_url: siteUrl }, { $set: { status: pause.status, resume_at: pause.resumeAt, pause_message: pause.message } });
  } finally {
    clearInterval(heartbeat);
    try {
      const left = await PageIndexUrl.exists({ project_id: scan.project_id, site_url: siteUrl, recheck_requested_at: { $type: 'date' } });
      await PageIndexScan.updateOne({ _id: scan._id }, { $set: { last_worked_at: new Date(), ...(left ? { recheck_pending: true } : {}) } });
      if (turn.inspected) await saveSnapshot(scan);
    } finally {
      await releaseLease(siteUrl, owner);
    }
  }
  LoggerUtil.info(`${SERVICE}: turn finished`, { projectId: String(scan.project_id), outcome, inspected: turn.inspected });
  return outcome;
}

const active = new Map(); // site -> promise, in this process
let task = null;

/** Starts a turn for every due property there is room for. Never throws. */
export async function sweep({ run = runScan, config = getPageIndexingConfig() } = {}) {
  if (!config.workerEnabled) return;
  try {
    for (const scan of await dueScans()) {
      if (active.size >= config.maxSites) break;
      if (active.has(scan.site_url)) continue;
      active.set(scan.site_url, run(scan, { config })
        .catch((error) => LoggerUtil.error(`${SERVICE}: turn failed`, error, { projectId: String(scan.project_id) }))
        .finally(() => active.delete(scan.site_url)));
    }
    // One point a day for the Trend column, also on days without a scan.
    for (const scan of await PageIndexScan.find({ last_snapshot_day: { $nin: [null, utcDay()] } }).limit(100).lean()) await saveSnapshot(scan);
  } catch (error) {
    LoggerUtil.error(`${SERVICE}: sweep failed`, error);
  }
}

/** Something was just queued: start now instead of at the next minute. Not awaited by the request. */
export function wakePageIndexingWorker() { if (task) setImmediate(() => { void sweep(); }); }

export async function startPageIndexingWorker() {
  const config = getPageIndexingConfig();
  if (!config.workerEnabled || task) return;
  task = schedule(config.sweepCron, () => { void sweep(); });
  // The unique indexes are what keeps URLs and leases single, so they must exist before the first turn.
  await Promise.all([PageIndexScan, PageIndexUrl, PageIndexDaily, PageIndexProperty].map((m) => m.init()));
  LoggerUtil.service(SERVICE, 'init', 'scheduled', { cron: config.sweepCron, dailyLimit: config.dailyLimit });
}
export function stopPageIndexingWorker() { task?.stop(); task = null; }
