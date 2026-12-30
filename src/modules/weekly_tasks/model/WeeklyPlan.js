import mongoose from 'mongoose';

/**
 * One week's plan for one project (collection weekly_plans). The unique (projectId, weekKey) index IS the generation
 * lock: inserting the plan in status "generating" claims the week; a second insert gets a duplicate-key error.
 * weekKey is the ISO week in the project's timezone ("2026-W49"); periodStart/periodEnd are the UTC instants of that
 * local week (Monday 00:00 to next Monday 00:00).
 */
export const PLAN_STATUSES = Object.freeze(['generating', 'ready', 'failed']);

const freshnessPart = new mongoose.Schema({
  at: { type: Date, default: null },        // newest data time of the source (null = no data)
  ageDays: { type: Number, default: null },
  used: { type: Boolean, default: false },  // false = too old or missing: the rules on it did not run
}, { _id: false });

const weeklyPlanSchema = new mongoose.Schema({
  projectId: { type: mongoose.Schema.Types.ObjectId, ref: 'SeoProject', required: true },
  weekKey: { type: String, required: true, match: /^\d{4}-W\d{2}$/ },
  timezone: { type: String, required: true },
  periodStart: { type: Date, required: true },
  periodEnd: { type: Date, required: true },
  status: { type: String, enum: PLAN_STATUSES, default: 'generating', required: true },
  trigger: { type: String, enum: ['manual', 'scheduled', 'audit', 'test'], required: true },
  triggeredBy: { type: mongoose.Schema.Types.ObjectId, default: null },
  lease: { holder: { type: String, default: null }, until: { type: Date, default: null } },
  attempts: { type: Number, default: 1 },
  failure: { code: { type: String, default: null }, message: { type: String, default: null } },
  generatorVersion: { type: String, default: null },
  rulesVersion: { type: String, default: null },
  freshness: {
    crawl: { type: freshnessPart, default: () => ({}) },
    gbpPosts: { type: freshnessPart, default: () => ({}) },
    ranks: { type: freshnessPart, default: () => ({}) },
  },
  notes: { type: [new mongoose.Schema({ code: String, text: String }, { _id: false })], default: [] },
  taskIds: { type: [mongoose.Schema.Types.ObjectId], default: [] },
  counts: {
    total: { type: Number, default: 0 }, auto: { type: Number, default: 0 }, diy: { type: Number, default: 0 },
    dev: { type: Number, default: 0 }, carried: { type: Number, default: 0 }, candidates: { type: Number, default: 0 },
  },
  verifiedPrevious: { planId: { type: mongoose.Schema.Types.ObjectId, default: null }, checked: { type: Number, default: 0 } },
  cost: { dataforseoUsd: { type: Number, default: 0 } }, // rank rescan cost (later step); 0 until then
  llm: { calls: { type: Number, default: 0 }, inputTokens: { type: Number, default: 0 }, outputTokens: { type: Number, default: 0 }, fallbacks: { type: Number, default: 0 } },
  notification: { socketAt: { type: Date, default: null }, emailAt: { type: Date, default: null }, seenAt: { type: Date, default: null } },
  generatedAt: { type: Date, default: null },
  // Narrated video of this week's tasks (service/weeklyVideo.js). fingerprint = the task list it was made from, so the
  // board can say "tasks changed since this video" without re-rendering on every view.
  video: {
    status: { type: String, enum: ['PENDING', 'PROCESSING', 'RENDERED', 'FAILED', null], default: null },
    jobId: { type: mongoose.Schema.Types.ObjectId, default: null },
    videoUrl: { type: String, default: null },
    fingerprint: { type: String, default: null },
    durationSeconds: { type: Number, default: null },
    requestedAt: { type: Date, default: null },
    generatedAt: { type: Date, default: null },
    error: { type: String, default: null },
  },
}, { collection: 'weekly_plans', timestamps: true, minimize: false });

weeklyPlanSchema.index({ projectId: 1, weekKey: 1 }, { unique: true, name: 'one_plan_per_project_week' });
weeklyPlanSchema.index({ projectId: 1, periodStart: -1 });
weeklyPlanSchema.index({ status: 1, 'lease.until': 1 });

const WeeklyPlan = mongoose.models.WeeklyPlan || mongoose.model('WeeklyPlan', weeklyPlanSchema);
export default WeeklyPlan;
