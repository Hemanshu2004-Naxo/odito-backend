import mongoose from 'mongoose';

/**
 * AgentChange: the ONE record of every write the AI SEO agent proposes for a customer site.
 *
 * It carries the whole life of one change: what was proposed and by whom, the exact value read from the site
 * before, the value to write, who approved exactly that (by fingerprint), who executed it and what the site
 * stored afterwards, the verification, and the undo. Nothing is ever written to a site without a stored,
 * unused, unexpired approval on this record (see agent/service/changeService.js).
 *
 * Status changes happen ONLY through AgentChange.transition(): one atomic findOneAndUpdate whose filter names
 * the project AND the expected current status(es). Two requests racing for the same change cannot both
 * approve, execute or undo it; the loser gets null and nothing is changed.
 *
 *   proposed ──► approved ──► executing ──► verified ─┐
 *      │            │              ├──► executed ───┤──► rolling_back ──► rolled_back      (executed ──► verified: a re-check found it live)
 *      │            │              ├──► failed      │          ├──► rollback_conflict   (live value != what we wrote; nothing written)
 *      │            │              └──► apply_uncertain ──► verified | executed | failed   (decided by re-reading, never by re-writing)
 *      │            └──► expired                    └──────────└──► executed | verified   (definite undo failure: retryable)
 *      ├──► rejected
 *      └──► expired
 *
 * Reapply (a person puts an undone change back): rolled_back ──► executing ──► verified | executed | apply_uncertain,
 * or back to rolled_back (with reapply.error) when nothing was written: the page was edited after the undo, the site
 * refused, or it could not be read. While a reapply is in flight `reapply.inFlight` is true, so crash recovery returns a
 * not-written reapply to rolled_back (not failed).
 */

export const CHANGE_STATUSES = Object.freeze([
  'proposed', 'approved', 'rejected', 'expired',
  'executing', 'executed', 'verified', 'failed', 'apply_uncertain',
  'rolling_back', 'rolled_back', 'rollback_conflict',
]);

/** Every allowed transition. Anything not listed is refused before the database is touched. */
export const TRANSITIONS = Object.freeze({
  proposed: Object.freeze(['approved', 'rejected', 'expired']),
  approved: Object.freeze(['executing', 'expired']),
  executing: Object.freeze(['verified', 'executed', 'failed', 'apply_uncertain', 'rolled_back']),
  apply_uncertain: Object.freeze(['verified', 'executed', 'failed', 'rolled_back']),
  executed: Object.freeze(['rolling_back', 'verified']), // -> verified: a re-check found the change live (changeService.recheckLive)
  verified: Object.freeze(['rolling_back']),
  rolling_back: Object.freeze(['rolled_back', 'rollback_conflict', 'executed', 'verified']),
  rejected: Object.freeze([]),
  expired: Object.freeze([]),
  failed: Object.freeze([]),
  rolled_back: Object.freeze(['executing']), // reapply only (changeService.reapply)
  rollback_conflict: Object.freeze([]),
});

/** A change is "open" while it can still be approved or executed: an identical proposal is returned, not duplicated. */
export const OPEN_STATUSES = Object.freeze(['proposed', 'approved']);
/** A lease (crash recovery) is held only while a write or an undo is in flight. */
export const LEASED_STATUSES = Object.freeze(['executing', 'rolling_back']);

export const CHANGE_TOOLS = Object.freeze(['meta_title', 'meta_description', 'canonical', 'faq_schema', 'image_alt', 'wix_homepage_seo', 'wix_page_seo', 'breadcrumb_schema', 'organization_schema']);
/** Who may propose a change. 'user': a person edited the value in Odito (e.g. the Wix homepage SEO editor). */
export const PROPOSER_KINDS = Object.freeze(['agent', 'system', 'test', 'user']);

export class TransitionError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'TransitionError';
    this.code = code;
    this.details = details;
  }
}

const errorSchema = new mongoose.Schema({
  code: { type: String, default: null },
  message: { type: String, default: null },
}, { _id: false });

const historySchema = new mongoose.Schema({
  status: { type: String, enum: CHANGE_STATUSES, required: true },
  at: { type: Date, required: true },
  by: { type: mongoose.Schema.Types.ObjectId, default: null },
  code: { type: String, default: null },
}, { _id: false });

const agentChangeSchema = new mongoose.Schema({
  projectId: { type: mongoose.Schema.Types.ObjectId, ref: 'SeoProject', required: true, index: true },
  runId: { type: mongoose.Schema.Types.ObjectId, default: null },
  tool: { type: String, enum: CHANGE_TOOLS, required: true },
  target: {
    type: { type: String, enum: ['post', 'page', 'attachment', 'site'], required: true },  // 'site': a site-wide setting (breadcrumb_schema, organization_schema)
    id: { type: mongoose.Schema.Types.Mixed, required: true },   // WordPress post / attachment id, or Wix page (item) id
    url: { type: String, required: true },                      // page URL (or image src for an attachment)
    field: { type: String, required: true },                    // title | meta_description | canonical | faq_schema | alt | seo_tags
    file: { type: String, default: null },                      // attachment file path the conditional alt write must match
  },
  before: { type: mongoose.Schema.Types.Mixed, default: null },        // exact live value read when the change was proposed
  after: { type: mongoose.Schema.Types.Mixed, default: null },         // value to write
  afterObserved: { type: mongoose.Schema.Types.Mixed, default: null }, // what the site actually stored (read back); undo compares against this
  fingerprint: { type: String, required: true },
  // = fingerprint while the change is open (proposed/approved), null afterwards. Unique per project (partial index),
  // so an identical open proposal is a database guarantee, not a race.
  openKey: { type: String, default: null },
  status: { type: String, enum: CHANGE_STATUSES, default: 'proposed', required: true },

  proposedBy: {
    kind: { type: String, enum: PROPOSER_KINDS, required: true },
    model: { type: String, default: null },
    runId: { type: mongoose.Schema.Types.ObjectId, default: null },
  },
  expiresAt: { type: Date, default: null }, // when an unapproved proposal goes stale
  // Why the proposer suggests this change (shown to the person approving it). Not part of the fingerprint.
  reason: { type: String, default: null, maxlength: 500 },
  // Set by the proposer when a person must read the content itself before approving (e.g. medical FAQ answers).
  review: {
    humanRequired: { type: Boolean, default: false },
    note: { type: String, default: null, maxlength: 200 },
  },

  approval: {
    userId: { type: mongoose.Schema.Types.ObjectId, default: null },
    at: { type: Date, default: null },
    expiresAt: { type: Date, default: null },
    fingerprint: { type: String, default: null }, // the exact proposal approved
    usedAt: { type: Date, default: null },        // set in the same atomic update that starts execution: one use only
  },
  // Set when it was approved or rejected by an administrator in WordPress (external_integration/service/pluginFixDecision.js).
  // approval.userId / rejectedBy is then the project's owner, whose site it is; this says who really clicked. null: in Odito.
  decidedVia: {
    type: new mongoose.Schema({
      source: { type: String, enum: ['wordpress'], required: true },
      wpUser: { type: new mongoose.Schema({ id: { type: Number, default: null }, name: { type: String, default: null, maxlength: 100 } }, { _id: false }), default: null },
    }, { _id: false }),
    default: null,
  },
  rejectedBy: { type: mongoose.Schema.Types.ObjectId, default: null },
  rejectedAt: { type: Date, default: null },

  executedBy: { type: mongoose.Schema.Types.ObjectId, default: null },
  executedAt: { type: Date, default: null },
  // Written BEFORE a request leaves, so a crash leaves evidence: in_flight -> landed | not_written | unknown.
  writeState: { type: String, enum: ['pending', 'in_flight', 'landed', 'not_written', 'unknown'], default: 'pending' },
  writeMode: { type: String, enum: [null, 'conditional', 'read_then_write'], default: null },
  // WordPress only: how the newest write was sent.
  delivery: { transport: { type: String, enum: [null, 'plugin', 'application_password'], default: null } },
  verification: {
    ok: { type: Boolean, default: null },
    at: { type: Date, default: null },
    observed: { type: mongoose.Schema.Types.Mixed, default: null },
    // What the PUBLIC page showed (writers with verifyLive, e.g. Wix): { ok, state: live|pending|mismatch|unreadable|draft_only, observed, attempts, at }
    live: { type: mongoose.Schema.Types.Mixed, default: null },
  },
  rollback: {
    by: { type: mongoose.Schema.Types.ObjectId, default: null },
    at: { type: Date, default: null },
    ok: { type: Boolean, default: null },
    restoredValue: { type: mongoose.Schema.Types.Mixed, default: null },
    live: { type: mongoose.Schema.Types.Mixed, default: null }, // public page after the undo (verifyLive writers)
    error: { type: errorSchema, default: null },
  },
  // A person putting an undone change back (changeService.reapply). count = successful reapplies.
  reapply: {
    by: { type: mongoose.Schema.Types.ObjectId, default: null },
    at: { type: Date, default: null },
    inFlight: { type: Boolean, default: false },
    count: { type: Number, default: 0 },
    error: { type: errorSchema, default: null },
  },
  error: { type: errorSchema, default: null },
  bridgeVersion: { type: String, default: null },

  // Held while executing / rolling_back. A lease that runs out means the process died mid-write: recovery re-reads.
  lease: {
    holder: { type: String, default: null },
    until: { type: Date, default: null },
  },
  // Every status change, appended in the same atomic update: who moved it where, and why (code).
  history: { type: [historySchema], default: [] },
}, { timestamps: true, collection: 'agent_changes', minimize: false });

agentChangeSchema.index({ projectId: 1, status: 1, createdAt: -1 });
agentChangeSchema.index({ projectId: 1, 'target.type': 1, 'target.id': 1, 'target.field': 1 });
agentChangeSchema.index({ fingerprint: 1 });
agentChangeSchema.index({ projectId: 1, openKey: 1 }, { unique: true, partialFilterExpression: { openKey: { $type: 'string' } }, name: 'one_open_change_per_fingerprint' });
agentChangeSchema.index({ status: 1, expiresAt: 1 }, { name: 'expiry_sweep' });
agentChangeSchema.index({ status: 1, 'approval.expiresAt': 1 }, { name: 'approval_expiry_sweep' });
agentChangeSchema.index({ status: 1, 'lease.until': 1 }, { name: 'stale_lease_sweep' });

/** Throws INVALID_TRANSITION unless `to` is allowed from EVERY status in `from`. Pure: no database access. */
export function assertTransitionAllowed(from, to) {
  const list = Array.isArray(from) ? from : [from];
  if (!list.length) throw new TransitionError('INVALID_TRANSITION', 'A transition needs at least one expected current status.');
  if (!CHANGE_STATUSES.includes(to)) throw new TransitionError('INVALID_TRANSITION', `Unknown status: ${to}`, { to });
  for (const status of list) {
    if (!TRANSITIONS[status]) throw new TransitionError('INVALID_TRANSITION', `Unknown status: ${status}`, { from: status });
    if (!TRANSITIONS[status].includes(to)) {
      throw new TransitionError('INVALID_TRANSITION', `A change cannot go from ${status} to ${to}.`, { from: status, to });
    }
  }
  return list;
}

/**
 * The only way a change's status moves. One atomic findOneAndUpdate: matches the change, its project AND an
 * expected current status, so concurrent callers cannot both succeed. Leaving an open status clears openKey
 * (an identical change can be proposed again); leaving a leased status clears the lease. Appends to history.
 *
 * @param {{ id, projectId, from: string|string[], to: string, set?: object, filter?: object, by?: any, code?: string|null }} args
 *   filter: extra conditions (e.g. approval not used, not expired); set: other fields to set in the same update.
 * @returns {Promise<object|null>} the updated document, or null when the change is not (or no longer) in an expected status
 */
agentChangeSchema.statics.transition = async function transition({ id, projectId, from, to, set = {}, filter = {}, by = null, code = null, now = new Date() }) {
  const expected = assertTransitionAllowed(from, to);
  if (!id || !projectId) throw new TransitionError('INVALID_TRANSITION', 'A transition needs the change id and its project.');
  const $set = { ...set, status: to };
  if (!OPEN_STATUSES.includes(to)) $set.openKey = null;
  if (!LEASED_STATUSES.includes(to) && !('lease.until' in set)) { $set['lease.holder'] = null; $set['lease.until'] = null; }
  return this.findOneAndUpdate(
    { ...filter, _id: id, projectId, status: { $in: expected } },
    { $set, $push: { history: { status: to, at: now, by, code } } },
    { returnDocument: 'after' },
  );
};

const AgentChange = mongoose.models.AgentChange || mongoose.model('AgentChange', agentChangeSchema);
export default AgentChange;
