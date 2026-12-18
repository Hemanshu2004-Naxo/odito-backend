import crypto from 'crypto';
import mongoose from 'mongoose';
import SocialMonthPlan from '../../../model/SocialMonthPlan.js';
import SocialContentCalendar from '../../../model/SocialContentCalendar.js';
import SocialContentCalendarItem from '../../../model/SocialContentCalendarItem.js';
import SocialAIStrategy from '../../../model/SocialAIStrategy.js';
import SeoProject from '../../../../app_user/model/SeoProject.js';
import { LoggerUtil } from '../../../../../utils/LoggerUtil.js';
import { isCalendarV5Enabled, CALENDAR_LEASE_MS } from '../calendarConfig.js';
import { toId, fail, getProvider, buildPlanningContext, calendarFailureFor, CALENDAR_FAILURE_MESSAGES } from '../calendarPlanningContext.js';
import { INSTANCE, launchRun, pruneHistory, recoverInterruptedCalendars } from '../calendarGenerationRunner.js';
import { reserveCalendarQuota } from '../calendarQuotaService.js';
import { isItemHardLocked } from '../calendarItemRules.js';
import { loadPublicationSummaries } from '../calendarItemLinks.js';
import { toApiItem } from '../socialContentCalendarService.js';
import { writeOnePost, itemFieldsFromPost, rowFromItem } from './postDetailRun.js';
import { POST_DETAIL_PROMPT_VERSION } from './postDetailPrompt.js';
import { V5_FORMATS } from './formatPlan.js';

/**
 * Calendar v5 stage C - the request half:
 *
 *   write posts   an APPROVED month plan becomes a new calendar version (engine 'v5', monthPlanId) that the v4 durable runner fills one post
 *                 per row (postDetailRun.js). It is the existing calendar: it shows on the calendar page, and its posts are edited,
 *                 approved and designed there as before. The last ready calendar stays until this one is ready (then it is archived).
 *   regenerate    ONE post of the current v5 calendar: one call (+ one repair). Nothing else changes - no other item, revision or approval.
 *                 An approved post is refused (approved words are never replaced unseen); fields the person edited need overwriteEdited.
 *
 * Behind SOCIAL_AI_CALENDAR_V5. Old (v4) calendars and items are never read or changed here.
 */

/** The item fields a stage C write sets (the person's edits to any of them are protected on regenerate). */
export const V5_WRITTEN_FIELDS = Object.freeze(['angle', 'hook', 'onCreativeText', 'slideTexts', 'creativeDirection', 'contentBrief', 'primaryCta', 'engagementPrompt', 'caption', 'hashtags', 'platformContent', 'requiresReview', 'approvalNotes', 'footerDisclaimer']);
const LABELS = { angle: 'angle', hook: 'hook', onCreativeText: 'headline', slideTexts: 'slides', creativeDirection: 'scene', contentBrief: 'brief', primaryCta: 'call to action', engagementPrompt: 'engagement line', caption: 'caption', hashtags: 'hashtags', platformContent: 'platform copy', requiresReview: 'review flag', approvalNotes: 'approval notes', footerDisclaimer: 'disclaimer' };

const iso = (d) => (d ? new Date(d).toISOString() : null);
const disabled = () => fail('FEATURE_DISABLED', 'The new content calendar is not switched on.');

function isInFlightConflict(error) {
  if (error?.code !== 11000) return false;
  if (error.keyPattern) return !('version' in error.keyPattern);
  return String(error.message).includes('unique_calendar_generating_in_flight');
}

/** What the month plan page shows about its posts: the newest calendar written from it (counts and a safe failure only). */
export function toApiPosts(cal) {
  if (!cal) return null;
  const p = cal.generation?.progress || {};
  const stopped = cal.status === 'partial' || cal.status === 'failed';
  return {
    calendarId: String(cal._id),
    version: cal.version,
    status: cal.status,
    writtenPosts: p.plannedPosts || 0,
    totalPosts: p.totalPosts || 0,
    startedAt: iso(cal.generation?.startedAt),
    finishedAt: iso(cal.generation?.finishedAt),
    canResume: cal.status === 'partial',
    failure: stopped ? { code: cal.failure?.code || 'GENERATION_FAILED', message: cal.failure?.message || CALENDAR_FAILURE_MESSAGES.GENERATION_FAILED } : null,
  };
}

export async function postsStateFor(projectId, planId) {
  if (!planId) return null;
  const cal = await SocialContentCalendar.findOne({ project_id: toId(projectId), monthPlanId: toId(planId), status: { $in: ['generating', 'partial', 'ready', 'failed', 'archived'] } }).sort({ version: -1 }).lean();
  return toApiPosts(cal);
}

/**
 * "Write the posts" for an approved month plan. Idempotent: a calendar already written (or being written) from this plan is returned
 * instead of a second one; a partial one is resumed through the existing resume.
 */
export async function startWritingPosts(projectId, userId, planId, { now = new Date(), background = true } = {}) {
  if (!isCalendarV5Enabled()) return disabled();
  const pid = toId(projectId);
  if (!mongoose.Types.ObjectId.isValid(planId)) return fail('NOT_FOUND', 'That month plan was not found.');
  if (!(await SeoProject.exists({ _id: pid, is_deleted: { $ne: true } }))) return fail('NOT_FOUND', 'Project not found.');
  const plan = await SocialMonthPlan.findOne({ _id: toId(planId), project_id: pid }).lean();
  if (!plan) return fail('NOT_FOUND', 'That month plan was not found.');
  if (plan.status !== 'approved') return fail('PLAN_NOT_APPROVED', 'Approve the month plan first. Posts are written only from an approved plan.');
  if (plan.rows.some((r) => !V5_FORMATS.includes(r.format))) return fail('INVALID_PLAN', 'This plan has a post format the new calendar does not write.');

  await recoverInterruptedCalendars({ projectId, now });
  const existing = await SocialContentCalendar.findOne({ project_id: pid, monthPlanId: plan._id, status: { $in: ['generating', 'partial', 'ready'] } }).sort({ version: -1 }).lean();
  if (existing) return { success: true, started: false, alreadyStarted: true, posts: toApiPosts(existing) };
  const running = await SocialContentCalendar.findOne({ project_id: pid, status: 'generating' }).lean();
  if (running) return fail('CALENDAR_BUSY', 'Another calendar is being written for this project. Wait for it to finish, or stop it on the calendar page.');

  const strategyDoc = await SocialAIStrategy.findOne({ _id: plan.strategy.id, project_id: pid }).lean();
  if (!strategyDoc?.strategy || !strategyDoc.profileSnapshot?.data) return fail('NO_STRATEGY', 'The strategy this plan was made from is no longer available. Make a new month plan.');
  if (!getProvider().isAvailable()) return fail('AI_UNAVAILABLE', CALENDAR_FAILURE_MESSAGES.AI_UNAVAILABLE);

  const total = plan.rows.length;
  const lockedBy = `${INSTANCE}:${crypto.randomUUID()}`;
  const calendarId = new mongoose.Types.ObjectId();
  let doc = null;
  for (let attempt = 0; attempt < 3 && !doc; attempt += 1) {
    // eslint-disable-next-line no-await-in-loop
    const last = await SocialContentCalendar.findOne({ project_id: pid }).sort({ version: -1 }).select('version').lean();
    try {
      // eslint-disable-next-line no-await-in-loop
      doc = await SocialContentCalendar.create({
        _id: calendarId,
        project_id: pid,
        version: (last?.version || 0) + 1,
        status: 'generating',
        engine: 'v5',
        monthPlanId: plan._id,
        config: { startDate: plan.request.startDate, endDate: plan.request.endDate, months: 1, postsPerWeek: plan.request.postsPerWeek, platforms: [...plan.request.platforms], distributionMode: plan.request.distributionMode },
        strategy: { id: strategyDoc._id, version: strategyDoc.version, profileSnapshotHash: strategyDoc.profileSnapshot.hash || null },
        generation: {
          startedAt: now,
          lockedBy,
          lease: { expiresAt: new Date(now.getTime() + CALENDAR_LEASE_MS) },
          runAttempts: 1,
          progress: { totalPosts: total, plannedPosts: 0, totalBatches: total, completedBatches: 0 },
          promptVersion: POST_DETAIL_PROMPT_VERSION,
        },
        generatedBy: userId || null,
      });
    } catch (error) {
      if (isInFlightConflict(error)) return fail('CALENDAR_BUSY', 'Another calendar is being written for this project. Wait for it to finish, or stop it on the calendar page.');
      if (error?.code !== 11000) throw error;
    }
  }
  if (!doc) return fail('CONFLICT', 'Another calendar started at the same time. Please try again.');

  const reservation = await reserveCalendarQuota({ userId, projectId: pid, calendarId, posts: total, now });
  if (!reservation.success) {
    await SocialContentCalendar.deleteOne({ _id: doc._id, status: 'generating' });
    return { success: false, error: reservation.error };
  }
  LoggerUtil.info('[SOCIAL_CALENDAR_V5] Writing posts', { projectId: String(projectId), calendarId: String(doc._id), monthPlanId: String(plan._id), version: doc.version, totalPosts: total });

  // starting afresh replaces any unfinished calendar of this project (never the last READY one)
  const older = await SocialContentCalendar.find({ project_id: pid, status: 'partial', version: { $lt: doc.version } }).select('_id').lean();
  if (older.length) {
    await SocialContentCalendar.updateMany({ _id: { $in: older.map((o) => o._id) }, status: 'partial' }, { $set: { status: 'cancelled', 'generation.finishedAt': now } });
    await SocialContentCalendarItem.deleteMany({ calendar_id: { $in: older.map((o) => o._id) } });
    await pruneHistory(pid);
  }

  await launchRun(doc._id, lockedBy, { background });
  return { success: true, started: true, alreadyStarted: false, posts: toApiPosts(await SocialContentCalendar.findById(doc._id).lean()) };
}

const sameValue = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/**
 * Regenerates ONE post of the current v5 calendar. body: { expectedRevision, overwriteEdited? }.
 * Only this item changes (a conditional write on its revision); every other item, revision and approval stays as it is.
 */
export async function regenerateV5Post(projectId, userId, itemId, body = {}) {
  if (!isCalendarV5Enabled()) return disabled();
  const { expectedRevision, overwriteEdited = false } = body || {};
  if (!Number.isInteger(expectedRevision) || expectedRevision < 0) return fail('INVALID_FIELD', 'expectedRevision is required (the revision of the post you are changing).', { field: 'expectedRevision' });
  if (typeof overwriteEdited !== 'boolean') return fail('INVALID_FIELD', 'overwriteEdited must be true or false.', { field: 'overwriteEdited' });
  if (!mongoose.Types.ObjectId.isValid(itemId)) return fail('NOT_FOUND', 'That post was not found.');
  const pid = toId(projectId);

  const item = await SocialContentCalendarItem.findOne({ _id: toId(itemId), project_id: pid }).lean();
  if (!item) return fail('NOT_FOUND', 'That post was not found.');
  const calendar = await SocialContentCalendar.findOne({ project_id: pid, status: 'ready' }).sort({ version: -1 }).lean();
  if (!calendar || String(calendar._id) !== String(item.calendar_id)) return fail('CALENDAR_ARCHIVED', 'This post belongs to an earlier version of the calendar, which is read-only.');
  if (calendar.engine !== 'v5') return fail('NOT_V5', 'This post was planned by the earlier calendar. Use its own Regenerate.');
  if (!V5_FORMATS.includes(item.format)) return fail('FORMAT_NOT_SUPPORTED', 'Only Static and Carousel posts can be rewritten here.');
  const pubs = [...(await loadPublicationSummaries(projectId, item.publicationIds)).values()];
  if (item.status === 'cancelled' || isItemHardLocked(item, pubs)) return fail('ITEM_LOCKED', 'This post can no longer be changed.');
  if (item.revision !== expectedRevision) return fail('ITEM_CONFLICT', 'This post was changed somewhere else. Review the latest version and try again.', { item: toApiItem(item, pubs) });
  if (item.approvalId || pubs.some((p) => p.status !== 'cancelled')) return fail('POST_APPROVED', 'This post is approved. Edit its wording yourself (it will need approving again), so an AI rewrite never replaces approved words unseen.');
  const hit = (item.editedFields || []).filter((f) => V5_WRITTEN_FIELDS.includes(f));
  if (hit.length && !overwriteEdited) return fail('EDITED_FIELDS', `You have edited the ${hit.map((f) => LABELS[f]).join(', ')}. Writing the post again would replace your changes.`, { editedFields: hit });

  const plan = calendar.monthPlanId ? await SocialMonthPlan.findOne({ _id: calendar.monthPlanId, project_id: pid }).lean() : null;
  if (!plan) return fail('NO_MONTH_PLAN', 'The month plan this calendar was written from is no longer available.');
  const strategyDoc = await SocialAIStrategy.findOne({ _id: calendar.strategy.id, project_id: pid }).lean();
  if (!strategyDoc?.strategy || !strategyDoc.profileSnapshot?.data) return fail('NO_STRATEGY', 'The strategy this calendar was planned from is no longer available.');
  const provider = getProvider();
  if (!provider.isAvailable()) return fail('AI_UNAVAILABLE', CALENDAR_FAILURE_MESSAGES.AI_UNAVAILABLE);

  const row = rowFromItem(item, plan.rows.find((r) => r.slot === item.slot));
  let written;
  let ctx;
  try {
    ctx = await buildPlanningContext(strategyDoc, projectId);
    const others = await SocialContentCalendarItem.find({ calendar_id: calendar._id, project_id: pid, _id: { $ne: item._id }, status: { $ne: 'cancelled' } }).select('topic').lean();
    const current = { headline: item.onCreativeText, caption: item.caption, scene: item.postDetails?.scene || null };
    written = await writeOnePost({ ctx, plan, row, otherTopics: others.map((o) => o.topic), current, provider });
  } catch (error) {
    const failure = calendarFailureFor(error);
    LoggerUtil.error('[SOCIAL_CALENDAR_V5] Post rewrite failed', { providerCode: error?.code || null }, { projectId: String(projectId), itemId: String(itemId), failureCode: failure.code });
    return fail(failure.code, failure.message);
  }

  const fields = itemFieldsFromPost(written.post, row, { strategy: ctx.strategy, category: ctx.snapshotData.business?.category, monthPlanId: plan._id, warnings: written.warnings });
  const $set = { updatedBy: toId(userId) };
  for (const f of V5_WRITTEN_FIELDS) $set[f] = fields[f];
  $set.deliverable = fields.deliverable;
  $set.postDetails = fields.postDetails;
  if (V5_WRITTEN_FIELDS.every((f) => sameValue(item[f], $set[f]))) {
    return { success: true, item: toApiItem(item, pubs), unchanged: true, warnings: written.warnings };
  }
  const editedFields = (item.editedFields || []).filter((f) => !V5_WRITTEN_FIELDS.includes(f));
  $set.editedFields = editedFields;
  $set.status = editedFields.length ? 'edited' : 'planned';
  $set.planApprovedAt = null;
  $set.planApprovedBy = null;

  const doc = await SocialContentCalendarItem.findOneAndUpdate(
    { _id: item._id, project_id: pid, calendar_id: calendar._id, revision: expectedRevision, status: { $ne: 'cancelled' }, approvalId: null },
    { $set, $inc: { revision: 1 } },
    { returnDocument: 'after', runValidators: true },
  ).lean();
  if (!doc) {
    const fresh = await SocialContentCalendarItem.findOne({ _id: item._id, project_id: pid }).lean();
    return fail('ITEM_CONFLICT', 'This post was changed while it was being rewritten. Nothing was overwritten; review the latest version.', { item: fresh ? toApiItem(fresh, pubs) : null });
  }
  LoggerUtil.info('[SOCIAL_CALENDAR_V5] Post rewritten', { projectId: String(projectId), itemId: String(itemId), revision: doc.revision, inputTokens: written.spent.inputTokens, outputTokens: written.spent.outputTokens });
  return { success: true, item: toApiItem(doc, pubs), warnings: written.warnings };
}

export default { startWritingPosts, regenerateV5Post, postsStateFor, toApiPosts, V5_WRITTEN_FIELDS };
