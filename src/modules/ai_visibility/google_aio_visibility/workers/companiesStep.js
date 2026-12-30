import mongoose from 'mongoose';
import { LoggerUtil } from '../../../../utils/LoggerUtil.js';
import GoogleAioEvidence from '../models/GoogleAioEvidence.js';
import GoogleAioRun from '../models/GoogleAioRun.js';
import { extractCompanies, COMPANIES_RESERVE } from '../analysis/companies.js';
import { answerProse } from '../analysis/answerProse.js';

/**
 * After the answers are in: which other businesses do they name? One small direct Claude call for the whole run. Optional by design: when
 * it fails the run ends as it would have, only without that list. Answers that already have their names are not read again.
 */
const MAX_CALLS = 3;

export async function runCompaniesPass({ run, d, budget }) {
  if (!run.policy?.findCompanies) return;
  const Model = d.Model || GoogleAioRun;
  const Evidence = d.EvidenceModel || GoogleAioEvidence;
  const runId = new mongoose.Types.ObjectId(String(run._id));
  const docs = await Evidence.find({ runId }).sort({ position: 1 }).lean();
  const answers = [];
  for (const e of docs) {
    if (e.status === 'succeeded' && e.aiOverview?.present && (e.aiOverview.text || e.aiOverview.markdown) && !Array.isArray(e.companies)) answers.push({ key: `${e._id}|companies`, text: answerProse(e.aiOverview) });
    if (e.claude?.status === 'succeeded' && e.claude.text && !Array.isArray(e.claude.companies)) answers.push({ key: `${e._id}|claude.companies`, text: e.claude.text });
  }
  if (!answers.length) return;
  let held = 0;
  // On record before the request leaves; counted by companyCostOf() until its real price is known.
  const beforeSend = async () => {
    if (!budget.tryReserve(COMPANIES_RESERVE)) throw Object.assign(new Error('COST_LIMIT_REACHED'), { code: 'COST_LIMIT_REACHED', cost: 0 });
    const res = await Model.updateOne({ _id: runId, lockedBy: d.workerId, 'companies.calls': { $not: { $gte: MAX_CALLS } } }, { $inc: { 'companies.calls': 1, 'companies.costHeld': COMPANIES_RESERVE } });
    if (!res.modifiedCount) { budget.settle(COMPANIES_RESERVE, 0); throw Object.assign(new Error('CALL_LIMIT'), { code: 'CALL_LIMIT', cost: 0 }); }
    held += COMPANIES_RESERVE;
  };
  let cost = 0;
  try {
    const out = await (d.extractCompanies || extractCompanies)(answers, run.target, { ctx: { userId: String(run.userId), projectId: String(run.projectId) }, beforeSend, send: d.sendCompanies });
    cost = out.cost;
    const ops = [...out.byKey].map(([key, names]) => { const [id, path] = key.split('|'); return { updateOne: { filter: { _id: new mongoose.Types.ObjectId(id) }, update: { $set: { [path]: names } } } }; });
    if (ops.length) await Evidence.bulkWrite(ops, { ordered: false });
  } catch (error) {
    cost = error?.cost || 0;
    LoggerUtil.warn('GoogleAioVisibilityWorker: companies in the answers could not be listed', { runId: String(runId), code: error?.code || error?.name });
  }
  budget.settle(held, cost);
  await Model.updateOne({ _id: runId }, { $inc: { 'companies.costHeld': -held, 'companies.cost': cost } });
}

/** What the company call of this run has cost, or may have cost. Part of the run's cap and of the daily limits. */
export async function companyCostOf(runId, Model = GoogleAioRun) {
  const run = await Model.findById(runId).select('companies').lean();
  return Math.round(((run?.companies?.cost || 0) + (run?.companies?.costHeld || 0)) * 1e6) / 1e6;
}

export default { runCompaniesPass, companyCostOf };
