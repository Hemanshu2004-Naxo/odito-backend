import mongoose from 'mongoose';
import { WEEKLY_TASK_STATUSES, TASK_TYPES, assertTransition } from './weeklyTaskStatus.js';

/**
 * One task of one weekly plan (collection weekly_tasks). The evidence is frozen at detection: it is what the rule saw,
 * with each source and its timestamp, and it is the ONLY input the explanation text may use.
 *
 * Status changes go through WeeklyTask.transition(): one atomic findOneAndUpdate whose filter names the task, its
 * project AND the expected current status, so two requests racing on one task cannot both move it.
 */
const targetSchema = new mongoose.Schema({
  kind: { type: String, enum: ['page', 'keyword', 'site', 'gbp_location', 'image', 'review'], required: true },
  url: { type: String, default: null },        // page url; image src for kind 'image'
  pageUrl: { type: String, default: null },    // kind 'image': the page the crawl saw the image on
  keyword: { type: String, default: null },
  refId: { type: String, default: null },
}, { _id: false });

const changeLinkSchema = new mongoose.Schema({
  changeId: { type: mongoose.Schema.Types.ObjectId, required: true },
  targetUrl: { type: String, default: null },
  tool: { type: String, default: null },        // meta_title | meta_description | image_alt
  source: { type: String, enum: ['drawer', 'agent'], default: 'drawer' }, // who proposed it: the drawer, or the AI Agent handoff
  status: { type: String, default: null }, // last mirrored AgentChange status
}, { _id: false });

const weeklyTaskSchema = new mongoose.Schema({
  planId: { type: mongoose.Schema.Types.ObjectId, ref: 'WeeklyPlan', required: true },
  projectId: { type: mongoose.Schema.Types.ObjectId, ref: 'SeoProject', required: true },
  weekKey: { type: String, required: true },
  catalogId: { type: String, required: true },          // e.g. AUTO-TITLE, DIY-GBP-POST
  type: { type: String, enum: TASK_TYPES, required: true },
  dedupeKey: { type: String, required: true },          // catalogId + normalised target(s)
  status: { type: String, enum: WEEKLY_TASK_STATUSES, default: 'suggested', required: true },
  statusChangedAt: { type: Date, default: null },
  targets: { type: [targetSchema], default: [] },
  evidence: { type: mongoose.Schema.Types.Mixed, default: null },
  // The values Odito suggests per target (auto tasks): { [url]: { value, source } }. Never invented by a model in Step 1.
  suggestions: { type: mongoose.Schema.Types.Mixed, default: null },
  score: {
    impact: Number, effort: Number, ease: Number, freshness: Number, total: Number,
    borderline: { type: Boolean, default: false }, llmRank: { type: Number, default: null },
  },
  explanation: {
    title: { type: String, default: null },
    why: { type: String, default: null },
    steps: { type: [String], default: [] },
    source: { type: String, enum: ['template', 'llm'], default: 'template' },
    promptVersion: { type: String, default: null },
  },
  // True when an auto task is shown as DIY because the site cannot be written (no WordPress / Bridge).
  manualFallback: { type: Boolean, default: false },
  fix: {
    channel: { type: String, enum: ['agent_change', 'typed_fix', 'none'], default: 'none' },
    changes: { type: [changeLinkSchema], default: [] },
    connectionId: { type: mongoose.Schema.Types.ObjectId, default: null },
    // The site's platform: 'wordpress' (Odito SEO Bridge) or 'wix' (Wix connection); null = not known (read as WordPress).
    platform: { type: String, enum: ['wordpress', 'wix', null], default: null },
  },
  verification: {
    method: { type: String, default: null },
    status: { type: String, enum: ['pending', 'verified', 'not_fixed', 'unverifiable', 'too_early', null], default: null },
    checkedAt: { type: Date, default: null },
    reasons: { type: [String], default: [] },
    baseline: { type: mongoose.Schema.Types.Mixed, default: null },
    observed: { type: mongoose.Schema.Types.Mixed, default: null },
    outcome: { text: { type: String, default: null }, metrics: { type: [mongoose.Schema.Types.Mixed], default: [] } },
  },
  // AI Agent handoff: the conversation working on this task. Changes the agent proposes there for THIS task's targets
  // are linked into fix.changes (source 'agent'); anything else stays a normal agent proposal.
  agent: {
    conversationId: { type: mongoose.Schema.Types.ObjectId, default: null },
    runIds: { type: [mongoose.Schema.Types.ObjectId], default: [] },
    startedAt: { type: Date, default: null },
  },
  carriedFrom: { type: mongoose.Schema.Types.ObjectId, default: null },
  carriedTo: { type: mongoose.Schema.Types.ObjectId, default: null },
  batch: { index: { type: Number, default: null }, of: { type: Number, default: null } }, // "(1 of 2)" when a type is split
  carryCount: { type: Number, default: 0 },
  snoozedUntil: { type: Date, default: null },
  skip: { at: { type: Date, default: null }, by: { type: mongoose.Schema.Types.ObjectId, default: null }, reason: { type: String, default: null } },
  cooldownUntil: { type: Date, default: null },
  userMarkedDoneAt: { type: Date, default: null },
  lastError: { code: { type: String, default: null }, message: { type: String, default: null } },
}, { collection: 'weekly_tasks', timestamps: true, minimize: false });

weeklyTaskSchema.index({ planId: 1, status: 1 });
weeklyTaskSchema.index({ projectId: 1, dedupeKey: 1, createdAt: -1 });
weeklyTaskSchema.index({ projectId: 1, status: 1, cooldownUntil: 1 });
weeklyTaskSchema.index({ 'fix.changes.changeId': 1 });
weeklyTaskSchema.index({ projectId: 1, 'agent.conversationId': 1 }, { partialFilterExpression: { 'agent.conversationId': { $type: 'objectId' } } });

/**
 * The only way a task's status moves. Returns the updated task, or null when it was not in `from` any more (lost race).
 * @param {{ id, projectId, type, from: string, to: string, now?: Date, set?: object }} p
 */
weeklyTaskSchema.statics.transition = async function transition({ id, projectId, type, from, to, now = new Date(), set = {} }) {
  assertTransition(type, from, to);
  return this.findOneAndUpdate(
    { _id: id, projectId, status: from },
    { $set: { ...set, status: to, statusChangedAt: now } },
    { returnDocument: 'after' },
  );
};

const WeeklyTask = mongoose.models.WeeklyTask || mongoose.model('WeeklyTask', weeklyTaskSchema);
export default WeeklyTask;
