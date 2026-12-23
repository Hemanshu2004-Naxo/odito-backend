import mongoose from 'mongoose';

/**
 * One AI SEO agent run: Claude working through the Phase 3 tools for one project, as a background task in this Node
 * process (agent/service/agentRunner.js). _id is the runId the tool context carries (an ObjectId).
 *
 *   queued -> running -> completed | failed | cancelled | limit_reached
 *   queued/running -> interrupted   (lease expired: the process died; recovery never resumes or repeats tool calls)
 *
 * The transcript lives in agent_run_steps (one document per step) so a run never approaches the 16 MB limit.
 * Kept 30 days (the Phase 0 retention decision for transcripts and site content): expiresAt + TTL index.
 */
// blocked: the cost-control precheck found a missing connection (e.g. no Bridge) and stopped the run before any model call.
export const RUN_STATUSES = Object.freeze(['queued', 'running', 'completed', 'failed', 'cancelled', 'limit_reached', 'interrupted', 'blocked']);
export const ACTIVE_RUN_STATUSES = Object.freeze(['queued', 'running']);
export const TASK_KINDS = Object.freeze(['fix_issues', 'custom']);
export const RUN_RETENTION_DAYS = 30;
export const runExpiry = (from = new Date()) => new Date(from.getTime() + RUN_RETENTION_DAYS * 24 * 60 * 60 * 1000);

const counters = new mongoose.Schema({
  steps: { type: Number, default: 0 },          // model calls
  toolCalls: { type: Number, default: 0 },      // runTool calls (allowed or refused)
  inputTokens: { type: Number, default: 0 },
  outputTokens: { type: Number, default: 0 },
  cacheReadTokens: { type: Number, default: 0 },
  cacheWriteTokens: { type: Number, default: 0 },
  suggestions: { type: Number, default: 0 },    // suggest_change cards made (the chat's chips follow what the run actually made)
}, { _id: false });

const agentRunSchema = new mongoose.Schema({
  projectId: { type: mongoose.Schema.Types.ObjectId, ref: 'SeoProject', required: true },
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  // The chat this run belongs to: the first run's own _id. A follow-up message is a new run with the same id, and the
  // runner sends the earlier turns (request + final answer) to the model as context. null on runs made before chats
  // existed: such a run is its own chat (read it as conversationId ?? _id).
  conversationId: { type: mongoose.Schema.Types.ObjectId, default: null },
  // Set when the chat was opened from a Weekly Tasks drawer ("Do with AI Agent"); null otherwise. Display/link only:
  // the agent's tools and limits do not change because of it.
  weeklyTaskId: { type: mongoose.Schema.Types.ObjectId, default: null },
  // "Fix with AI" on an author & schema issue (On-Page list): the issue and the pages (with their fix tasks) this chat is
  // about. Written by the server at handoff and copied to follow-ups in the same chat; never taken from a request body.
  // The author_fix_* tools act on these pages only.
  authorFix: {
    type: new mongoose.Schema({
      issueCode: { type: String, maxlength: 64, required: true },
      // schema type issue: the check of all affected pages (author_schema_fix SchemaTypeCheck); then `pages` is empty
      checkId: { type: mongoose.Schema.Types.ObjectId, default: null },
      pages: { type: [new mongoose.Schema({ url: { type: String, maxlength: 2048, required: true }, taskId: { type: mongoose.Schema.Types.ObjectId, required: true } }, { _id: false })], default: [] },
    }, { _id: false }),
    default: null,
  },
  // Where the run was started when that was not the dashboard. Set by the server (pluginFixService), never from a dashboard
  // request body, and only on the chat's FIRST run: follow-ups are the owner's own messages in Odito.
  //   installationId  the authenticated WordPress plugin installation
  //   wpUser          who clicked, as the plugin reported it: INFORMATION ONLY, never used for permissions
  //   issueCode, urlKey  what was asked (urlKey = utils/siteHost pageUrlKey; null = every affected page): the duplicate guard
  //   pageUrl         the crawled URL of the first page; totalPages: pages with the issue at that moment
  //   recheck         the page check started after a change was applied (pluginFixRecheck.js)
  origin: {
    type: new mongoose.Schema({
      source: { type: String, enum: ['wordpress_plugin'], required: true },
      installationId: { type: mongoose.Schema.Types.ObjectId, default: null },
      wpUser: { type: new mongoose.Schema({ id: { type: Number, default: null }, name: { type: String, default: null, maxlength: 100 } }, { _id: false }), default: null },
      issueCode: { type: String, default: null, maxlength: 64 },
      urlKey: { type: String, default: null, maxlength: 2048 },
      pageUrl: { type: String, default: null, maxlength: 2048 },
      totalPages: { type: Number, default: null },
      recheck: { type: new mongoose.Schema({ state: { type: String, enum: ['started', 'skipped'] }, pageUrl: { type: String, default: null }, at: { type: Date, default: null } }, { _id: false }), default: null },
    }, { _id: false }),
    default: null,
  },
  task: {
    kind: { type: String, enum: TASK_KINDS, required: true },
    text: { type: String, default: null, maxlength: 2000 },     // the user's own text (custom) or the server-built task
    maxProposals: { type: Number, default: null },
  },
  status: { type: String, enum: RUN_STATUSES, default: 'queued', required: true },
  stopReason: { type: String, default: null, maxlength: 64 },  // end_turn | max_tokens | refusal | max_steps | ... | cancelled
  model: { type: String, default: null, maxlength: 100 },
  // Cost controls (agent/costControls.js): simple | standard | complex, and the plan the run used (model, thinking,
  // max_tokens, step cap, tool list). null on runs made before cost controls, or with them turned off.
  taskType: { type: String, default: null, maxlength: 20 },
  costPlan: { type: mongoose.Schema.Types.Mixed, default: null },
  promptVersion: { type: String, default: null, maxlength: 40 },
  limits: { type: mongoose.Schema.Types.Mixed, default: null }, // snapshot of the limits this run started with
  counters: { type: counters, default: () => ({}) },
  costEstimate: {
    usd: { type: Number, default: 0 },
    pricingKnown: { type: Boolean, default: true },
  },
  finalSummary: { type: String, default: null, maxlength: 8000 },
  proposalIds: { type: [mongoose.Schema.Types.ObjectId], default: [] },
  draftIds: { type: [mongoose.Schema.Types.ObjectId], default: [] },
  error: {
    code: { type: String, default: null, maxlength: 64 },
    message: { type: String, default: null, maxlength: 500 },
  },
  lease: {
    holder: { type: String, default: null, maxlength: 200 },
    until: { type: Date, default: null },
  },
  cancelRequested: { type: Boolean, default: false },
  startedAt: { type: Date, default: null },
  finishedAt: { type: Date, default: null },
  expiresAt: { type: Date, required: true, default: () => runExpiry() },
}, { collection: 'agent_runs', timestamps: true, versionKey: false });

agentRunSchema.index({ projectId: 1, createdAt: -1 });
agentRunSchema.index({ projectId: 1, status: 1 });
agentRunSchema.index({ projectId: 1, conversationId: 1, createdAt: 1 });
agentRunSchema.index({ status: 1, 'lease.until': 1 });
agentRunSchema.index({ userId: 1, createdAt: -1 });
agentRunSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0, name: 'retention' });

const AgentRun = mongoose.models.AgentRun || mongoose.model('AgentRun', agentRunSchema);
export default AgentRun;
