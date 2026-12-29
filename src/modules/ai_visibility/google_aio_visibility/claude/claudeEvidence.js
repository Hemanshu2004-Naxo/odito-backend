import mongoose from 'mongoose';
import GoogleAioEvidence from '../models/GoogleAioEvidence.js';

/**
 * Persistence of the Claude part of an evidence document (`claude` sub-document). Same guarantees as the Google part: every state change
 * is ONE conditional update, so a question is sent to Claude by exactly one worker and its result can never be overwritten.
 *
 *   ensureClaude       idempotent: gives every document of the run a `claude` part in state `pending`
 *   claimClaude        pending -> running (atomic); Google may still be working on the question, but must not have refused it
 *   saveClaudeResult   running -> succeeded | failed, only for the worker that claimed it
 *   skipUnsentClaude / skipPendingClaude   pending -> skipped, with the reason
 *   resetInterruptedClaude / failInterruptedClaude   recovery of questions a dead worker had `running`
 *   resetFailedClaude  failed -> pending (the retry), keeping the earlier failure in `claude.retryHistory`
 *
 * A question Google did not send (it names the tracked business, the run was cancelled ...) is never sent to Claude either.
 */

const oid = (v) => (v instanceof mongoose.Types.ObjectId ? v : new mongoose.Types.ObjectId(String(v)));
const GOOGLE_UNSENT = ['skipped', 'cancelled'];
const prefixed = (patch) => Object.fromEntries(Object.entries(patch).map(([k, v]) => [`claude.${k}`, v]));

export const ensureClaude = ({ runId, Model = GoogleAioEvidence }) => Model.updateMany(
  { runId: oid(runId), $or: [{ claude: null }, { claude: { $exists: false } }] },
  { $set: { claude: { status: 'pending', attempts: 0 } } },
);

export const listClaudePending = ({ runId, Model = GoogleAioEvidence }) => Model.find(
  { runId: oid(runId), 'claude.status': 'pending', status: { $nin: GOOGLE_UNSENT } },
).sort({ position: 1 }).select('questionId position').lean();

export const claimClaude = ({ runId, questionId, workerId, hold = 0, now = new Date(), Model = GoogleAioEvidence }) => Model.findOneAndUpdate(
  { runId: oid(runId), questionId, 'claude.status': 'pending', status: { $nin: GOOGLE_UNSENT } },
  { $set: { 'claude.status': 'running', 'claude.lockedBy': workerId, 'claude.startedAt': now }, $inc: { 'claude.costHeld': hold } },
  { returnDocument: 'after' },
).lean();

/** Persist ONE Claude result (owner only, only while it is still `running` and claimed by this worker). */
export async function saveClaudeResult({ runId, questionId, workerId, patch, release = 0, Model = GoogleAioEvidence }) {
  const res = await Model.updateOne(
    { runId: oid(runId), questionId, 'claude.status': 'running', 'claude.lockedBy': workerId },
    { $set: { ...prefixed(patch), 'claude.lockedBy': null }, $inc: { 'claude.costHeld': -release } },
  );
  return res.modifiedCount === 1;
}

/** Reserve money for one more request of a Claude question this worker is running. */
export async function addClaudeHold({ runId, questionId, workerId, hold, Model = GoogleAioEvidence }) {
  const res = await Model.updateOne({ runId: oid(runId), questionId, 'claude.status': 'running', 'claude.lockedBy': workerId }, { $inc: { 'claude.costHeld': hold } });
  return res.modifiedCount === 1;
}

/** Claude questions whose Google question was never sent: skipped for the same reason Google was skipped. */
export const skipUnsentClaude = ({ runId, now = new Date(), Model = GoogleAioEvidence }) => Model.updateMany(
  { runId: oid(runId), 'claude.status': 'pending', status: { $in: GOOGLE_UNSENT } },
  [{ $set: { 'claude.status': 'skipped', 'claude.errorCode': { $ifNull: ['$errorCode', 'NOT_EXECUTED'] }, 'claude.errorClass': 'not_executed', 'claude.skipCause': '$skipCause', 'claude.completedAt': { $literal: now } } }],
  { updatePipeline: true },
);

/** Every Claude question still `pending` becomes `skipped` with the reason it was not sent. */
export const skipPendingClaude = ({ runId, errorCode, errorClass, skipCause = null, now = new Date(), Model = GoogleAioEvidence }) => Model.updateMany(
  { runId: oid(runId), 'claude.status': 'pending' },
  { $set: { 'claude.status': 'skipped', 'claude.errorCode': errorCode, 'claude.errorClass': errorClass, 'claude.skipCause': skipCause, 'claude.completedAt': now } },
);

/** A new owner takes over: Claude questions the previous (dead) owner had `running` go back to `pending`. */
export const resetInterruptedClaude = ({ runId, Model = GoogleAioEvidence }) => Model.updateMany(
  { runId: oid(runId), 'claude.status': 'running' },
  { $set: { 'claude.status': 'pending', 'claude.lockedBy': null } },
);

/** No owner will ever come back: record the interrupted Claude questions as failed. */
export const failInterruptedClaude = ({ runId, now = new Date(), Model = GoogleAioEvidence }) => Model.updateMany(
  { runId: oid(runId), 'claude.status': 'running' },
  { $set: { 'claude.status': 'failed', 'claude.lockedBy': null, 'claude.errorCode': 'WORKER_INTERRUPTED', 'claude.errorClass': 'retryable', 'claude.retryable': true, 'claude.costStatus': 'unknown', 'claude.completedAt': now } },
);

/** The failed Claude questions of a run (the candidates of a retry). */
export const listFailedClaude = ({ runId, Model = GoogleAioEvidence }) => Model.find({ runId: oid(runId), 'claude.status': 'failed' }).lean();

/** failed -> pending for ONE question, keeping the failure in `claude.retryHistory` so a retry never erases the diagnostics. */
export const resetFailedClaude = ({ doc, at = new Date(), Model = GoogleAioEvidence }) => Model.updateOne(
  { _id: doc._id, 'claude.status': 'failed' },
  {
    $push: { 'claude.retryHistory': { failedAt: doc.claude.completedAt ?? null, retriedAt: at, errorCode: doc.claude.errorCode ?? null, errorClass: doc.claude.errorClass ?? null, attempts: doc.claude.attempts ?? 0, diagnostics: doc.claude.diagnostics ?? null } },
    // The failed round was paid for: it keeps counting against the run's cap after `cost` is cleared.
    $inc: { 'claude.costHeld': doc.claude.cost ?? 0 },
    $set: {
      'claude.status': 'pending', 'claude.lockedBy': null, 'claude.attempts': 0, 'claude.text': null, 'claude.markdown': null, 'claude.references': [], 'claude.rejectedReferences': 0,
      'claude.fanOutQueries': [], 'claude.searchResults': [], 'claude.searchResultsRejected': 0, 'claude.rawSearchResults': null, 'claude.usage': null, 'claude.modelName': null, 'claude.analysis': null, 'claude.analysisStatus': null, 'claude.analysisVersion': null,
      'claude.request': null, 'claude.providerRequestId': null, 'claude.cost': null, 'claude.costStatus': 'unknown', 'claude.costUnit': null, 'claude.diagnostics': null,
      'claude.errorCode': null, 'claude.errorClass': null, 'claude.retryable': null, 'claude.skipCause': null, 'claude.startedAt': null, 'claude.completedAt': null, 'claude.durationMs': null,
    },
  },
);

/**
 * DataForSEO could not be reached (never refused, never answered): the question waits and is asked again, at most twice, instead of failing.
 * @returns {Promise<number>} how many questions wait
 */
export async function requeueUnreachable({ runId, at = new Date(), maxRounds = 2, Model = GoogleAioEvidence }) {
  const docs = (await listFailedClaude({ runId, Model })).filter((e) => ['CLAUDE_NETWORK', 'CLAUDE_PROVIDER_UNAVAILABLE'].includes(e.claude.errorCode) && (e.claude.retryHistory || []).length < maxRounds);
  for (const doc of docs) await resetFailedClaude({ doc, at, Model });
  return docs.length;
}

export default { requeueUnreachable, ensureClaude, listClaudePending, claimClaude, saveClaudeResult, skipUnsentClaude, skipPendingClaude, resetInterruptedClaude, failInterruptedClaude, listFailedClaude, resetFailedClaude, addClaudeHold };
