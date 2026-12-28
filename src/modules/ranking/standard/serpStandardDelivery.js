import mongoose from 'mongoose';
import { setStandardDeliveryHandler } from './serpStandardService.js';
import { envelopeFromTask } from './serpStandardCore.js';
import { summarizeOrganicResponse, assessOrganicOutcome, toSerpMeta } from '../services/serpResponseOutcome.js';
import { buildDeviceResult } from '../services/deviceSerpScan.js';
import { mergeSingleKeywordRescan } from '../../../services/ranking/rankingHistoryService.js';
import SeoRankingCurrent from '../../app_user/model/SeoRankingCurrent.js';

/**
 * Delivery of a Standard task's final answer to the keyword rows that subscribed to it (serpStandardService.deliverDue calls this from
 * the worker, so it survives restarts). Each subscriber gets:
 *   completed -> the device result parsed exactly like a Live answer (buildDeviceResult), merged into THAT device only;
 *   failed / expired -> a scan_error for that device (rank kept and marked stale, as for any failed check).
 * Then `keyword:rank_updated` is emitted to the project's socket room so the open page refreshes that row without a reload.
 */

const deliveryDepth = (task) => (Number.isInteger(task.stepDepth) ? task.stepDepth : task.depth);

export function standardScanParams(task) {
  return {
    method: 'standard', depth: deliveryDepth(task), configured_depth: task.depth, location_mode: 'code',
    step: Math.max(1, task.attempts ?? 1), attempts: Math.max(1, task.attempts ?? 1), cost: Number.isFinite(task.cost) ? task.cost : 0,
  };
}

/** A stored task as the scan object buildDeviceResult reads (the same shape scanDeviceSerp returns). */
export function deviceScanFromTask(task) {
  const scanParams = standardScanParams(task);
  const at = task.completedAt ? new Date(task.completedAt) : new Date();
  if (task.status !== 'completed' || !task.result) {
    const msg = task.status === 'expired'
      ? 'The ranking check did not finish at the data provider in time; the previous ranking is kept.'
      : `DataForSEO task error: ${task.lastError?.message || 'the ranking check failed'} (code ${task.lastError?.code ?? task.providerStatusCode ?? 'unknown'})`;
    return { device: task.device, serpData: null, serpError: msg, attempts: scanParams.attempts, serpMeta: null, scanParams, scanned_at: at, via: 'standard' };
  }
  const data = envelopeFromTask(task.result, { attempts: scanParams.attempts });
  const summary = summarizeOrganicResponse(data, { requestedDepth: deliveryDepth(task) });
  const meta = toSerpMeta(summary, assessOrganicOutcome(summary));
  Object.defineProperty(data, 'dfsSerpMeta', { value: meta, enumerable: false });
  Object.defineProperty(data, 'dfsScanParams', { value: scanParams, enumerable: false });
  Object.defineProperty(data, 'dfsProvider', { value: 'standard', enumerable: false });
  return { device: task.device, serpData: data, serpError: null, attempts: scanParams.attempts, serpMeta: meta, scanParams, scanned_at: at, via: 'standard' };
}

/** How long a just-added keyword's row may take to appear before a delivery for it is dropped (Add keyword saves after the scan). */
const ROW_WAIT_MS = 5 * 60_000;

export async function deliverStandardTask(task, { emit = emitRankUpdate, now = () => Date.now() } = {}) {
  const scan = deviceScanFromTask(task);
  const subscribers = task.subscribers ?? [];
  // One read for every subscriber's ranking row (was one findOne per subscriber). Only `domain` and the keyword
  // names are read; a merge below never changes either, so reading them up front gives the same answers.
  const projectIds = [...new Set(subscribers.map((s) => String(s.projectId)))].map((id) => new mongoose.Types.ObjectId(id));
  const rowDocs = projectIds.length
    ? await SeoRankingCurrent.find({ project_id: { $in: projectIds } }).select('project_id domain keywords.keyword').lean()
    : [];
  const rowByProject = new Map();
  for (const d of rowDocs) if (!rowByProject.has(String(d.project_id))) rowByProject.set(String(d.project_id), d);
  for (const sub of subscribers) {
    const doc = rowByProject.get(String(sub.projectId)) ?? null;
    const stored = doc?.keywords?.find((k) => String(k.keyword).toLowerCase().trim() === String(sub.keyword).toLowerCase().trim());
    if (!stored) {
      // Add keyword writes the row after its scan returns; a fast task can end first. Retry the delivery for a while, then drop it.
      if (sub.requestedAt && now() - new Date(sub.requestedAt).getTime() < ROW_WAIT_MS) throw new Error('keyword row not saved yet');
      console.warn(`[SERP_STANDARD_DELIVERY] task=${task._id} | project=${sub.projectId} | keyword="${sub.keyword}" no longer tracked; dropped`);
      continue;
    }
    const r = buildDeviceResult(scan, sub.cleanDomain, { brandName: sub.brandName ?? null, alternateDomains: sub.alternateDomains ?? [] });
    // Ordering: this answer belongs to THIS subscriber's request (its requestedAt; the task's creation for a subscriber stored without one).
    // standard_task_id lets the answer replace a partial live answer that stayed subscribed to this very task (awaiting_task_id).
    const ordering = { requested_at: sub.requestedAt ? new Date(sub.requestedAt) : (task.createdAt ? new Date(task.createdAt) : null), standard_task_id: String(task._id) };
    const devicePart = {
      ranking_urls: r.ranking_urls, scan_error: r.scan_error, rank_state: r.rank_state, attempts: r.attempts,
      scanned_at: r.scanned_at, serp: r.serp ?? null, scan_params: r.scan_params ?? null, ...ordering,
    };
    const keywordResult = task.device === 'desktop'
      ? { keyword: stored.keyword, ...devicePart }
      // mobile only: the desktop half is a no-op (status fields only, never written because onlyDevice = 'mobile')
      : { keyword: stored.keyword, scan_error: 'not part of this delivery', mobile: { ...r, ...ordering } };
    await mergeSingleKeywordRescan({
      projectId: sub.projectId, userId: sub.userId, domain: doc.domain, keywordResult, scanSource: sub.scanSource || 'manual_rescan', onlyDevice: task.device,
    });
    console.log(
      `[SERP_STANDARD_DELIVERY] task=${task._id} | device=${task.device} | keyword="${stored.keyword}" | status=${task.status} | ` +
      `rank=${r.best_rank ?? 'null'} | rankState=${r.rank_state} | depth=${deliveryDepth(task)} | submissions=${task.attempts} | cost=${task.cost}`
    );
    emit({ projectId: String(sub.projectId), keyword: stored.keyword, device: task.device, status: r.rank_state, rank: r.best_rank ?? null, taskId: String(task._id) });
  }
}

/** Socket push to the project's room (same transport as scans); allow-listed fields only. Never throws. */
export function emitRankUpdate(payload) {
  try {
    if (global.io && mongoose.isValidObjectId(payload.projectId)) global.io.to(`project-${payload.projectId}`).emit('keyword:rank_updated', { ...payload, timestamp: new Date() });
  } catch { /* best effort: the page also refetches while a device is pending */ }
}

let registered = false;
/** Makes the worker deliver through this module. Idempotent. */
export function registerStandardDelivery() {
  if (registered) return;
  registered = true;
  setStandardDeliveryHandler((task) => deliverStandardTask(task));
}
