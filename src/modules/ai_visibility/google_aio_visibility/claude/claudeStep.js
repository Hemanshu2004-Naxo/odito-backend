import { LoggerUtil } from '../../../../utils/LoggerUtil.js';
import * as claudeEv from './claudeEvidence.js';
import { analyzeClaudeResponse, CLAUDE_ANALYSIS_VERSION } from './claudeAnalysis.js';
import { claudeRequestMetadata } from './claudeRequestBuilder.js';
import { CLAUDE_ERROR } from './claudeErrors.js';
import { cityForQuestion } from './claudePlace.js';
import { failedCostFields, heldAfter } from '../services/runBudget.js';

/**
 * The Claude step of a Google AI Overview run: after the Google questions have settled, each of them (that Google actually sent)
 * is asked to Claude, with the same approved text, bounded concurrency and the same run budget (services/runBudget.js). It NEVER changes what the Google part of
 * the run recorded and it never fails the run: a Claude failure is recorded on that question's `claude` part (with the provider's own
 * diagnostics) and the run still finishes as Google says it did.
 *
 * Crash behaviour mirrors the Google part: a question is sent only after its `claude` part is atomically moved pending -> running by the
 * worker that owns the run; a re-claimed run asks ONLY what is still pending. Residual risk (as for Google): a question whose provider
 * response arrived but was not yet written is asked (and billed) again on recovery.
 */

const SERVICE = 'GoogleAioClaudeStep';
const errorClassOf = (error) => {
  if (error?.fatal) return 'fatal';
  if (error?.code === CLAUDE_ERROR.MALFORMED_RESPONSE) return 'parse';
  return error?.retryable ? 'retryable' : 'non_retryable';
};

/** The persisted result of one successfully parsed Claude answer. */
export function buildClaudeSuccessPatch({ result, target, config, now }) {
  let analysis = null;
  let analysisStatus = 'analysed';
  try {
    analysis = analyzeClaudeResponse(result, target);
  } catch (error) {
    LoggerUtil.warn(`${SERVICE}: answer analysis failed; the capture is kept`, { code: error?.message?.slice(0, 60) });
    analysisStatus = 'failed';
  }
  return {
    status: 'succeeded',
    attempts: result.attempts || 1,
    modelName: result.modelName ?? config.modelName,
    text: result.text,
    markdown: result.markdown,
    references: analysis ? analysis.references : result.references,
    rejectedReferences: result.rejectedReferences ?? 0,
    fanOutQueries: result.fanOutQueries || [],
    // Pages Claude found but did not cite: stored apart from `references`; never read by the analysis or the metrics.
    searchResults: result.searchResults || [],
    searchResultsRejected: result.searchResultsRejected ?? 0,
    rawSearchResults: result.rawSearchResults ?? null,
    usage: result.usage || null,
    datetime: result.datetime ?? null,
    analysis,
    analysisStatus,
    analysisVersion: analysis ? CLAUDE_ANALYSIS_VERSION : null,
    request: claudeRequestMetadata(result.request),
    providerRequestId: result.requestId ?? null,
    diagnostics: { httpStatus: 200, providerCode: 20000, providerMessage: null, taskIdReturned: Boolean(result.requestId), attemptLog: result.attemptLog || [], durationMs: result.durationMs ?? null },
    cost: typeof result.cost === 'number' ? result.cost : null,
    costStatus: typeof result.cost === 'number' ? 'reported' : 'unknown',
    costUnit: typeof result.cost === 'number' ? config.costUnit : null,
    errorCode: null, errorClass: null, retryable: null,
    completedAt: now,
    durationMs: result.durationMs ?? null,
  };
}

/** The persisted result of one failed Claude question: why, exactly as the provider reported it (no credentials, no headers). */
export function buildClaudeFailurePatch({ error, startedAt, now, costUnit = null }) {
  const code = error?.code && String(error.code).startsWith('CLAUDE_') ? error.code : CLAUDE_ERROR.UNEXPECTED;
  return {
    status: 'failed', attempts: error?.attempts || 1, errorCode: code, errorClass: errorClassOf(error), retryable: Boolean(error?.retryable),
    diagnostics: {
      httpStatus: error?.httpStatus ?? null, providerCode: error?.providerCode ?? null, providerMessage: error?.providerMessage ?? null,
      taskIdReturned: Boolean(error?.taskIdReturned), attemptLog: error?.attemptLog || [], durationMs: error?.durationMs ?? null,
    },
    // Without a price from the provider the cost is unknown, never zero: a failed request may still have been billed.
    ...failedCostFields(error, costUnit), completedAt: now, durationMs: Math.max(0, now.getTime() - new Date(startedAt).getTime()),
  };
}

/**
 * Ask every settled question of the run to Claude. Never throws for a provider problem.
 * @param {{ run: object, d: object, state: {lost:boolean, cancel:boolean, fatal:string|null}, budget: object }} input
 *   d = the worker's resolved deps (config, claudeConfig, fetchClaude, now, workerId, EvidenceModel)
 * @returns {Promise<{ lost: boolean, fatal: string|null }>}
 */
export async function runClaudePass({ run, d, state, budget }) {
  const cc = d.claudeConfig;
  const runId = String(run._id);
  const withEv = d.EvidenceModel ? { Model: d.EvidenceModel } : {};

  await claudeEv.ensureClaude({ runId, ...withEv });
  await claudeEv.resetInterruptedClaude({ runId, ...withEv });
  await claudeEv.skipUnsentClaude({ runId, now: d.now(), ...withEv });

  // The provider account already reported a problem on a Google question: Claude uses the same account, so nothing more is sent.
  const local = { fatal: state.fatal || null, costStop: false };
  const countryIso = run.market?.countryCode || null;
  const byId = new Map(run.questionSnapshot.map((q) => [q.questionId, q]));

  const runOne = async (questionId) => {
    if (state.lost || state.cancel || local.fatal) return;
    const reserve = cc.callReserve;
    if (!budget.tryReserve(reserve)) { local.costStop = true; return; }
    let held = reserve;
    const claimed = await claudeEv.claimClaude({ runId, questionId, workerId: d.workerId, hold: reserve, now: d.now(), ...withEv });
    if (!claimed) { budget.settle(reserve, 0); return; } // not pending any more: another owner has it or it is already final
    const startedAt = claimed.claude?.startedAt || d.now();

    const beforeRetry = async () => {
      if (!budget.tryReserve(reserve)) return false;
      held += reserve;
      return claudeEv.addClaudeHold({ runId, questionId, workerId: d.workerId, hold: reserve, ...withEv });
    };

    let patch;
    let outcome;
    try {
      // The EXACT approved text is sent; the country, and the city of a city question, only steer Claude's web search.
      const question = byId.get(questionId);
      const result = await d.fetchClaude({ question: question.text, countryIso, city: cityForQuestion(question, run.market) }, { config: cc, beforeRetry });
      outcome = result;
      patch = buildClaudeSuccessPatch({ result, target: run.target, config: cc, now: d.now() });
    } catch (error) {
      outcome = error;
      if (error?.fatal) local.fatal = String(error.code);
      patch = buildClaudeFailurePatch({ error, startedAt, now: d.now(), costUnit: cc.costUnit });
      LoggerUtil.warn(`${SERVICE}: question failed`, { runId, questionId, code: patch.errorCode, httpStatus: error?.httpStatus ?? null, providerCode: error?.providerCode ?? null, attempts: patch.attempts });
    }
    const stillHeld = heldAfter({ attemptLog: outcome?.attemptLog, finalCost: outcome?.cost, savedCost: patch.cost, reserve });
    budget.settle(held, stillHeld + (patch.cost ?? 0));
    const written = await claudeEv.saveClaudeResult({ runId, questionId, workerId: d.workerId, patch, release: held - stillHeld, ...withEv });
    if (!written) state.lost = true;
  };

  const queue = (await claudeEv.listClaudePending({ runId, ...withEv })).map((e) => e.questionId);
  const lanes = Array.from({ length: Math.min(cc.maxConcurrent, queue.length) }, async () => {
    while (queue.length && !state.lost) await runOne(queue.shift());
  });
  await Promise.all(lanes);
  if (state.lost) return { lost: true, fatal: local.fatal };

  // Anything still pending was deliberately not sent: record why, never leave it ambiguous.
  if (state.cancel) await claudeEv.skipPendingClaude({ runId, errorCode: 'RUN_CANCELLED', errorClass: 'cancelled', now: d.now(), ...withEv });
  else if (local.fatal) await claudeEv.skipPendingClaude({ runId, errorCode: 'NOT_SENT_PROVIDER_ACCOUNT_ERROR', errorClass: 'not_executed', skipCause: local.fatal, now: d.now(), ...withEv });
  else if (local.costStop) await claudeEv.skipPendingClaude({ runId, errorCode: 'COST_LIMIT_REACHED', errorClass: 'budget', now: d.now(), ...withEv });
  else await claudeEv.skipPendingClaude({ runId, errorCode: 'NOT_EXECUTED', errorClass: 'not_executed', now: d.now(), ...withEv });
  await claudeEv.failInterruptedClaude({ runId, now: d.now(), ...withEv });
  LoggerUtil.info(`${SERVICE}: finished`, { runId, cancelled: state.cancel, fatal: local.fatal, costStop: local.costStop });
  return { lost: false, fatal: local.fatal };
}

/** The Claude questions of a run whose step was switched off by the operator after the run was queued: recorded, never left pending. */
export async function skipClaudeDisabled({ runId, now = new Date(), EvidenceModel = null }) {
  const withEv = EvidenceModel ? { Model: EvidenceModel } : {};
  await claudeEv.ensureClaude({ runId, ...withEv });
  await claudeEv.skipPendingClaude({ runId, errorCode: 'CLAUDE_DISABLED', errorClass: 'not_executed', now, ...withEv });
}

export default { runClaudePass, skipClaudeDisabled, buildClaudeSuccessPatch, buildClaudeFailurePatch };
