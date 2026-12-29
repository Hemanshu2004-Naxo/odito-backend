import mongoose from 'mongoose';
import GoogleAioEvidence from '../models/GoogleAioEvidence.js';

/**
 * Persistence of QUEUED Google questions (`task` sub-document of the evidence). Every step is one conditional update, written in an order
 * that makes a second payment impossible after a crash:
 *
 *   pending  -> running   claimForPost   the tag is saved BEFORE the task is posted (task.id still empty = "posted? not confirmed yet")
 *   running  -> waiting   markPosted     the task id is saved as soon as DataForSEO returns it (or found again by its tag)
 *   waiting  -> succeeded | failed       finish
 *   waiting  -> pending   scheduleRepost another task is needed: a provider failure, or one high-priority recheck of "no overview"
 *   running  -> pending   unpost         DataForSEO certainly has no such task
 *
 * Money: `costHeld` = task.hold (the task in flight) + task.paid (finished tasks of this question) until the final cost is written.
 */
const oid = (v) => (v instanceof mongoose.Types.ObjectId ? v : new mongoose.Types.ObjectId(String(v)));
const round6 = (n) => Math.round(n * 1e6) / 1e6;
const changed = (r) => r.modifiedCount === 1;
const UNCONFIRMED = { status: 'running', 'task.tag': { $type: 'string' }, 'task.id': null };

export const claimForPost = ({ runId, questionId, workerId, tag, priority, hold, now, Model = GoogleAioEvidence }) => Model.findOneAndUpdate(
  { runId: oid(runId), questionId, status: 'pending' },
  [{
    $set: {
      status: 'running', lockedBy: workerId, startedAt: { $ifNull: ['$startedAt', now] }, costHeld: { $add: [{ $ifNull: ['$costHeld', 0] }, hold] },
      task: { $mergeObjects: [{ round: 1, paid: 0, history: [] }, { $ifNull: ['$task', {}] }, { tag, id: null, priority, hold, cost: null, postAttemptedAt: now, postedAt: null, nextPollAt: null, postAt: null, posts: { $add: [{ $ifNull: ['$task.posts', 0] }, 1] } }] },
    },
  }],
  { returnDocument: 'after', updatePipeline: true },
).lean();

export const markPosted = async ({ runId, questionId, tag, id, cost, postedAt, nextPollAt, Model = GoogleAioEvidence }) => changed(await Model.updateOne(
  { runId: oid(runId), questionId, ...UNCONFIRMED, 'task.tag': tag },
  { $set: { status: 'waiting', lockedBy: null, 'task.id': id, 'task.cost': cost, 'task.postedAt': postedAt, 'task.nextPollAt': nextPollAt } },
));

/** DataForSEO does not have this task: the question goes back, its money is free again. */
export const unpost = async ({ doc, postAt = null, Model = GoogleAioEvidence }) => changed(await Model.updateOne(
  { _id: doc._id, ...UNCONFIRMED, 'task.tag': doc.task.tag },
  { $set: { status: 'pending', lockedBy: null, 'task.tag': null, 'task.hold': 0, 'task.postAt': postAt }, $inc: { costHeld: -(doc.task.hold ?? 0) } },
));

export const postponePoll = ({ doc, nextPollAt, Model = GoogleAioEvidence }) => Model.updateOne(
  { _id: doc._id, status: 'waiting', 'task.id': doc.task.id }, { $set: { 'task.nextPollAt': nextPollAt } },
);

/** The task ended without a final answer: keep what it cost, remember it, and let the question be posted once more. */
export const scheduleRepost = async ({ doc, cost, code, priority, reason, postAt, fallback = null, Model = GoogleAioEvidence }) => {
  const paid = cost ?? doc.task.hold ?? 0; // no price known: the whole reservation stays counted
  return changed(await Model.updateOne(
    { _id: doc._id, status: 'waiting', 'task.id': doc.task.id },
    {
      $set: { status: 'pending', lockedBy: null, 'task.id': null, 'task.tag': null, 'task.priority': priority, 'task.reason': reason, 'task.postAt': postAt, 'task.hold': 0, ...(fallback ? { 'task.fallback': fallback } : {}) },
      $inc: { costHeld: round6(paid - (doc.task.hold ?? 0)), 'task.paid': paid, 'task.round': 1 },
      $push: { 'task.history': { id: doc.task.id, priority: doc.task.priority, code, cost, postedAt: doc.task.postedAt ?? null } },
    },
  ));
};

/** Final result. The saved cost is everything this question paid; nothing stays held. `from` = the status it must still have. */
export const finish = async ({ doc, patch, from = 'waiting', Model = GoogleAioEvidence }) => changed(await Model.updateOne(
  { _id: doc._id, status: from, ...(from === 'waiting' ? { 'task.id': doc.task.id } : {}) },
  { $set: { ...patch, lockedBy: null, 'task.hold': 0, 'task.fallback': null }, $inc: { costHeld: -round6((doc.task?.hold ?? 0) + (doc.task?.paid ?? 0)) } },
));

/** A task we stopped waiting for is still at DataForSEO (kept 30 days): a retry collects THAT task, it does not buy a new one. */
export const resumeWaiting = async ({ doc, at, Model = GoogleAioEvidence }) => {
  const paid = doc.task.paid ?? 0;
  const total = doc.cost ?? 0;
  return changed(await Model.updateOne(
    { _id: doc._id, status: 'failed', 'task.id': doc.task.id },
    {
      $set: { status: 'waiting', cost: null, costStatus: 'unknown', errorCode: null, errorClass: null, retryable: null, completedAt: null, durationMs: null, diagnostics: null, 'task.hold': round6(total - paid), 'task.nextPollAt': at, 'task.waitFrom': at },
      $inc: { costHeld: total },
      $push: { retryHistory: { failedAt: doc.completedAt ?? null, retriedAt: at, errorCode: doc.errorCode ?? null, errorClass: doc.errorClass ?? null, attempts: doc.attempts ?? 0, diagnostics: doc.diagnostics ?? null } },
    },
  ));
};

const find = (runId, filter, Model) => Model.find({ runId: oid(runId), ...filter }).sort({ position: 1 }).lean();
export const listToPost = ({ runId, now, Model = GoogleAioEvidence }) => find(runId, { status: 'pending', $or: [{ 'task.postAt': null }, { 'task.postAt': { $lte: now } }] }, Model);
export const listUnconfirmed = ({ runId, Model = GoogleAioEvidence }) => find(runId, UNCONFIRMED, Model);
export const listWaiting = ({ runId, dueBy = null, Model = GoogleAioEvidence }) => find(runId, { status: 'waiting', ...(dueBy ? { 'task.nextPollAt': { $lte: dueBy } } : {}) }, Model);
export const listOpen = ({ runId, Model = GoogleAioEvidence }) => find(runId, { status: { $in: ['pending', 'running', 'waiting'] } }, Model);

/** Is this failed question's task still collectable? */
export const isCollectable = (e) => e.errorCode === 'GOOGLE_AIO_TASK_TIMEOUT' && typeof e.task?.id === 'string';
