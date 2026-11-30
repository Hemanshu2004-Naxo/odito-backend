import mongoose from 'mongoose';

/**
 * A reply to a Google Business Profile review, DRAFTED by the agent (draft_review_reply). A draft is never posted by the
 * agent: posting stays the existing human route (POST /projects/:projectId/business-profile/reviews/:reviewId/reply),
 * which re-checks the connection, the location and Google's own state before it sends anything.
 *
 *   status  draft      the agent's current suggestion (at most one open draft per review; a new one replaces its text)
 *           posted     a person posted a reply for this review (set by the human flow; not wired yet)
 *           discarded  a person threw the draft away (not wired yet)
 */
export const DRAFT_STATUSES = Object.freeze(['draft', 'posted', 'discarded']);

/**
 * Drafts are kept 30 days after their LAST change (creation, a new revision, posted or discarded): the Phase 0 retention
 * decision for transcripts and site content. expiresAt is reset by every save and every Mongoose update below, so an
 * open draft nobody touches also expires. (A raw driver update that bypasses Mongoose must set expiresAt itself.)
 */
export const REVIEW_REPLY_DRAFT_RETENTION_DAYS = 30;
export const draftExpiry = (from = new Date()) => new Date(from.getTime() + REVIEW_REPLY_DRAFT_RETENTION_DAYS * 24 * 60 * 60 * 1000);

const reviewReplyDraftSchema = new mongoose.Schema({
  projectId: { type: mongoose.Schema.Types.ObjectId, ref: 'SeoProject', required: true },
  reviewId: { type: mongoose.Schema.Types.ObjectId, ref: 'BusinessProfileReview', required: true },
  googleReviewId: { type: String, required: true, maxlength: 300 }, // the id the human reply route takes
  locationId: { type: String, default: null, maxlength: 200 },
  text: { type: String, required: true, maxlength: 4096 },
  reason: { type: String, default: null, maxlength: 500 },
  runId: { type: mongoose.Schema.Types.ObjectId, default: null },
  createdBy: {
    kind: { type: String, enum: ['agent', 'system', 'test'], required: true },
    model: { type: String, default: null },
  },
  status: { type: String, enum: DRAFT_STATUSES, default: 'draft', required: true },
  revisions: { type: Number, default: 0 }, // how many times the open draft's text was replaced
  // Set by the human flow (Phase 5): the reply route marks a draft posted; the discard route marks it discarded.
  postedAt: { type: Date, default: null },
  postedBy: { type: mongoose.Schema.Types.ObjectId, default: null },
  discardedAt: { type: Date, default: null },
  discardedBy: { type: mongoose.Schema.Types.ObjectId, default: null },
  expiresAt: { type: Date, required: true, default: () => draftExpiry() }, // TTL: 30 days after the last change
}, { collection: 'agent_review_reply_drafts', timestamps: true, versionKey: false });

// Every change moves the expiry to 30 days from now.
reviewReplyDraftSchema.pre('save', function setExpiryOnSave(next) {
  this.expiresAt = draftExpiry();
  next();
});
for (const op of ['findOneAndUpdate', 'updateOne', 'updateMany', 'replaceOne']) {
  reviewReplyDraftSchema.pre(op, function setExpiryOnUpdate(next) {
    const update = this.getUpdate() || {};
    if (op === 'replaceOne') update.expiresAt = draftExpiry();
    else update.$set = { ...(update.$set || {}), expiresAt: draftExpiry() };
    this.setUpdate(update);
    next();
  });
}

reviewReplyDraftSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0, name: 'retention' });

// One OPEN draft per review (posted/discarded drafts are kept as history).
reviewReplyDraftSchema.index({ projectId: 1, reviewId: 1 }, { unique: true, partialFilterExpression: { status: 'draft' }, name: 'one_open_draft_per_review' });
reviewReplyDraftSchema.index({ projectId: 1, status: 1, updatedAt: -1 });

const ReviewReplyDraft = mongoose.models.ReviewReplyDraft || mongoose.model('ReviewReplyDraft', reviewReplyDraftSchema);
export default ReviewReplyDraft;
