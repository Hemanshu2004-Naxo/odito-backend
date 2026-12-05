import { PAGE_DATASETS, MANUAL_REFRESH_COOLDOWN_MS, COLLECT_ON_CREATE } from '../config.js';
import { mongoRunStore } from './scanRunStore.js';
import { getDatasetFreshness } from './freshnessService.js';
import { freshMsOf } from './freshnessPolicy.js';
import { startScan, ScanConflict, toPublicRun } from './seoScanService.js';
import { hasCredentials } from '../../shared/providerErrors.js';
import { ValidationFailure } from '../../shared/targetDomain.js';

/**
 * Where one report page's saved data stands, and the one action that collects it again.
 *
 *   describePage  what viewing a report asks (GET): reads MongoDB only. It never queues a scan, never writes and never reaches the provider -
 *                 not even when everything is missing or out of date. Saved results of any age are simply described with their date.
 *   refreshPage   the user's explicit "Refresh data": the only thing on a report page that queues work. One scan per project (the queue's lock);
 *                 a running scan that already collects this page is joined instead of starting another. The previous data is never touched
 *                 (a scan only adds newer data when it succeeds).
 */

const FINISHED_RUN = new Set(['completed', 'partially_completed', 'failed', 'cancelled']);
const ts = (d) => (d ? new Date(d).getTime() : 0);

/**
 * What happened to ONE dataset in the recent scans, newest first: [{ at, status: 'completed'|'failed'|'skipped', errorCode, scanId }].
 * A dataset still pending / running is not an attempt. In a scan that already ENDED, a dataset that never ran counts as a failed attempt.
 */
export function attemptsOf(datasetId, runs) {
  const out = [];
  for (const run of runs) {
    const d = run.datasets?.find((x) => x.id === datasetId);
    if (!d) continue;
    const ended = FINISHED_RUN.has(run.status);
    if (d.status === 'completed' || d.status === 'skipped') out.push({ at: d.finishedAt ?? run.finishedAt ?? run.createdAt, status: d.status, errorCode: null, scanId: String(run._id) });
    else if (d.status === 'failed') out.push({ at: d.finishedAt ?? run.finishedAt ?? run.createdAt, status: 'failed', errorCode: d.errorCode ?? 'UNKNOWN', scanId: String(run._id) });
    else if (ended) out.push({ at: run.finishedAt ?? run.createdAt, status: 'failed', errorCode: run.error?.code ?? 'SCAN_ABORTED', scanId: String(run._id) });
  }
  return out.sort((a, b) => ts(b.at) - ts(a.at));
}

/** Datasets an ACTIVE scan will still collect (or is collecting right now). */
const pendingIn = (active) => new Set((active?.datasets ?? []).filter((d) => d.status === 'pending' || d.status === 'running').map((d) => d.id));

export function assertPage(page) {
  if (typeof page !== 'string' || !Object.hasOwn(PAGE_DATASETS, page)) {
    throw new ValidationFailure('page', `page must be one of ${Object.keys(PAGE_DATASETS).join(', ')}`);
  }
  return page;
}

/** Each dataset of the page: its stored state and whether a running scan is about to replace it. Reads MongoDB only. */
async function readRows({ project, userId, page, now }, { store, describe }) {
  const runs = await store.list(project._id, 20);
  const [{ datasets }, active] = await Promise.all([
    describe({ project, userId, ids: [...PAGE_DATASETS[page]], runs, now }),
    store.findActive(project._id),
  ]);
  const pending = pendingIn(active);
  const rows = datasets.map((d) => {
    const base = { id: d.id, state: d.state, lastSuccessfulAt: d.lastSuccessfulAt, lastError: d.lastError, truncated: d.truncated, rows: d.rows };
    if (pending.has(d.id)) return { ...base, action: 'collecting' };
    if (d.state === 'fresh') return { ...base, action: 'none' };
    // A dependent dataset the last scan skipped on purpose (no error pages: nothing to fix first) is not missing.
    const last = attemptsOf(d.id, runs)[0];
    if (last?.status === 'skipped' && ts(last.at) + freshMsOf(d.id) > now.getTime()) return { ...base, state: 'fresh', action: 'not_needed' };
    return { ...base, action: 'none' };
  });
  return { rows, runs, active };
}

/**
 * @param {{ project: object, userId?: string|null, page: string, now?: Date }} input
 * @returns {Promise<object>} see `summarise`
 */
export async function describePage({ project, userId = null, page, now = new Date() }, deps = {}) {
  const { store = mongoRunStore, describe = getDatasetFreshness } = deps;
  assertPage(page);
  const { rows, active } = await readRows({ project, userId, page, now }, { store, describe });
  return summarise({ page, rows, active, now });
}

/** The page-level answer. `state` is what is stored; `activity` is whether a scan is collecting it right now. */
export function summarise({ page, rows, active, now = new Date() }) {
  const needed = rows.filter((r) => r.action !== 'not_needed');
  const have = needed.filter((r) => r.state !== 'missing');
  const state = needed.some((r) => r.state === 'missing') ? 'missing' : needed.some((r) => r.state === 'stale') ? 'stale' : 'fresh';
  const collecting = rows.some((r) => r.action === 'collecting');
  const times = have.map((r) => r.lastSuccessfulAt).filter(Boolean).sort((a, b) => ts(a) - ts(b));
  // A failure newer than the last success: the page keeps showing what it has and says so next to the refresh action.
  const failed = needed.find((r) => r.lastError && !collecting);
  return {
    page,
    state,
    activity: collecting ? (active?.status === 'queued' ? 'queued' : 'collecting') : 'idle',
    // The oldest successful collection among the datasets the page shows (the honest "last updated" time); null = nothing yet.
    lastUpdatedAt: times[0] ?? null,
    newestAt: times.at(-1) ?? null,
    hasData: have.length > 0,
    lastError: failed ? { code: failed.lastError.code, at: failed.lastError.at, datasetId: failed.id } : null,
    scan: active ? toPublicRun(active, { now }) : null,
    datasets: rows.map((r) => ({ id: r.id, state: r.state, action: r.action, lastSuccessfulAt: r.lastSuccessfulAt ?? null, rows: r.rows ?? null, truncated: r.truncated ?? null })),
  };
}

/**
 * The user's explicit refresh of ONE page. Missing and out-of-date datasets are collected; when everything is still fresh the page is collected
 * again in full, which is limited to one per project per window (it buys data that is already current).
 * Returns { accepted, joined?, scan? } or { accepted: false, reason, retryAt?, scan? }.
 */
export async function refreshPage({ project, userId, page, now = new Date() }, deps = {}) {
  const { store = mongoRunStore, describe = getDatasetFreshness, start = startScan, canBuy = hasCredentials, cooldownMs = MANUAL_REFRESH_COOLDOWN_MS } = deps;
  assertPage(page);
  const onActive = (active) => {
    const covers = (active?.datasets ?? []).some((d) => PAGE_DATASETS[page].includes(d.id));
    const scan = active ? toPublicRun(active, { now }) : null;
    return covers ? { accepted: true, joined: true, scan } : { accepted: false, reason: 'SCAN_IN_PROGRESS', scan };
  };
  if (!canBuy()) return { accepted: false, reason: 'UNAVAILABLE' };
  const { rows, runs, active } = await readRows({ project, userId, page, now }, { store, describe });
  if (active) return onActive(active);

  const due = rows.filter((r) => r.action !== 'not_needed' && r.state !== 'fresh').map((r) => r.id);
  if (due.length === 0) {
    const lastForced = runs.find((r) => r.force === true && r.triggerType === 'manual' && r.status !== 'cancelled');
    const retryAt = lastForced ? new Date(ts(lastForced.createdAt) + cooldownMs) : null;
    if (retryAt && retryAt > now) return { accepted: false, reason: 'COOLDOWN', retryAt };
  }
  try {
    const { run, deduped } = await start({
      project, userId: String(userId || ''), scope: 'dataset', datasets: due.length ? due : [...PAGE_DATASETS[page]], force: due.length === 0, triggerType: 'manual',
    });
    return { accepted: true, joined: Boolean(deduped), scan: toPublicRun(run, { now }) };
  } catch (err) {
    if (err instanceof ScanConflict) return onActive(err.active);
    throw err;
  }
}

/**
 * The one collection a NEW project gets without anyone asking: its Domain Overview datasets, queued on the same scan queue (and the same
 * per-project lock) as the user's refresh, so the first visit finds saved data. Only what is missing or out of date is queued (a domain another
 * project already collected costs nothing), never `force`, and a running scan is left alone. Clicking "Collect data" while it is queued or running
 * joins it (refreshPage sees a scan that covers the page), so the data is bought once. Never throws for an expected refusal.
 * Returns { accepted, reason?, scan? }.
 */
export async function collectOnCreate({ project, userId = null, now = new Date() }, deps = {}) {
  const { store = mongoRunStore, describe = getDatasetFreshness, start = startScan, canBuy = hasCredentials, config = COLLECT_ON_CREATE } = deps;
  if (!config.enabled) return { accepted: false, reason: 'DISABLED' };
  if (!canBuy()) return { accepted: false, reason: 'UNAVAILABLE' };
  const page = assertPage(config.page);
  const { rows, active } = await readRows({ project, userId, page, now }, { store, describe });
  if (active) return { accepted: false, reason: 'SCAN_IN_PROGRESS', scan: toPublicRun(active, { now }) };
  const due = rows.filter((r) => r.action !== 'not_needed' && r.state !== 'fresh').map((r) => r.id);
  if (due.length === 0) return { accepted: false, reason: 'UP_TO_DATE' };
  try {
    const { run, deduped } = await start({ project, userId: String(userId || ''), scope: 'dataset', datasets: due, force: false, triggerType: 'auto' });
    return { accepted: true, joined: Boolean(deduped), scan: toPublicRun(run, { now }) };
  } catch (err) {
    if (err instanceof ScanConflict) return { accepted: false, reason: 'SCAN_IN_PROGRESS' };
    throw err;
  }
}
