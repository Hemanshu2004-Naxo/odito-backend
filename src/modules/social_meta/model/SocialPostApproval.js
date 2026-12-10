import mongoose from 'mongoose';

/**
 * SocialPostApproval - an IMMUTABLE record of what a person approved for ONE calendar post ("Approve post").
 *
 * A calendar item keeps only its latest values (its `revision` is a counter, not a history), so the wording a person approved
 * could not be recovered once the item was edited again. This record is written ONCE when the post is approved and never updated:
 * the linked publication(s) and every design made for them point at it (`generation.approvalId`, `design.approvalId`), so the
 * design is always made from - and traceable to - exactly the approved inputs, whatever happens to the item afterwards.
 *
 * One record per (item, revision): a double click or a retried request finds the record that already exists instead of making a
 * second one (unique index). `revision` is the item revision the person saw and approved.
 *
 * `printedKey` identifies everything that ends up printed on (or decides) the visual: format, cover text, slide text, CTA text,
 * creative direction and the chosen product photos. A later approval with the same key means an existing design still matches.
 */
const platformCopySchema = new mongoose.Schema({
  platform: { type: String, enum: ['facebook', 'instagram'], required: true },
  caption: { type: String, default: '', maxlength: 3000 },
  hashtags: { type: [String], default: [] },
  // the exact text the post is published with (caption + hashtags), as checked against the platform limits
  text: { type: String, default: '', maxlength: 3200 },
}, { _id: false });

const socialPostApprovalSchema = new mongoose.Schema({
  project_id: { type: mongoose.Schema.Types.ObjectId, ref: 'SeoProject', required: true },
  item_id: { type: mongoose.Schema.Types.ObjectId, ref: 'SocialContentCalendarItem', required: true },
  calendar_id: { type: mongoose.Schema.Types.ObjectId, ref: 'SocialContentCalendar', required: true },
  revision: { type: Number, required: true, min: 0 },
  approvedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  approvedAt: { type: Date, required: true },
  // 'calendar' = "Approve post" in the calendar; 'legacy' = reconstructed for a post approved before this record existed (only from
  // what the system can substantiate: the publication's own approved caption).
  source: { type: String, enum: ['calendar', 'legacy'], default: 'calendar' },
  inputs: {
    date: { type: String, default: null },
    platforms: { type: [String], default: [] },
    copy: { type: [platformCopySchema], default: [] },
    format: { type: String, default: null },
    topic: { type: String, default: '' },
    hook: { type: String, default: '' },
    angle: { type: String, default: '' },
    coverText: { type: String, default: '' },
    slideTexts: { type: [String], default: [] },
    ctaText: { type: String, default: '' },
    creativeDirection: { type: String, default: '' },
    contentBrief: { type: String, default: '' },
    contentPillar: { type: String, default: '' },
    contentType: { type: String, default: '' },
    objective: { type: String, default: '' },
    productId: { type: mongoose.Schema.Types.ObjectId, default: null },
    selectedMediaIds: { type: [mongoose.Schema.Types.ObjectId], default: [] },
    // the post's design plan as approved (service/calendar/designPlan.js): its callouts / badge / subline are printed words, approved
    // like the others. Absent on posts approved without one.
    design: {
      type: new mongoose.Schema({
        template: { type: String, default: 'A' },
        scene: { object: String, action: String, setting: String },
        pictureStyle: { type: String, default: '3d_render' },
        accentWords: { type: [String], default: [] },
        callouts: { type: [String], default: [] },
        badge: { type: String, default: '' },
        subline: { type: String, default: '' },
        slideScenes: { type: [{ _id: false, object: String, action: String, setting: String }], default: [] },
      }, { _id: false }),
      default: undefined,
    },
  },
  printedKey: { type: String, required: true, maxlength: 128 },
}, {
  timestamps: { createdAt: 'createdAt', updatedAt: false },
  strict: true,
  collection: 'social_post_approvals',
});

socialPostApprovalSchema.index({ item_id: 1, revision: 1 }, { unique: true, name: 'unique_post_approval_revision' });
socialPostApprovalSchema.index({ project_id: 1, item_id: 1, createdAt: -1 }, { name: 'post_approval_by_item' });

// Immutable: an approval is never edited after it is written.
for (const op of ['updateOne', 'updateMany', 'findOneAndUpdate', 'replaceOne', 'findOneAndReplace']) {
  socialPostApprovalSchema.pre(op, function refuseUpdate(next) { next(Object.assign(new Error('SocialPostApproval records are immutable'), { code: 'APPROVAL_IMMUTABLE' })); });
}

const SocialPostApproval = mongoose.model('SocialPostApproval', socialPostApprovalSchema);
export default SocialPostApproval;
