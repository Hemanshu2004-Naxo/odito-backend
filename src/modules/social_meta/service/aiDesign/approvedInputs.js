import SocialPostApproval from '../../model/SocialPostApproval.js';
import SocialContentCalendarItem from '../../model/SocialContentCalendarItem.js';
import { inHeadline } from '../calendar/designPlan.js';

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
  return {
    format: i.format, coverText: i.coverText || '', slideTexts: [...(i.slideTexts || [])], ctaText: i.ctaText || '', creativeDirection: i.creativeDirection || '', topic: i.topic || '', hook: i.hook || '', approvalId: String(approval._id), printedKey: approval.printedKey,
    // the design plan approved with the post (calendar designPlan.js) - its callouts / badge / subline are approved printed words
    design: i.design ? plainDesign(i.design) : null,
  };
}

const sceneOf = (s) => (s && (s.object || s.action) ? { object: s.object || '', action: s.action || '', setting: s.setting || '' } : null);
const plainDesign = (d) => ({
  template: d.template || null, scene: sceneOf(d.scene), pictureStyle: d.pictureStyle || '3d_render', accentWords: [...(d.accentWords || [])],
  callouts: [...(d.callouts || [])], badge: d.badge || '', subline: d.subline || '', slideScenes: (d.slideScenes || []).map(sceneOf).filter(Boolean),
});

/**
 * The approved words of a post, with its design plan. A post approved BEFORE its design plan existed ("Upgrade creative direction" ran
 * after the approval) takes only the PICTURE part of the live plan - template, scene, style, slide scenes, and accent words that are in
 * the approved headline. Its extra printed words (callouts, badge, subline) are not approved yet, so they are not printed.
 */
export async function approvedTextFor(pub) {
  const approved = approvedText(await approvalFor(pub));
  if (!approved || approved.design || !pub?.generation?.calendarItemId) return approved;
  const item = await SocialContentCalendarItem.findOne({ _id: pub.generation.calendarItemId, project_id: pub.project_id }).select('designPlan').lean();
  if (!item?.designPlan) return approved;
  const d = plainDesign(item.designPlan);
  return { ...approved, design: { ...d, accentWords: d.accentWords.filter((w) => inHeadline(w, approved.coverText)), callouts: [], badge: '', subline: '', pictureOnly: true } };
}

const STYLE_WORDS = { '3d_render': 'a polished, glossy 3D render with real depth and soft studio lighting', photo: 'a bright, realistic photograph', photo_object: 'a realistic product-style photo of one real object, with depth and lighting', flat_illustration: 'a flat illustration in the brand’s own illustrated style' };
const sceneLine = (s) => [s.object, s.action, s.setting].filter(Boolean).join(' - ');

/** Art direction for the brief: the picture must fit the approved words (which are fixed and printed by Odito, not written by the brief). */
export function approvedDirection(text) {
  if (!text) return '';
  return [
    `The words on the image are FIXED (approved by the business) and are printed exactly as written: "${text.coverText}". Design the picture for that headline; any headline you write is replaced by it.`,
    ...(text.design?.scene
      // a structured design plan: its scene and style ARE the picture; simple screens / cards with no readable text are fine; the old
      // "one literal scene, nothing else" and flat-style rules do not apply, and an old "clean, plain" direction never empties the picture
      ? [
        `PLANNED PICTURE (approved with the post - build exactly this scene as the big idea; you may sharpen details so it reads at a glance): ${sceneLine(text.design.scene)}.`,
        `Picture style: ${STYLE_WORDS[text.design.pictureStyle] || STYLE_WORDS['3d_render']}, vivid colour with the brand colours as bold accents - never pale, grey or empty. Devices, screens and cards are fine when they show no readable text (plain bars where text would be). No words in the picture. image_labels: [].`,
      ]
      : ['Odito draws NO other words on this picture (no image labels, no subline): choose ONE literal scene that reads on its own - no before/after or split picture, no row of symbolic objects or cards. image_labels: [].']),
    ...(text.topic ? [`Topic: ${text.topic}.`] : []),
    // a planned scene ("Scene: object - action - setting. Style: ...") IS the picture idea: build it; an older free-text direction is
    // only a hint for colours and mood (a "plain background" never empties the picture)
    ...(text.creativeDirection && !text.design?.scene ? [/^\s*Scene:/i.test(text.creativeDirection)
      ? `PLANNED PICTURE (approved with the post - build this scene, in this style, as the big idea; you may sharpen details so it reads at a glance): ${text.creativeDirection}`
      : `Creative direction from the business (a hint for colours and mood only - it never turns the picture into an empty background): ${text.creativeDirection}`] : []),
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

/** The planned scene of one carousel slide ('hook' | 'p1'.. | 'cta'), or null: [0] is the cover, then each point, then the last slide. */
export function slideScene(text, id) {
  const scenes = text?.design?.slideScenes || [];
  if (!scenes.length) return null;
  if (id === 'hook') return scenes[0] || null;
  if (id === 'cta') return scenes[scenes.length - 1] || null;
  const n = Number(String(id).slice(1));
  return Number.isInteger(n) && n >= 1 && n < scenes.length - 1 ? scenes[n] : null;
}

export default { approvalFor, approvedPlanItem, approvedText, approvedTextFor, approvedDirection, slideLock, slideLabel, slideScene };
