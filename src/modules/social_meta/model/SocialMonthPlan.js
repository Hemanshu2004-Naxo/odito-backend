import mongoose from 'mongoose';

/**
 * SocialMonthPlan - calendar v5 stage B (behind SOCIAL_AI_CALENDAR_V5). One document per month plan VERSION per project:
 * the request, the slots code decided (date, local time, format, pillar, platforms, key date) and the 12-or-so short rows the
 * AI planned for them, which the user edits and approves. No post is written here: post details (stage C) come after approval.
 *
 * Kept apart from SocialContentCalendar on purpose: a v4 calendar is never read or changed by v5, so old calendars work exactly as before.
 *
 * Lifecycle:  generating -> review (rows ready for the user) -> approved
 *             generating -> failed (no valid plan after the one repair, or the process died: see CALENDAR_V5_STALE_MS)
 *             any but generating -> superseded (a newer plan for the project was started)
 * Unique {project_id, version}; at most ONE generating plan per project (partial unique index).
 */
export const MONTH_PLAN_STATUSES = ['generating', 'review', 'approved', 'failed', 'superseded'];

const occasionSchema = new mongoose.Schema({
  date: { type: String, required: true },
  name: { type: String, required: true, maxlength: 80 },
  type: { type: String, required: true, maxlength: 20 },
  details: { type: String, default: null, maxlength: 240 },
}, { _id: false });

const similarSchema = new mongoose.Schema({
  otherSlot: { type: Number, default: null },
  otherTopic: { type: String, default: '', maxlength: 200 },
  priorDate: { type: String, default: null },
  score: { type: Number, default: 0 },
}, { _id: false });

const rowSchema = new mongoose.Schema({
  // code
  slot: { type: Number, required: true, min: 0 },
  date: { type: String, required: true },
  weekday: { type: String, required: true },
  postTime: { type: String, required: true },
  timeBasis: { type: String, required: true, default: 'starting_estimate' },
  format: { type: String, required: true },
  pillar: { type: String, default: null, maxlength: 100 },
  platforms: { type: [String], default: [] },
  occasion: { type: occasionSchema, default: null },
  // AI (then the user)
  funnel: { type: String, default: null },
  topic: { type: String, default: '', maxlength: 200 },
  objective: { type: String, default: null },
  primaryKpi: { type: String, default: null },
  hookIdea: { type: String, default: '', maxlength: 200 },
  audienceRef: { type: String, default: null, maxlength: 200 },
  personaId: { type: String, default: null },
  offerRef: { type: String, default: null, maxlength: 80 },
  // checks
  similarTo: { type: [similarSchema], default: [] },
  warnings: { type: [String], default: [] },
  editedAt: { type: Date, default: null },
  editedFields: { type: [String], default: [] },
}, { _id: false });

const socialMonthPlanSchema = new mongoose.Schema({
  project_id: { type: mongoose.Schema.Types.ObjectId, ref: 'SeoProject', required: true, index: true },
  version: { type: Number, required: true, min: 1 },
  status: { type: String, enum: MONTH_PLAN_STATUSES, required: true, default: 'generating' },
  promptVersion: { type: String, default: null },

  request: {
    startDate: { type: String, required: true },
    endDate: { type: String, required: true },
    postsPerWeek: { type: Number, required: true },
    platforms: { type: [String], required: true },
    distributionMode: { type: String, required: true },
    formatMix: { static_post: Number, carousel: Number },
    timezone: { type: String, required: true },
    keyDates: { type: [occasionSchema], default: [] },
    offers: { type: [{ name: { type: String, maxlength: 80 }, details: { type: String, default: null, maxlength: 240 }, validUntil: { type: String, default: null }, _id: false }], default: [] },
  },
  // the profile values the plan was made with (caption languages and compliance limits are used in every stage)
  profile: {
    captionLanguages: { type: [String], default: [] },
    complianceLimits: { type: [String], default: [] },
  },
  strategy: {
    id: { type: mongoose.Schema.Types.ObjectId, ref: 'SocialAIStrategy', required: true },
    version: { type: Number, required: true },
  },

  rows: { type: [rowSchema], default: [] },
  summary: {
    formatCounts: { static_post: Number, carousel: Number },
    pillarDistribution: { type: [{ pillar: String, targetPercent: Number, plannedCount: Number, plannedPercent: Number, _id: false }], default: [] },
    adjacentSameFormat: { type: Number, default: 0 },
    unplacedKeyDates: { type: [occasionSchema], default: [] },
    priorTopicCount: { type: Number, default: 0 },
  },
  warnings: { type: [String], default: [] },

  generation: {
    startedAt: { type: Date, default: null },
    finishedAt: { type: Date, default: null },
    model: { type: String, default: null },
    attempts: { type: Number, default: 0 },
    usage: { inputTokens: { type: Number, default: 0 }, outputTokens: { type: Number, default: 0 } },
    // Odito's own validation messages of each rejected attempt (never a prompt, provider message or key)
    rejected: { type: [{ attempt: Number, messages: [String], _id: false }], default: [] },
    error: { code: { type: String, default: null }, message: { type: String, default: null } },
  },

  approvedAt: { type: Date, default: null },
  approvedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
}, { timestamps: true, collection: 'social_month_plans' });

socialMonthPlanSchema.index({ project_id: 1, version: 1 }, { unique: true, name: 'unique_month_plan_version' });
socialMonthPlanSchema.index({ project_id: 1 }, { unique: true, partialFilterExpression: { status: 'generating' }, name: 'one_generating_month_plan' });

const SocialMonthPlan = mongoose.models.SocialMonthPlan || mongoose.model('SocialMonthPlan', socialMonthPlanSchema);
export default SocialMonthPlan;
