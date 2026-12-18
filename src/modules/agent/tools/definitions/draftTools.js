/**
 * The v1 DRAFT tool: draft_review_reply. It stores a suggested reply to one Google Business Profile review as a
 * ReviewReplyDraft and NEVER posts it. Posting stays the existing human route, which re-checks the connection, the
 * location and Google's own state. This module deliberately imports nothing that can talk to Google: no review service,
 * no Google client, no connection with tokens.
 *
 * Checks, in order (after runTool's own):
 *   1. the reply text follows the same rules as the human reply route (trimmed, not empty, no control characters,
 *      at most 4096 UTF-8 bytes; businessProfileController.validateReplyText / MAX_REPLY_BYTES)
 *   2. the project has a selected Business Profile location
 *   3. the review is one of THIS project's reviews, for THAT location, and not deleted       else TARGET_NOT_FOUND
 *   4. the review has no reply yet (Odito's synced copy)                                     else ALREADY_REPLIED
 *   5. store (or replace the text of) the single open draft for the review
 */
import mongoose from 'mongoose';
import { refusal } from '../refusal.js';

// Same rules as the human reply route (a test keeps MAX_REPLY_BYTES equal to the service's).
export const MAX_REPLY_BYTES = 4096;
// eslint-disable-next-line no-control-regex
const REPLY_CONTROL_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;

/** The human route's reply-text rules. @returns {{text: string}|{error: string}} */
export function validateReplyText(raw) {
  if (typeof raw !== 'string') return { error: 'Reply text is required.' };
  const text = raw.replace(/\r\n?/g, '\n').trim();
  if (!text) return { error: 'Reply cannot be empty.' };
  if (REPLY_CONTROL_CHARS.test(text)) return { error: 'Reply contains unsupported characters.' };
  if (Buffer.byteLength(text, 'utf8') > MAX_REPLY_BYTES) return { error: `Reply is too long (over ${MAX_REPLY_BYTES} bytes). Please shorten it.` };
  return { text };
}

const oid = (id) => new mongoose.Types.ObjectId(String(id));
const hasReply = (review) => !!(review?.reply && typeof review.reply.comment === 'string' && review.reply.comment.trim());

export const defaultDraftDeps = Object.freeze({
  /** The selected location of the user's active Business Profile connection (the id only; no tokens are read). */
  async businessLocationId(userId, projectId) {
    const { default: GoogleConnection } = await import('../../../app_user/model/GoogleConnection.js');
    const c = await GoogleConnection.findOne({ user_id: userId, project_id: projectId, purpose: 'business_profile', status: 'active' }, { business_location_id: 1 }).lean();
    return c?.business_location_id || null;
  },
  async findReview({ projectId, reviewId }) {
    const { default: Review } = await import('../../../app_user/model/BusinessProfileReview.js');
    return Review.findOne(
      { _id: oid(reviewId), project_id: oid(projectId) },
      { google_review_id: 1, business_location_id: 1, is_deleted: 1, reply: 1, star_rating: 1 },
    ).lean();
  },
  /** Creates the open draft, or replaces its text when one already exists. @returns {{draft, created}} */
  async saveDraft({ projectId, review, text, reason, runId }) {
    const { default: ReviewReplyDraft } = await import('../../model/ReviewReplyDraft.js');
    const filter = { projectId: oid(projectId), reviewId: review._id, status: 'draft' };
    const fields = { text, reason, runId: runId ? oid(runId) : null, googleReviewId: review.google_review_id, locationId: review.business_location_id ?? null };
    try {
      const created = await ReviewReplyDraft.create({ ...filter, ...fields, createdBy: { kind: 'agent', model: null } });
      return { draft: created.toObject(), created: true };
    } catch (error) {
      if (error?.code !== 11000) throw error;
      const draft = await ReviewReplyDraft.findOneAndUpdate(filter, { $set: fields, $inc: { revisions: 1 } }, { returnDocument: 'after' }).lean();
      if (!draft) throw error;
      return { draft, created: false };
    }
  },
});

export function createDraftTools(overrides = {}) {
  const d = { ...defaultDraftDeps, ...overrides };

  const draftReviewReply = {
    name: 'draft_review_reply',
    description: 'Saves a DRAFT reply to one Google Business Profile review (use a reviewId from read_reviews). It never posts anything: a person reads the draft, edits it if needed and posts it themselves. Refused when the review already has a reply. Write as the business: polite, specific to what the reviewer said, no private or medical details, no promises you cannot keep. Plain text, at most 4096 bytes.',
    kind: 'draft',
    risk: 'medium',
    requires: ['business_profile'],
    inputSchema: {
      type: 'object',
      properties: {
        reviewId: { type: 'string', maxLength: 24, pattern: '^[0-9a-fA-F]{24}$', description: 'The reviewId read_reviews returned.' },
        text: { type: 'string', minLength: 1, maxLength: 4096, description: 'The reply text, as the business.' },
        reason: { type: 'string', minLength: 10, maxLength: 500, description: 'Why this reply fits the review, for the person who posts it.' },
      },
      required: ['reviewId', 'text', 'reason'],
      additionalProperties: false,
    },
    outputFields: ['draftId', 'status', 'created', 'reviewId', 'text', 'revisions'],
    siteTextFields: ['text'],
    maxResultChars: 8_000,
    async handler(ctx, input) {
      const checked = validateReplyText(input.text);
      if (checked.error) throw refusal('INVALID_INPUT', checked.error, { field: 'text' });

      const locationId = await d.businessLocationId(ctx.userId, ctx.projectId);
      if (!locationId) throw refusal('NOT_AVAILABLE');
      const review = await d.findReview({ projectId: ctx.projectId, reviewId: input.reviewId });
      if (!review || review.is_deleted || review.business_location_id !== locationId) {
        throw refusal('TARGET_NOT_FOUND', 'There is no review with that id for this project\'s connected location. Use read_reviews.', { field: 'reviewId' });
      }
      if (hasReply(review)) throw refusal('ALREADY_REPLIED', undefined, { field: 'reviewId' });

      const { draft, created } = await d.saveDraft({ projectId: ctx.projectId, review, text: checked.text, reason: input.reason.trim(), runId: ctx.runId ?? null });
      return { draftId: String(draft._id), status: draft.status, created, reviewId: String(review._id), text: draft.text, revisions: draft.revisions ?? 0 };
    },
  };

  return Object.freeze([draftReviewReply]);
}

export default createDraftTools;
