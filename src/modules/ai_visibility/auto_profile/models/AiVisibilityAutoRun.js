import mongoose from 'mongoose';

/**
 * One automatic AI Visibility job: "<projectId>:first", or "<projectId>:after:<runId>" for the monthly repeat that follows that run. The
 * id makes every job unique, so nothing can be queued twice. `runId` is chosen when the job is created: a restart finds its own run.
 */
const schema = new mongoose.Schema({
  _id: { type: String },
  projectId: { type: mongoose.Schema.Types.ObjectId, ref: 'SeoProject', required: true },
  userId: { type: mongoose.Schema.Types.ObjectId, required: true },
  kind: { type: String, enum: ['first', 'monthly'], required: true },
  // waiting = due at nextAt | delayed = a daily spending limit, due at nextAt | needs_input = the customer is asked one question
  status: { type: String, enum: ['waiting', 'working', 'delayed', 'needs_input', 'done', 'failed', 'skipped'], default: 'waiting' },
  step: { type: String, enum: ['profile', 'questions', 'run'], default: 'profile' },
  reason: { type: String, default: null },
  attempts: { type: Number, default: 0 }, // failed tries of the current step
  nextAt: { type: Date, default: null },
  lockedBy: { type: String, default: null },
  leaseUntil: { type: Date, default: null },
  runId: { type: mongoose.Schema.Types.ObjectId, required: true },
  // Money of the profile and the questions; the run keeps its own.
  setupRound: { type: Number, default: 0 },
  cost: { type: Number, default: 0 },
  costHeld: { type: Number, default: 0 },
  repeatAt: { type: Date, default: null },
  finishedAt: { type: Date, default: null },
}, { collection: 'ai_visibility_auto_runs', timestamps: true });
schema.index({ status: 1, nextAt: 1 });
schema.index({ status: 1, leaseUntil: 1 });
schema.index({ projectId: 1, createdAt: -1 });
schema.index({ repeatAt: 1 }, { partialFilterExpression: { repeatAt: { $type: 'date' } } });

export default mongoose.models.AiVisibilityAutoRun || mongoose.model('AiVisibilityAutoRun', schema);
