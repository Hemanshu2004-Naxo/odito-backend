import crypto from 'crypto';
import mongoose from 'mongoose';
import SocialPostApproval from '../../model/SocialPostApproval.js';
import SocialPublication from '../../model/SocialPublication.js';
import SocialDesignGeneration from '../../model/SocialDesignGeneration.js';
import { captionPoints } from '../aiDesign/concept/carousel.js';
import { MIN_CAROUSEL_POINTS, MAX_CAROUSEL_POINTS } from '../aiDesign/concept/conceptConfig.js';
import { PLATFORM_TEXT_LIMITS, MAX_HASHTAGS } from '../aiContent/contentConfig.js';
import { afterContentApproved, CLEAR_CONTENT_APPROVAL, CLEAR_DESIGN_APPROVAL, CLEAR_CHANGES, TEXT_POST_KEY } from '../approvalWorkflow.js';
import { linkPublicationToItem } from './calendarItemLinks.js';
import { WEB_ADDRESS_RE, USER_LIMITS } from './calendarItemRules.js';
import { printedExtrasOf } from './designPlan.js';
import { LoggerUtil } from '../../../../utils/LoggerUtil.js';

/**
 * postApproval - "Approve post" for ONE calendar post, and what an edit after approval does.
 *
 *   approve  ->  an IMMUTABLE SocialPostApproval (exactly what the person approved: caption + hashtags per platform, format, topic,
 *                hook, the text printed on the image / each slide, creative direction, chosen product photos) + ONE linked
 *                SocialPublication per platform made from it (idempotent: `generation.linkKey` = item:platform is unique).
 *                The post's content is then approved BY THAT PERSON (the approval IS the wording review) and it waits for its design,
 *                unless the project asks for a separate wording review (`separateWordingReview`), which sends it to content_review.
 *   edit     ->  changing an approved field withdraws the linked posts' approval (approvalState 'plan_review') in one conditional write
 *                per post; a scheduled post loses its schedule in that same write (the caller confirmed it first). A design whose
 *                printed text changed is kept for reference but marked out of date; it is never silently regenerated.
 *
 * Designs are made from the approval record (`generation.approvalId`), never from the live calendar item.
 */

const toId = (id) => (mongoose.Types.ObjectId.isValid(id) ? new mongoose.Types.ObjectId(id) : id);
const PLATFORM_LABEL = { facebook: 'Facebook', instagram: 'Instagram' };

// ── what is approved ───────────────────────────────────────────────────────

/** The caption + hashtags a platform publishes (its own copy, else the shared one) - the same rule the editor shows. */
export function copyFor(item, platform) {
  const entry = (item.platformContent || []).find((p) => p.platform === platform);
  const caption = String(entry?.caption || item.caption || '').trim();
  const hashtags = [...((entry?.hashtags?.length ? entry.hashtags : item.hashtags) || [])];
  return { platform, caption, hashtags, text: hashtags.length ? `${caption}\n\n${hashtags.join(' ')}` : caption };
}

/** The text that goes on the cover / single image: what the person typed, else the hook (shown in the editor as the default). */
export const coverTextOf = (item) => String(item.onCreativeText || item.hook || item.topic || '').replace(/\s+/g, ' ').trim().slice(0, USER_LIMITS.onCreativeText);

/** The point slides of a carousel: the person's own slide texts, else the list in the caption (shown in the editor as the default). */
export function slideTextsOf(item) {
  if ((item.slideTexts || []).length) return [...item.slideTexts];
  if (item.format !== 'carousel') return [];
  return captionPoints(item.caption || '').slice(0, MAX_CAROUSEL_POINTS).map((p) => String(p?.text ?? p).replace(/\s+/g, ' ').trim().slice(0, USER_LIMITS.slideText)).filter(Boolean);
}

/** A key for everything printed on (or deciding) the visual; equal keys = an existing design still matches. */
export function printedKeyOf(inputs) {
  if (inputs.format === 'text_post') return TEXT_POST_KEY;
  const basis = JSON.stringify({
    f: inputs.format, c: inputs.coverText, s: inputs.format === 'carousel' ? inputs.slideTexts : [], a: inputs.ctaText, d: inputs.creativeDirection,
    p: inputs.productId ? String(inputs.productId) : null, m: (inputs.selectedMediaIds || []).map(String),
    // the design plan's printed extras (and how the headline is drawn) - only when the post has one, so an older post keeps its key
    ...(inputs.design ? { x: printedExtrasOf(inputs.design) } : {}),
  });
  return crypto.createHash('sha256').update(basis).digest('hex').slice(0, 40);
}

const sceneCopy = (s) => (s ? { object: s.object || '', action: s.action || '', setting: s.setting || '' } : null);
/** A plain copy of a design plan for the approval snapshot. */
export function designInputsOf(plan) {
  return {
    template: plan.template || 'A', scene: sceneCopy(plan.scene), pictureStyle: plan.pictureStyle || '3d_render',
    accentWords: [...(plan.accentWords || [])], callouts: [...(plan.callouts || [])], badge: plan.badge || '', subline: plan.subline || '',
    slideScenes: (plan.slideScenes || []).map(sceneCopy).filter(Boolean),
  };
}

/** The snapshot of one item as it would be approved now. */
export function approvalInputsOf(item) {
  const inputs = {
    date: item.contentDate,
    platforms: [...item.platforms],
    copy: item.platforms.map((p) => copyFor(item, p)),
    format: item.format,
    topic: item.topic || '',
    hook: item.hook || '',
    angle: item.angle || '',
    coverText: item.format === 'text_post' ? '' : coverTextOf(item),
    slideTexts: item.format === 'carousel' ? slideTextsOf(item) : [],
    ctaText: item.format === 'carousel' ? String(item.primaryCta || '').trim() : '',
    creativeDirection: item.creativeDirection || '',
    contentBrief: item.contentBrief || '',
    contentPillar: item.contentPillar || '',
    contentType: item.contentType || '',
    objective: item.objective || '',
    productId: item.productId || null,
    selectedMediaIds: [...(item.selectedMediaIds || [])],
    // the structured design idea, approved with the words it prints (designPlan.js); absent on older posts
    ...(item.format !== 'text_post' && item.designPlan ? { design: designInputsOf(item.designPlan) } : {}),
  };
  return { inputs, printedKey: printedKeyOf(inputs) };
}

/**
 * Why this snapshot cannot be approved (the person fixes it in the editor), or null. Words are never cut: a caption that is too long,
 * or a banned phrase is refused with the field to fix. A web address on the image is NOT refused (webAddressNote).
 */
export function approvalProblem(inputs, { prohibitedPhrases = [] } = {}) {
  for (const c of inputs.copy) {
    const label = PLATFORM_LABEL[c.platform];
    if (!c.caption) return { code: 'NO_PLAN_CAPTION', field: 'caption', message: `Write the ${label} caption before approving this post.` };
    if (c.text.length > PLATFORM_TEXT_LIMITS[c.platform]) return { code: 'CAPTION_TOO_LONG', field: 'caption', message: `The ${label} caption (with its hashtags) is ${c.text.length} characters; ${label} allows ${PLATFORM_TEXT_LIMITS[c.platform]}. Shorten it - Odito will not cut your words.` };
    if (c.hashtags.length > MAX_HASHTAGS[c.platform]) return { code: 'TOO_MANY_HASHTAGS', field: 'hashtags', message: `${label} posts can have at most ${MAX_HASHTAGS[c.platform]} hashtags; this post has ${c.hashtags.length}.` };
  }
  const extras = inputs.design ? [...(inputs.design.callouts || []), inputs.design.badge || '', inputs.design.subline || ''].filter(Boolean) : [];
  const printed = [inputs.coverText, ...inputs.slideTexts, inputs.ctaText, ...extras].join('\n').toLowerCase();
  const all = `${inputs.copy.map((c) => c.text).join('\n').toLowerCase()}\n${printed}`;
  const banned = prohibitedPhrases.find((p) => p && all.includes(String(p).toLowerCase()));
  if (banned) return { code: 'PROHIBITED_PHRASE', field: 'caption', message: `This post uses "${banned}", which your business profile says never to use. Edit it first.` };
  if (inputs.format !== 'text_post' && !inputs.coverText) return { code: 'NO_IMAGE_TEXT', field: 'onCreativeText', message: 'Write the text for the image before approving this post.' };
  if (inputs.format === 'carousel') {
    const n = inputs.slideTexts.length;
    if (n < MIN_CAROUSEL_POINTS || n > MAX_CAROUSEL_POINTS) return { code: 'SLIDES_REQUIRED', field: 'slideTexts', message: `A carousel needs ${MIN_CAROUSEL_POINTS} to ${MAX_CAROUSEL_POINTS} slides after the cover (this post has ${n}). Add them under "Review slides".` };
    if (!inputs.ctaText) return { code: 'NO_IMAGE_TEXT', field: 'primaryCta', message: 'Write the call to action for the last slide (under "More options") before approving this carousel.' };
  }
  return null;
}

/**
 * A note (never a refusal, 2026-12-09) when text printed on the image carries a web address: the design leaves the address out when it
 * draws the words, so the person knows it will not appear. null when there is none.
 */
export function webAddressNote(inputs) {
  if (!inputs || inputs.format === 'text_post') return null;
  const extras = inputs.design ? [...(inputs.design.callouts || []), inputs.design.badge || '', inputs.design.subline || ''] : [];
  const where = [];
  if (WEB_ADDRESS_RE.test(inputs.coverText || '')) where.push(inputs.format === 'carousel' ? 'the cover' : 'the image text');
  (inputs.format === 'carousel' ? inputs.slideTexts || [] : []).forEach((t, i) => { if (WEB_ADDRESS_RE.test(t || '')) where.push(`slide ${i + 2}`); });
  if (inputs.format === 'carousel' && WEB_ADDRESS_RE.test(inputs.ctaText || '')) where.push('the last slide');
  if (extras.some((t) => t && WEB_ADDRESS_RE.test(t))) where.push('the extra words of the design');
  if (!where.length) return null;
  return `The web address in ${where.join(', ')} is left off the image (it cannot be clicked there). Keep the link in the caption.`;
}

/** Writes the approval record for (item, revision); a repeated request gets the record that already exists. */
export async function recordApproval({ projectId, item, userId, inputs, printedKey, revision }) {
  try {
    const doc = await SocialPostApproval.create({
      project_id: toId(projectId), item_id: item._id, calendar_id: item.calendar_id, revision, approvedBy: toId(userId), approvedAt: new Date(), source: 'calendar', inputs, printedKey,
    });
    return doc.toObject();
  } catch (error) {
    if (error?.code !== 11000) throw error;
    return SocialPostApproval.findOne({ item_id: item._id, revision }).lean();
  }
}

export const loadApproval = (projectId, approvalId) => (approvalId ? SocialPostApproval.findOne({ _id: toId(approvalId), project_id: toId(projectId) }).lean() : null);

// ── the linked posts ───────────────────────────────────────────────────────

const linkKeyOf = (itemId, platform) => `${itemId}:${platform}`;

/** The post of (item, platform): by its link key, else a post linked before link keys existed (adopted, never duplicated). */
async function findLinkedPost(projectId, item, platform) {
  const byKey = await SocialPublication.findOne({ project_id: toId(projectId), 'generation.linkKey': linkKeyOf(item._id, platform) });
  if (byKey) return byKey;
  const ids = (item.publicationIds || []).map(toId);
  if (!ids.length) return null;
  const legacy = await SocialPublication.findOne({ _id: { $in: ids }, project_id: toId(projectId), platform, status: { $in: ['draft', 'scheduled'] }, 'generation.linkKey': { $exists: false } });
  if (!legacy) return null;
  const adopted = await SocialPublication.findOneAndUpdate({ _id: legacy._id, 'generation.linkKey': { $exists: false } }, { $set: { 'generation.linkKey': linkKeyOf(item._id, platform) } }, { returnDocument: 'after' }).catch(() => null);
  return adopted || SocialPublication.findOne({ project_id: toId(projectId), 'generation.linkKey': linkKeyOf(item._id, platform) });
}

/**
 * The approval state a linked post moves to when its wording is approved (pure). `existing` is the post as read.
 * keepDesign: the person chose to keep the current design (offered only while it still matches the approved printed text).
 */
export function linkedPostTransition(existing, { approval, copyText, settings, userId, keepDesign = false, now = new Date(), sameCaption }) {
  const contentChanged = !sameCaption(copyText, existing.content);
  const hasMedia = (existing.media || []).length > 0;
  const contentVersion = (existing.contentVersion || 1) + (contentChanged ? 1 : 0);
  const designVersion = existing.designVersion || 1;
  const set = {
    content: copyText,
    'generation.approvalId': approval._id,
    'generation.printedKey': approval.printedKey,
    'generation.planRevision': approval.revision,
    'generation.planApprovedAt': approval.approvedAt,
    updatedBy: toId(userId),
  };
  const matches = hasMedia && !existing.design?.outOfDate && existing.design?.printedKey && existing.design.printedKey === approval.printedKey;
  const textPost = approval.printedKey === TEXT_POST_KEY;

  if (settings.separateWordingReview) {
    Object.assign(set, { approvalState: 'content_review', submittedForReviewAt: now, submittedBy: toId(userId), ...CLEAR_CONTENT_APPROVAL, ...CLEAR_DESIGN_APPROVAL, ...CLEAR_CHANGES });
    if (hasMedia && !(matches && keepDesign)) set['design.outOfDate'] = true;
    return { set, contentVersion, designVersion };
  }
  const versions = { contentVersion, designVersion };
  if (textPost && existing.platform === 'facebook' && !hasMedia) {
    Object.assign(set, afterContentApproved(settings, versions, now, toId(userId), 'none'));
  } else if (hasMedia && matches && keepDesign) {
    // the same picture, explicitly kept: an approval of exactly this design version stays; otherwise it goes to design review
    const designStillApproved = existing.designApprovedVersion === designVersion && existing.designApprovedAt;
    Object.assign(set, afterContentApproved(settings, versions, now, toId(userId), 'review'));
    if (designStillApproved && settings.designApprovalRequired) {
      Object.assign(set, { approvalState: 'design_approved', designApprovedAt: existing.designApprovedAt, designApprovedBy: existing.designApprovedBy ?? null, designApprovedVersion: designVersion });
    }
  } else {
    Object.assign(set, afterContentApproved(settings, versions, now, toId(userId), 'missing'), { approvalState: 'content_approved', ...CLEAR_DESIGN_APPROVAL });
    if (hasMedia) set['design.outOfDate'] = true;
  }
  return { set, contentVersion, designVersion };
}

/**
 * Makes (or updates) one linked post per platform for an approved item. Idempotent: repeating it with the same approval changes nothing.
 * Returns [{ platform, publicationId, approvalState, created, error? }].
 */
export async function ensureLinkedPosts({ projectId, userId, item, approval, settings, keepDesign = false, createPublication, sameCaption }) {
  const results = [];
  for (const platform of approval.inputs.platforms) {
    const copy = approval.inputs.copy.find((c) => c.platform === platform);
    let created = false;
    // eslint-disable-next-line no-await-in-loop
    let pub = await findLinkedPost(projectId, item, platform);
    if (!pub) {
      // eslint-disable-next-line no-await-in-loop
      const made = await createPublication(projectId, userId, {
        platform, content: copy.text, allowUnbound: true,
        generation: {
          source: 'calendar_plan', type: 'calendar_item', strategyId: item.strategyId, strategyVersion: item.strategyVersion, profileSnapshotHash: item.profileSnapshotHash || null,
          contentPillar: item.contentPillar, objective: item.contentType, calendarItemId: item._id, planRevision: approval.revision, planApprovedAt: approval.approvedAt,
          linkKey: linkKeyOf(item._id, platform), approvalId: approval._id, printedKey: approval.printedKey,
        },
      }).catch((error) => (error?.code === 11000 ? { success: false, duplicate: true } : Promise.reject(error)));
      if (made.success) created = true;
      else if (!made.duplicate) { results.push({ platform, publicationId: null, error: made.error }); continue; }
      // eslint-disable-next-line no-await-in-loop
      pub = await SocialPublication.findOne({ project_id: toId(projectId), 'generation.linkKey': linkKeyOf(item._id, platform) });
      if (!pub) { results.push({ platform, publicationId: null, error: { code: 'DRAFT_CREATE_FAILED', message: 'The post could not be created.' } }); continue; }
    }
    // eslint-disable-next-line no-await-in-loop
    const outcome = await moveToApproved({ projectId, userId, pub, approval, copyText: copy.text, settings, keepDesign, sameCaption });
    // eslint-disable-next-line no-await-in-loop
    await linkPublicationToItem({ projectId, itemId: item._id, publicationId: pub._id });
    results.push({ platform, publicationId: String(pub._id), created, ...outcome });
  }
  LoggerUtil.info('[SOCIAL_POST_APPROVAL] linked posts', { projectId: String(projectId), itemId: String(item._id), approvalId: String(approval._id), results: results.map((r) => ({ platform: r.platform, created: r.created, state: r.approvalState || null, error: r.error?.code || null })) });
  return results;
}

/** One conditional write per attempt, pinned to the state and versions read (bounded retry). */
async function moveToApproved({ projectId, userId, pub, approval, copyText, settings, keepDesign, sameCaption }) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    // eslint-disable-next-line no-await-in-loop
    const existing = attempt === 0 ? pub : await SocialPublication.findById(pub._id);
    if (!existing) return { error: { code: 'NOT_FOUND', message: 'The post was removed.' } };
    // already moved by this approval (a repeat): nothing to do. A post just created from it is still outside the workflow (approvalState null).
    if (String(existing.generation?.approvalId || '') === String(approval._id) && existing.approvalState && existing.approvalState !== 'plan_review') return { approvalState: existing.approvalState, unchanged: true };
    if (existing.status !== 'draft') return { approvalState: existing.approvalState, error: { code: 'NOT_EDITABLE', message: `The ${PLATFORM_LABEL[existing.platform]} post is ${existing.status}.` } };
    const t = linkedPostTransition(existing, { approval, copyText, settings, userId, keepDesign, sameCaption });
    // eslint-disable-next-line no-await-in-loop
    const updated = await SocialPublication.findOneAndUpdate(
      { _id: existing._id, project_id: toId(projectId), status: 'draft', approvalState: existing.approvalState ?? null, contentVersion: existing.contentVersion, designVersion: existing.designVersion },
      { $set: { ...t.set, contentVersion: t.contentVersion } },
      { returnDocument: 'after' },
    );
    if (updated) return { approvalState: updated.approvalState };
  }
  return { error: { code: 'APPROVAL_CONFLICT', message: 'The post changed while it was being approved. Reload and try again.' } };
}

/**
 * Withdraws the approval of an item's linked posts after an approved field changed. One conditional write per post: approvalState
 * -> plan_review, content approval cleared, and - for a scheduled post - the schedule removed in that same write, so the old revision
 * can never publish once this returns. A design whose printed text changed is marked out of date (kept, visible, not regenerated).
 * Returns { withdrawn: [...], failed: [{ platform, status }] } - a post already publishing could not be withdrawn.
 */
export async function withdrawLinkedPosts({ projectId, userId, publicationIds, printedChanged }) {
  const withdrawn = [];
  const failed = [];
  const ids = (publicationIds || []).map(toId);
  const pubs = ids.length ? await SocialPublication.find({ _id: { $in: ids }, project_id: toId(projectId), status: { $ne: 'cancelled' } }) : [];
  for (const p of pubs) {
    if (!['draft', 'scheduled'].includes(p.status)) { failed.push({ platform: p.platform, status: p.status, publicationId: String(p._id) }); continue; }
    const set = {
      approvalState: 'plan_review', updatedBy: toId(userId), ...CLEAR_CONTENT_APPROVAL, ...CLEAR_CHANGES,
      status: 'draft', scheduledAt: null, timezone: null, attempts: 0, nextRetryAt: null, lastError: null, lastErrorCode: null,
    };
    if (printedChanged && (p.media || []).length) set['design.outOfDate'] = true;
    // eslint-disable-next-line no-await-in-loop
    const done = await SocialPublication.findOneAndUpdate({ _id: p._id, project_id: toId(projectId), status: { $in: ['draft', 'scheduled'] } }, { $set: set }, { returnDocument: 'after' });
    if (done) withdrawn.push({ platform: p.platform, publicationId: String(p._id), wasScheduled: p.status === 'scheduled', previousScheduledAt: p.scheduledAt || null });
    else failed.push({ platform: p.platform, status: 'publishing', publicationId: String(p._id) });
  }
  if (withdrawn.length || failed.length) LoggerUtil.info('[SOCIAL_POST_APPROVAL] approval withdrawn by an edit', { projectId: String(projectId), withdrawn: withdrawn.map((w) => ({ platform: w.platform, wasScheduled: w.wasScheduled })), failed });
  return { withdrawn, failed };
}

// ── the stage a person sees ────────────────────────────────────────────────

/** The active design job per publication (to show "Designing"). */
export async function activeDesignJobs(projectId, publicationIds) {
  const ids = (publicationIds || []).map(toId);
  if (!ids.length) return new Set();
  const jobs = await SocialDesignGeneration.find({ project_id: toId(projectId), publication_id: { $in: ids }, active: true }).select('publication_id').lean();
  return new Set(jobs.map((j) => String(j.publication_id)));
}

const STAGE_ORDER = ['draft', 'wording_review', 'designing', 'design_out_of_date', 'ready_for_design', 'design_ready', 'ready_to_schedule', 'scheduled', 'published'];

/** A post's stage from its own state (pure). */
export function publicationStage(p) {
  if (p.status === 'failed') return 'failed';
  if (p.status === 'published') return 'published';
  if (p.status === 'scheduled' || p.status === 'publishing') return 'scheduled';
  if (p.designing) return 'designing';
  if (p.approvalState === 'plan_review') return 'draft';
  if (p.approvalState === 'content_review') return 'wording_review';
  if (p.designOutOfDate) return 'design_out_of_date';
  if (p.approvalState === 'content_approved') return (p.mediaCount || 0) > 0 ? 'design_ready' : 'ready_for_design';
  if (p.approvalState === 'design_review') return 'design_ready';
  if (p.approvalState === 'design_approved') return 'ready_to_schedule';
  return 'draft';
}

/**
 * The ONE stage a person sees for a calendar post:
 *   draft | wording_review | ready_for_design | designing | design_ready | design_out_of_date | ready_to_schedule | scheduled | published | failed | removed
 * Not approved (or a legacy approval with no record of what was approved) = draft: the current wording is presented for review.
 * With several platforms the least advanced post speaks; a failure always shows.
 */
export function itemStageOf(item, pubs = []) {
  if (item.status === 'cancelled') return 'removed';
  const live = pubs.filter((p) => p.status !== 'cancelled');
  if (!live.length) return item.approvalId ? 'ready_for_design' : 'draft';
  const stages = live.map((p) => publicationStage(p));
  if (stages.includes('failed')) return 'failed';
  if (!item.approvalId && live.every((p) => p.approvalState === 'plan_review')) return 'draft';
  return stages.reduce((a, b) => (STAGE_ORDER.indexOf(a) <= STAGE_ORDER.indexOf(b) ? a : b));
}

export default { approvalInputsOf, approvalProblem, printedKeyOf, recordApproval, loadApproval, ensureLinkedPosts, withdrawLinkedPosts, itemStageOf, publicationStage, activeDesignJobs, coverTextOf, slideTextsOf, copyFor };
