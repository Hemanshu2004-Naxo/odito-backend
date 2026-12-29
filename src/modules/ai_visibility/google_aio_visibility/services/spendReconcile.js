import { companyCostOf } from '../workers/companiesStep.js';
import GoogleAioRun from '../models/GoogleAioRun.js';
import GoogleAioEvidence from '../models/GoogleAioEvidence.js';
import { SpendReservation } from '../models/AiVisibilitySpend.js';
import { settleSpend } from './spendLimits.js';
import { committedCost } from './evidenceService.js';
import { ACTIVE_STATUSES } from './runService.js';

/**
 * Safety net: gives back what a run reserved when the process died between finishing the run and settling its money. A run that no longer
 * exists keeps its full reservation counted, because what it really cost is unknown.
 */
export async function settleFinishedRuns({ now = new Date(), graceMs = 120_000, limit = 50, Model = GoogleAioRun, EvidenceModel = GoogleAioEvidence } = {}) {
  const open = await SpendReservation.find({ kind: 'run', status: 'open', createdAt: { $lt: new Date(now.getTime() - graceMs) } }).sort({ createdAt: 1 }).limit(limit).lean();
  if (!open.length) return 0;
  const idOf = (r) => r._id.split(':')[0];
  const runs = new Map((await Model.find({ _id: { $in: open.map(idOf) } }).select('status').lean()).map((r) => [String(r._id), r]));
  let settled = 0;
  for (const r of open) {
    const run = runs.get(idOf(r));
    if (run && ACTIVE_STATUSES.includes(run.status)) continue;
    const total = run ? (await committedCost({ runId: idOf(r), Model: EvidenceModel })) + (await companyCostOf(idOf(r), Model)) : r.base + r.reserved;
    if (await settleSpend({ id: r._id, total })) settled += 1;
  }
  return settled;
}

export default { settleFinishedRuns };
