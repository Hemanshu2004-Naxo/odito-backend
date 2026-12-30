import mongoose from 'mongoose';
import GoogleAioRun from '../models/GoogleAioRun.js';
import GoogleAioEvidence from '../models/GoogleAioEvidence.js';
import { analyzeOverview, ANALYSIS_VERSION } from '../analysis/overviewAnalysis.js';
import { withoutOwnName } from '../analysis/companies.js';
import { computeRunMetrics } from '../analysis/metrics.js';
import { analyzeClaudeResponse, CLAUDE_ANALYSIS_VERSION } from '../claude/claudeAnalysis.js';
import { computeClaudeMetrics } from '../claude/claudeMetrics.js';
import { assessNameReliability, normalizeForMatching } from '../../shared/services/brandMatchingService.js';
import { deriveDomainAliases } from '../../shared/services/businessProfileService.js';

/**
 * Re-analyse a FINISHED run from what it already stored: the same analysis the worker runs when an answer arrives, applied again to the
 * stored Google AI Overview text and Claude answer text, then the run's metrics are recomputed. It makes NO provider request and costs
 * nothing; it never changes a status, a cost, an answer or a source list.
 *
 * It exists because the analysis can get better (for example the shorter business name a domain confirms, "Krishna Eye Centre" for
 * "ASG Krishna Eye Centre") and a run that was already paid for should not have to be paid for again to benefit. The run's measurement
 * target is extended with those names (never reduced), so the new figures are comparable with the next run's.
 */

const oid = (v) => (v instanceof mongoose.Types.ObjectId ? v : new mongoose.Types.ObjectId(String(v)));
const FINISHED = ['completed', 'partial'];

/** The run's brand names plus the shorter name its own domain confirms, deduplicated. */
export function extendBrandNames(target) {
  const names = [...(target.brandNames || [])];
  const fromDomain = deriveDomainAliases(names[0], target.targetHost).filter((a) => assessNameReliability(a, []).reliable);
  const seen = new Set();
  return [...names, ...fromDomain].filter((n) => {
    const key = normalizeForMatching(n);
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

const mentionCounts = (metrics) => ({ google: metrics?.brandMention?.count ?? null, claude: metrics?.claude?.brandMention?.count ?? null });

/**
 * @param {{ runId: string, projectId?: string }} input  projectId, when given, must own the run
 * @returns {Promise<{ ok: true, changed: number, before: object, after: object, brandNames: string[] } | { ok: false, reason: string }>}
 */
export async function reanalyseRun({ runId, projectId = null }, { Model = GoogleAioRun, EvidenceModel = GoogleAioEvidence, now = () => new Date() } = {}) {
  if (!mongoose.isValidObjectId(runId)) return { ok: false, reason: 'RUN_NOT_FOUND' };
  const filter = { _id: oid(runId), ...(projectId ? { projectId: oid(projectId) } : {}) };
  const run = await Model.findOne(filter).lean();
  if (!run) return { ok: false, reason: 'RUN_NOT_FOUND' };
  if (!FINISHED.includes(run.status)) return { ok: false, reason: 'RUN_NOT_FINISHED' };
  if (!run.target) return { ok: false, reason: 'RUN_HAS_NO_TARGET' };

  const target = { ...run.target, brandNames: extendBrandNames(run.target) };
  const costUnit = run.policy?.costUnit || run.totalCost?.unit || 'USD';
  const docs = await EvidenceModel.find({ runId: run._id }).lean();
  let changed = 0;

  for (const d of docs) {
    const set = {};
    const aio = d.aiOverview;
    if (d.status === 'succeeded' && aio?.present === true && (aio.text || aio.markdown)) {
      const analysis = analyzeOverview({ text: aio.text, markdown: aio.markdown, references: aio.references || [] }, target);
      set.analysis = analysis;
      set.analysisStatus = 'analysed';
      set.analysisVersion = ANALYSIS_VERSION;
    }
    const c = d.claude;
    if (c?.status === 'succeeded' && (c.text || c.markdown)) {
      const analysis = analyzeClaudeResponse({ text: c.text, markdown: c.markdown, references: c.references || [], searchResults: c.searchResults, usage: c.usage }, target);
      set['claude.analysis'] = analysis;
      set['claude.analysisStatus'] = 'analysed';
      set['claude.analysisVersion'] = CLAUDE_ANALYSIS_VERSION;
    }
    if (Array.isArray(d.companies)) set.companies = withoutOwnName(d.companies, target);
    if (Array.isArray(c?.companies)) set['claude.companies'] = withoutOwnName(c.companies, target);
    if (Object.keys(set).length) {
      await EvidenceModel.updateOne({ _id: d._id }, { $set: set });
      changed += 1;
    }
  }

  const fresh = await EvidenceModel.find({ runId: run._id }).sort({ position: 1 }).lean();
  const metrics = computeRunMetrics(fresh, target, { questionsPlanned: run.questionSnapshot.length, costUnit });
  const claude = computeClaudeMetrics(fresh, target, { costUnit });
  const next = claude ? { ...metrics, claude } : metrics;
  await Model.updateOne({ _id: run._id }, { $set: { target, metrics: next, reanalysedAt: now() } });
  return { ok: true, changed, before: mentionCounts(run.metrics), after: mentionCounts(next), brandNames: target.brandNames };
}

export default { reanalyseRun, extendBrandNames };
