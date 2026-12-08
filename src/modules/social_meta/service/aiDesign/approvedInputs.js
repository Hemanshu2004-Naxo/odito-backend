import SocialPostApproval from '../../model/SocialPostApproval.js';

/**
 * approvedInputs - what a design is made FROM for a calendar post that was approved with "Approve post": the immutable approval record
 * (SocialPostApproval), never the live calendar item (which may have been edited since). Every design path reads it through here:
 *   - the concept pipeline (single image and carousel): the exact cover text / slide texts / CTA text are LOCKED onto the image - no
 *     judge, no headline swap, no subline, no image labels, no kicker; a text that does not fit fails with the slide named;
 *   - the rules pipeline (product photos, and the fallback when a concept cannot be made): the approved plan values replace the live item.
 * A post without an approval record (made before these records existed, or not from the calendar) keeps the previous behaviour.
 */

/** The approval record of a post (only inside the post's own project), or null. */
export async function approvalFor(pub) {
  const id = pub?.generation?.approvalId;
  if (!id) return null;
  return SocialPostApproval.findOne({ _id: id, project_id: pub.project_id }).lean();
}

/** The calendar item as the design should see it: the approved values over the live item (which only adds names such as serviceName). */
export function approvedPlanItem(approval, live = null) {
  if (!approval) return live;
  const i = approval.inputs || {};
  return {
    ...(live || {}),
    format: i.format, topic: i.topic, hook: i.hook, angle: i.angle, onCreativeText: i.coverText, slideTexts: [...(i.slideTexts || [])],
    creativeDirection: i.creativeDirection, contentBrief: i.contentBrief, primaryCta: i.ctaText || '', productId: i.productId || null,
    selectedMediaIds: [...(i.selectedMediaIds || [])], contentPillar: i.contentPillar, contentType: i.contentType, objective: i.objective,
  };
}

/** The exact words printed on the image(s). */
export function approvedText(approval) {
  if (!approval) return null;
  const i = approval.inputs || {};
  return { format: i.format, coverText: i.coverText || '', slideTexts: [...(i.slideTexts || [])], ctaText: i.ctaText || '', creativeDirection: i.creativeDirection || '', topic: i.topic || '', hook: i.hook || '', approvalId: String(approval._id), printedKey: approval.printedKey };
}

/** Art direction for the brief: the picture must fit the approved words (which are fixed and printed by Odito, not written by the brief). */
export function approvedDirection(text) {
  if (!text) return '';
  return [
    `The words on the image are FIXED (approved by the business) and are printed exactly as written: "${text.coverText}". Design the picture for that headline; any headline you write is replaced by it.`,
    ...(text.topic ? [`Topic: ${text.topic}.`] : []),
    ...(text.creativeDirection ? [`Creative direction from the business: ${text.creativeDirection}`] : []),
  ].join('\n');
}

/** The lock for one carousel slide id ('hook' | 'p1'.. | 'cta'), or null for a slide without approved text. */
export function slideLock(text, id) {
  if (!text) return null;
  if (id === 'hook') return { headline: text.coverText, cta: '' };
  if (id === 'cta') return text.ctaText ? { headline: text.ctaText, cta: '' } : null;
  const n = Number(String(id).slice(1));
  const t = text.slideTexts[n - 1];
  return t ? { headline: t, cta: '' } : null;
}

/** Slide position as the person sees it: the cover is slide 1, point n is slide n+1, the CTA slide is last. */
export function slideLabel(text, id) {
  if (id === 'hook') return 'the cover (slide 1)';
  if (id === 'cta') return `the last slide (slide ${(text?.slideTexts?.length || 0) + 2})`;
  return `slide ${Number(String(id).slice(1)) + 1}`;
}

export default { approvalFor, approvedPlanItem, approvedText, approvedDirection, slideLock, slideLabel };
