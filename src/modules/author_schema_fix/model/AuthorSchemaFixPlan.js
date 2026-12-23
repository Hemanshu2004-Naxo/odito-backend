import mongoose from 'mongoose';

/**
 * AuthorSchemaFixPlan: one previewed plan for one WordPress post (Author & Schema Auto-Fix).
 *
 *   planning           the preview job is running (fresh single-page crawl + page facts); no plan yet
 *   preview_failed     the preview job failed (job.error says why); start a new preview
 *   previewed          crawl + facts -> rule engine -> validator; can be applied as is
 *   awaiting_approval  at least one issue needs preview + approve (large heading change, or the plan changed at apply)
 *   approved           approved by a user for exactly `fingerprint`
 *   applying           writes in progress
 *   verifying          written; each issue passed the cache-bypassing reading and waits for the fresh crawl
 *                      (an issue that failed that reading was rolled back on its own)
 *   verified           the fresh crawl shows every applied issue's audit rule passing
 *   partially_verified some issues verified, the others rolled back (automatically or by the user) or failed
 *   needs_review       a change may still be on the site but failed a check: a later check failed (Odito rolls back
 *                      automatically only on the first check), or the automatic rollback met a newer edit. The user decides.
 *   rolled_back        nothing this plan wrote is left on the site
 *   failed             no issue was applied (every write failed)
 *   superseded         replaced by a newer plan: apply found different facts (replannedFrom), or a newer preview
 *
 * `job` is the work running for this plan (preview / apply / reverify / rollback). At most ONE job runs per task
 * (partial unique index); a job still "running" after JOB_STALE_MS is treated as interrupted (server restart).
 *
 * The plan is what will be written (validated typed ops per issue); `fingerprint` binds an approval to it.
 * Never holds credentials, page content or the Haiku dry-run log.
 */
export const PLAN_STATUSES = Object.freeze([
  'planning', 'preview_failed', 'previewed', 'awaiting_approval', 'approved', 'applying',
  'verifying', 'verified', 'partially_verified', 'needs_review', 'rolled_back', 'failed', 'superseded',
]);
/** Plans whose writes may still be on the site (reverify / rollback act on these). */
export const POST_APPLY_STATUSES = Object.freeze(['verifying', 'verified', 'partially_verified', 'needs_review', 'rolled_back']);
export const JOB_KINDS = Object.freeze(['preview', 'apply', 'reverify', 'rollback']);
// preview and reverify wait up to 4 minutes for the crawl, plus the page reads; 10 minutes means the process died.
export const JOB_STALE_MS = 10 * 60 * 1000;

const planSchema = new mongoose.Schema({
  projectId: { type: mongoose.Schema.Types.ObjectId, required: true, index: true },
  connectionId: { type: mongoose.Schema.Types.ObjectId, required: true },
  taskId: { type: mongoose.Schema.Types.ObjectId, required: true }, // indexed below (taskId + createdAt; one running job)
  postId: { type: Number, required: true },
  // the task's page while planning; the resolved WordPress permalink once the plan is built
  pageUrl: { type: String, default: null },
  status: { type: String, enum: PLAN_STATUSES, default: 'previewed', index: true },
  // null only while planning / after a failed preview
  fingerprint: { type: String, default: null },
  // the issues the fresh crawl reported for this page (what the engine planned for)
  auditIssues: { type: [mongoose.Schema.Types.Mixed], default: [] },
  // validated plan: [{key, rule_id, status, reasons, notes, ops, validation, approval?}]
  issues: { type: [mongoose.Schema.Types.Mixed], default: [] },
  facts: {
    collectedAt: { type: String, default: null },
    bridgeVersion: { type: String, default: null },
    contentHash: { type: String, default: null },
    seoPlugin: { type: String, default: null },
    builder: { type: String, default: null },
    // the post's own headings, in order ({ level, text }), for the dashboard's before/after outline
    outline: { type: [mongoose.Schema.Types.Mixed], default: [] },
    // the page's JSON-LD graph as read at preview (display only: current vs recommended schema); null when too large
    graph: { type: [mongoose.Schema.Types.Mixed], default: undefined },
  },
  crawl: {
    runId: { type: String, default: null },
    completedAt: { type: Date, default: null },
    // 'stored': the preview used the last audit's copy and open issues (no new crawl); 'fresh': a single-page crawl ran
    source: { type: String, enum: ['stored', 'fresh', null], default: null },
  },
  approval: {
    required: { type: Boolean, default: false },
    reasons: { type: [String], default: [] },
    approvedBy: { type: mongoose.Schema.Types.ObjectId, default: null },
    // the exact version the user approved: apply refuses any plan whose fingerprint is not this one
    fingerprint: { type: String, default: null },
    approvedAt: { type: Date, default: null },
  },
  replannedFrom: { type: mongoose.Schema.Types.ObjectId, default: null },
  // one row per issue apply tried: its fix record, where it stands and a customer-safe message.
  // autoRolledBack = Odito removed it because verification failed (not the user).
  results: {
    type: [new mongoose.Schema({
      issueKey: String, recordId: mongoose.Schema.Types.ObjectId, status: String, message: String, autoRolledBack: { type: Boolean, default: false },
      // 'live_read': confirmed by reading the live page back through the Bridge after the write (no crawl);
      // 'crawl': confirmed by the owner's optional crawl check (audit rules on a fresh crawl)
      checkedBy: { type: String, default: null },
    }, { _id: false })],
    default: [],
  },
  // the last fresh crawl reverify used (URL Verification run). A check that could not decide (the crawl failed, timed
  // out or saw an older copy) counts as an attempt: Odito retries it automatically (nextRetryAt, backoff) up to
  // 3 times, then shows verify_failed to the owner. A decided check resets attempts.
  verification: {
    runId: { type: String, default: null },
    crawledAt: { type: Date, default: null },
    checkedAt: { type: Date, default: null },
    attempts: { type: Number, default: 0 },
    nextRetryAt: { type: Date, default: null },
    lastError: {
      code: { type: String, default: null },
      message: { type: String, default: null },
    },
  },
  job: {
    kind: { type: String, enum: [...JOB_KINDS, null], default: null },
    state: { type: String, enum: ['running', 'done', 'failed', null], default: null },
    startedAt: { type: Date, default: null },
    finishedAt: { type: Date, default: null },
    // customer-safe code + message (+ what to do); internal details go to the server log only
    error: {
      code: { type: String, default: null },
      message: { type: String, default: null },
      action: { type: String, default: null },
    },
  },
  createdBy: { type: mongoose.Schema.Types.ObjectId, default: null },
}, { timestamps: true, collection: 'author_schema_fix_plans' });

// At most one running job (preview / apply / reverify) per task: a second one fails with E11000 -> FIX_BUSY.
planSchema.index({ taskId: 1 }, { name: 'one_running_job_per_task', unique: true, partialFilterExpression: { 'job.state': 'running' } });
// the automatic re-check scheduler's query (plans with a retry due)
planSchema.index({ 'verification.nextRetryAt': 1 }, { partialFilterExpression: { 'verification.nextRetryAt': { $type: 'date' } } });
planSchema.index({ taskId: 1, createdAt: -1 });

const AuthorSchemaFixPlan = mongoose.models.AuthorSchemaFixPlan || mongoose.model('AuthorSchemaFixPlan', planSchema);
export default AuthorSchemaFixPlan;
