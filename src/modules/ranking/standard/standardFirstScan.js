import { getStandardService } from './serpStandardService.js';
import { DataForSeoService } from '../services/DataForSeoService.js';
import { resolveSerpDepth } from '../services/serpDevices.js';
import { resolveKeywordDepth } from '../services/serpStepDown.js';
import { registerStandardDelivery, deviceScanFromTask } from './serpStandardDelivery.js';

/**
 * Standard-first organic scan of ONE device for a saved keyword (Rescan, Add keyword, background).
 *
 * DataForSEO support (2026-11-30): 40101 is often Google anti-scraping; the Standard method (task_post + task_get) gets more retries on
 * their side, failed tasks are not charged, and a retry should wait ~60 s. So:
 *   1. a Standard task is ALWAYS recorded and submitted at once (priority 2 = high for a user's scan, 1 = normal for background), with this
 *      keyword row as a subscriber, so the worker delivers its answer to the row when it ends, even after a restart;
 *   2. a user's scan ALSO sends ONE Live request at the configured depth, at the same time (fast path). If it answers, that answer is used
 *      and the row unsubscribes (the Standard task still runs - it was already bought - but no longer writes to the row). If it fails
 *      (40101 or anything else) nothing is stepped down here: the device is reported as PENDING and the Standard task answers later;
 *   3. background scans do not use Live at all.
 * Never throws for a provider failure: returns the same scan shape as scanDeviceSerp, plus `pending: { taskId, since }` when waiting.
 */

registerStandardDelivery();

const MANUAL_TRIGGERS = new Set(['manual_rescan', 'manual_add']);

export async function scanDeviceStandardFirst({
  keyword, locationCode, languageCode, device, trigger = 'background', subscriber, brandName = null,
  service = getStandardService(),
  liveFetch = (ctx) => DataForSeoService.getSerpOrganic(keyword, locationCode, languageCode, { device, context: ctx }),
}) {
  const manual = MANUAL_TRIGGERS.has(trigger);
  const depth = resolveKeywordDepth(keyword, resolveSerpDepth(), process.env, { brandName });
  const startedAt = Date.now();
  let task;
  try {
    ({ task } = await service.requestTask({
      keyword, locationCode, languageCode, device, depth, projectId: subscriber?.projectId ?? null,
      priority: manual ? 2 : 1, subscriber, reuse: !manual,
    }));
  } catch (err) {
    // The task store is unavailable: a user's scan can still try Live once; a background scan reports the failure.
    console.error(`[SERP_STANDARD_FIRST] device=${device} | keyword="${keyword}" | could not record the Standard task: ${err.message}`);
    if (!manual) return { device, serpData: null, serpError: err.message, attempts: 0, serpMeta: null, scanParams: null, scanned_at: new Date() };
  }
  if (task?.status === 'completed') {
    // A background request reused a recently completed identical task (no second purchase): answer from it now.
    if (subscriber) await service.unsubscribe(task._id, subscriber).catch(() => {});
    return deviceScanFromTask(task);
  }
  // Submit now instead of waiting for the next worker tick, so the Standard task and the Live request really start together.
  // Awaited before returning (it runs alongside the Live request, which takes longer than a task_post, so it adds no latency).
  const kick = task && task.status === 'pending_submission'
    ? service.submitDue().catch((err) => console.warn(`[SERP_STANDARD_FIRST] submit kick failed (the worker submits it): ${err.message}`))
    : Promise.resolve();

  if (manual) {
    try {
      // ONE Live request at the configured depth (maxSteps 1: no step-down, no Standard step - the task above is the fallback).
      const data = await liveFetch({ trigger: 'manual_rescan', maxSteps: 1, ...(brandName ? { brandName } : {}) });
      await kick;
      if (task && subscriber) await service.unsubscribe(task._id, subscriber).catch(() => {});
      console.log(`[SERP_STANDARD_FIRST] device=${device} | keyword="${keyword}" | live fast path answered in ${Date.now() - startedAt}ms | standardTask=${task?._id ?? 'none'} keeps running, not delivered to this row`);
      return {
        device, serpData: data, serpError: null, attempts: data?.dfsAttempts ?? 1, serpMeta: data?.dfsSerpMeta ?? null,
        scanParams: data?.dfsScanParams ?? null, scanned_at: new Date(), via: 'live',
      };
    } catch (err) {
      if (!task) return { device, serpData: null, serpError: err.message, attempts: err.attempts ?? 1, serpMeta: err.serpMeta ?? null, scanParams: err.scanParams ?? null, scanned_at: new Date() };
      console.warn(`[SERP_STANDARD_FIRST] device=${device} | keyword="${keyword}" | live fast path failed (${err.taskStatusCode ?? err.code ?? 'error'}: ${String(err.message).slice(0, 120)}) | status=pending | waiting for standardTask=${task._id}`);
    }
  }
  await kick;
  return { device, serpData: null, serpError: null, attempts: 0, serpMeta: null, scanParams: null, scanned_at: new Date(), pending: { taskId: String(task._id), since: new Date() } };
}
