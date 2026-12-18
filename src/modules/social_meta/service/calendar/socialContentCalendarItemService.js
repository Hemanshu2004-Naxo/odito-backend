import mongoose from 'mongoose';
import SocialContentCalendar from '../../model/SocialContentCalendar.js';
import SocialContentCalendarItem, { ASSET_TYPES } from '../../model/SocialContentCalendarItem.js';
import SocialAIStrategy from '../../model/SocialAIStrategy.js';
import { findProfile } from '../socialBusinessProfileService.js';
import { listActiveProducts } from '../socialProductService.js';
import { MARKETING_OBJECTIVES, KPIS_BY_OBJECTIVE } from '../aiStrategy/strategyOutputSchema.js';
import { startContentGeneration } from '../aiContent/socialContentGenerationService.js';
import { PLATFORM_TEXT_LIMITS, MAX_HASHTAGS } from '../aiContent/contentConfig.js';
import {
  toApiItem, buildPlanningContext, connectedPlatforms, latestReadyStrategy, getCalendarProvider, calendarFailureFor,
} from './socialContentCalendarService.js';
import { planSummaryOf } from './calendarPlanningContext.js';
import { validateItemInput, defaultContentType, isItemHardLocked, FORMAT_SUPPORT, REGEN_FIELDS, USER_LIMITS, APPROVED_INPUT_FIELDS, PRINTED_FIELDS } from './calendarItemRules.js';
import { loadPublicationSummaries, linkPublicationToItem } from './calendarItemLinks.js';
import { createPublication, submitContentForApproval, cancelPublication, sameCaptionKey } from '../socialPublishingService.js';
import { getApprovalSettings } from '../approvalWorkflow.js';
import {
  approvalInputsOf, approvalProblem, recordApproval, loadApproval, ensureLinkedPosts, withdrawLinkedPosts, coverTextOf, slideTextsOf, webAddressNote,
} from './postApproval.js';
import { UPGRADE_SYSTEM, UPGRADE_TOOL_NAME, upgradeToolSchema, upgradeUserPrompt, validateUpgrade } from './designPlanUpgrade.js';
import { buildCalendarToolSchema, validateCalendarBatch, PURCHASE_CTA_RE } from './calendarOutputSchema.js';
import { buildSystemPrompt, buildUserPrompt } from './calendarPromptBuilder.js';
import { CALENDAR_MAX_REPAIR_ATTEMPTS, CALENDAR_MAX_ITEMS } from './calendarConfig.js';
import { formatDate } from './calendarPlanner.js';
import User from '../../../user/model/User.js';
import { LoggerUtil } from '../../../../utils/LoggerUtil.js';

/**
 * socialContentCalendarItemService - the workspace for ONE planned post: read, edit, approve the PLAN, regenerate the
 * plan with AI, and hand it to the existing content generator.
 *
 * What this service is, and is not:
 *   - It edits PLANNING data (what the post is about, its platforms / format / date, the planned copy). A planning date is
 *     not a schedule; nothing here schedules, publishes, approves content or design, or talks to Meta.
 *   - "Approve" means PLAN approval. It sets the item's own planning status; it never touches a SocialPublication, so it
 *     can never make anything publishable. Content and design approval stay in the existing approval workflow.
 *   - "Generate content" calls the EXISTING single-post generator (service/aiContent) with the item as the plan, which
 *     creates a real SocialPublication draft and submits it to the existing content approval workflow; the draft is linked
 *     back to the item. There is no second publication system.
 *
 * Safety:
 *   - Every query is scoped by the authenticated project; an item id / product id / service id from the client is only ever
 *     used inside such a query or checked against the project's own catalog.
 *   - Only an explicit whitelist of fields can be written (calendarItemRules); status, publications, strategy pin and
 *     project are never client-writable.
 *   - Every write names the revision it was based on (optimistic concurrency); a stale one is refused with the current item.
 *   - Items of a replaced calendar version are read-only history; items whose publications are scheduled / published are locked.
 *   - A person's edits are remembered (editedFields) and an AI regeneration will not overwrite them without confirmation.
 */

const toId = (id) => (mongoose.Types.ObjectId.isValid(id) ? new mongoose.Types.ObjectId(id) : null);
const fail = (code, message, extra = {}) => ({ success: false, error: { code, message, ...extra } });
const MAX_ITEMS_PER_CALENDAR = CALENDAR_MAX_ITEMS;
const REGEN_LABELS = { topic: 'topic', angle: 'angle', hook: 'hook', caption: 'caption', hashtags: 'hashtags', captionDirection: 'caption direction', primaryCta: 'call to action', creativeDirection: 'creative direction', contentBrief: 'content brief', engagementPrompt: 'engagement prompt', onCreativeText: 'text on the creative', slideTexts: 'carousel slides' };

// ── context ──────────────────────────────────────────────────────────────────

/** The current (latest ready) calendar of a project - the only one whose items can be edited. */
const currentCalendar = (projectId) => SocialContentCalendar.findOne({ project_id: toId(projectId), status: 'ready' }).sort({ version: -1 }).lean();

/** The business's ACTIVE catalog as editing may reference it (live, not the snapshot: a person can pick what exists today). */
async function liveCatalog(projectId) {
  const [profile, products] = await Promise.all([findProfile(projectId), listActiveProducts(projectId)]);
  const services = (profile?.services || []).filter((s) => (s.status || 'active') === 'active');
  return {
    businessModel: profile?.businessModel || null,
    services: new Map(services.map((s) => [String(s._id).toLowerCase(), s.name])),
    products: new Map(products.map((p) => [String(p.id).toLowerCase(), { name: p.name, mediaIds: new Set((p.images || []).map((i) => String(i.mediaId).toLowerCase())) }])),
    servicesList: services.map((s) => ({ id: String(s._id), name: s.name })),
    productsList: products.map((p) => ({ id: p.id, name: p.name, images: (p.images || []).map((i) => ({ mediaId: i.mediaId, url: i.url, altText: i.altText || '', isPrimary: !!i.isPrimary })) })),
  };
}

/**
 * Loads what an edit needs. With an `itemId`, the item must exist IN THIS PROJECT and belong to the current calendar.
 * @returns {{ ok: true, calendar, item, pubs, strategyDoc, strategy, connected, catalog } | { ok: false, error }}
 */
async function loadContext(projectId, itemId = null, { catalog = true } = {}) {
  const pid = toId(projectId);
  const calendar = await currentCalendar(projectId);
  let item = null;
  if (itemId !== null) {
    const iid = toId(itemId);
    if (!iid) return { ok: false, error: fail('NOT_FOUND', 'That calendar item was not found.').error };
    item = await SocialContentCalendarItem.findOne({ _id: iid, project_id: pid }).lean();
    if (!item) return { ok: false, error: fail('NOT_FOUND', 'That calendar item was not found.').error };
    if (!calendar || String(item.calendar_id) !== String(calendar._id)) return { ok: false, error: fail('CALENDAR_ARCHIVED', 'This item belongs to an earlier version of the calendar, which is read-only. Open the current calendar to edit.').error };
  }
  if (!calendar) return { ok: false, error: fail('NO_CALENDAR', 'Create a content calendar first.').error };
  const strategyDoc = await SocialAIStrategy.findOne({ _id: calendar.strategy.id, project_id: pid }).lean();
  if (!strategyDoc?.strategy) return { ok: false, error: fail('NO_STRATEGY', 'The strategy this calendar was planned from is no longer available. Regenerate the calendar.').error };
  const [connected, cat] = await Promise.all([connectedPlatforms(projectId), catalog ? liveCatalog(projectId) : null]);
  const pubs = item ? [...(await loadPublicationSummaries(projectId, item.publicationIds)).values()] : [];
  return { ok: true, calendar, item, pubs, strategyDoc, strategy: strategyDoc.strategy, connected, catalog: cat };
}

const validationContext = (c, today) => ({
  calendar: { startDate: c.calendar.config.startDate, endDate: c.calendar.config.endDate },
  today: today || formatDate(Date.now()),
  strategy: c.strategy,
  connected: c.connected,
  catalog: c.catalog,
  platformsWithPublication: new Set(c.pubs.filter((p) => p.status !== 'cancelled').map((p) => p.platform)),
});

const checkEditable = (c) => {
  if (c.item.status === 'cancelled') return fail('ITEM_LOCKED', 'This item was cancelled and can no longer be edited.');
  if (isItemHardLocked(c.item, c.pubs)) return fail('ITEM_LOCKED', 'This post is publishing or already published, so it can no longer be edited.');
  return null;
};

const validRevision = (v) => Number.isInteger(v) && v >= 0;
const needRevision = () => fail('INVALID_FIELD', 'expectedRevision is required (the revision of the item you are editing).', { field: 'expectedRevision' });

const conflict = async (projectId, itemId) => {
  const fresh = await SocialContentCalendarItem.findOne({ _id: toId(itemId), project_id: toId(projectId) }).lean();
  if (!fresh) return fail('NOT_FOUND', 'That calendar item was not found.');
  const pubs = [...(await loadPublicationSummaries(projectId, fresh.publicationIds)).values()];
  return fail('ITEM_CONFLICT', 'This item was changed somewhere else (another tab or person). Review the latest version and try again.', { item: toApiItem(fresh, pubs) });
};

/** Keeps the calendar's own summary (size, pillar mix, platform counts) true after items change. Never throws: it is a derived view. */
export async function recomputePlanSummary(projectId, calendarId) {
  try {
    const cal = await SocialContentCalendar.findOne({ _id: calendarId, project_id: toId(projectId) }).lean();
    if (!cal) return;
    const items = await SocialContentCalendarItem.find({ calendar_id: calendarId, project_id: toId(projectId), status: { $ne: 'cancelled' } }).select('contentPillar platforms').lean();
    const summary = planSummaryOf(items, cal.plan?.pillarDistribution);
    await SocialContentCalendar.updateOne({ _id: calendarId, project_id: toId(projectId) }, { $set: { 'plan.totalItems': summary.totalItems, 'plan.pillarDistribution': summary.pillarDistribution, 'plan.platformCounts': summary.platformCounts } });
  } catch (error) {
    LoggerUtil.warn('[SOCIAL_CALENDAR] Could not refresh the plan summary', { message: error.message });
  }
}

const respond = async (projectId, doc, extra = {}) => {
  const pubs = [...(await loadPublicationSummaries(projectId, doc.publicationIds)).values()];
  return { success: true, item: toApiItem(doc, pubs), ...extra };
};

/**
 * What a change did to the PLAN APPROVAL, in the response, so no client has to guess: `approvalStatus` is the state after the change,
 * `approvalRevoked` / `requiresReapproval` say it was withdrawn by this change, `contentLinked` that a post already exists for the plan
 * (an approval is then never withdrawn: the post keeps its own reviewed caption).
 */
const approvalOutcome = (doc, { revoked = false } = {}) => ({
  approvalStatus: doc.approvalId || doc.status === 'plan_approved' ? 'approved' : 'not_approved',
  approvalRevoked: revoked,
  requiresReapproval: revoked,
  contentLinked: (doc.publicationIds || []).length > 0,
});

/** A stored value and an AI value compared as the editor would see them: blank = missing, platform copy by its four fields. */
const canonicalValue = (v) => {
  if (v === undefined || v === null) return '';
  if (Array.isArray(v)) return v.map((x) => (x && typeof x === 'object' ? { platform: x.platform ?? '', caption: x.caption ?? '', primaryCta: x.primaryCta ?? '', hashtags: [...(x.hashtags || [])] } : canonicalValue(x)));
  return typeof v === 'string' ? v.trim() : v;
};
const sameValue = (a, b) => JSON.stringify(canonicalValue(a)) === JSON.stringify(canonicalValue(b));

// ── reads ────────────────────────────────────────────────────────────────────

/** Everything the editor needs to offer real choices: the strategy's pillars and hooks, the live catalog (with product images), formats per platform, connection state. */
export async function getItemOptions(projectId, { userId = null } = {}) {
  const c = await loadContext(projectId);
  if (!c.ok) return { success: false, error: c.error };
  const { strategy, catalog, connected, calendar } = c;
  return {
    success: true,
    calendar: { id: String(calendar._id), version: calendar.version, startDate: calendar.config.startDate, endDate: calendar.config.endDate },
    // Planning vs. publishing: an item has a DATE; the exact time is chosen when its post is scheduled (behind the approvals). These are what the
    // strategy suggests - free text written by the AI, never parsed into a schedule - and the account's own time zone, for display only.
    scheduling: { timeWindows: [...(strategy.postingStrategy?.recommendedTimeWindows || [])], timezone: userId ? ((await User.findById(toId(userId)).select('timezone').lean())?.timezone || null) : null },
    pillars: (strategy.contentPillars || []).map((p) => ({ name: p.name, purpose: p.purpose || '' })),
    hooks: (strategy.workingHooks || []).map((h, index) => ({ index, hook: h.hook, category: h.category })),
    objectives: MARKETING_OBJECTIVES.map((value) => ({ value, kpis: [...KPIS_BY_OBJECTIVE[value]] })),
    ctas: { preferred: [...(strategy.ctaStrategy?.preferredCTAs || [])], byObjective: (strategy.ctaStrategy?.byObjective || []).map((e) => ({ objective: e.objective, ctas: [...e.ctas] })) },
    formats: { facebook: [...FORMAT_SUPPORT.facebook], instagram: [...FORMAT_SUPPORT.instagram] },
    platforms: ['facebook', 'instagram'].map((p) => ({ platform: p, connected: !!connected[p], inStrategy: (strategy.platformStrategy || []).some((s) => s.platform === p) })),
    businessModel: catalog.businessModel,
    services: catalog.servicesList,
    products: catalog.productsList,
    assetTypes: [...ASSET_TYPES],
    limits: { fields: { ...USER_LIMITS }, caption: { ...PLATFORM_TEXT_LIMITS }, hashtags: { ...MAX_HASHTAGS } },
  };
}

export async function getItem(projectId, itemId) {
  const pid = toId(projectId);
  const iid = toId(itemId);
  if (!iid) return fail('NOT_FOUND', 'That calendar item was not found.');
  const doc = await SocialContentCalendarItem.findOne({ _id: iid, project_id: pid }).lean();
  if (!doc) return fail('NOT_FOUND', 'That calendar item was not found.');
  return respond(projectId, doc);
}

// ── edit ─────────────────────────────────────────────────────────────────────

const failFrom = (errors) => {
  const first = errors[0];
  return fail(first.code, first.message, { field: first.field, fields: Object.fromEntries(errors.map((e) => [e.field, e.message])) });
};

/**
 * Saves a person's edit of one item atomically (one conditional update). `body` carries the fields to change plus
 * `expectedRevision`; nothing else is read from the client.
 */
export async function updateItem(projectId, userId, itemId, body = {}, { today } = {}) {
  const { expectedRevision, confirmUnschedule, ...fields } = body || {};
  if (!validRevision(expectedRevision)) return needRevision();
  const c = await loadContext(projectId, itemId);
  if (!c.ok) return { success: false, error: c.error };
  const blocked = checkEditable(c);
  if (blocked) return blocked;

  const result = validateItemInput(fields, { current: c.item, ctx: validationContext(c, today) });
  if (!result.ok) return failFrom(result.errors);
  if (!result.changed.length) {
    if (c.item.revision !== expectedRevision) return conflict(projectId, itemId);
    return respond(projectId, c.item, { changed: [] });
  }

  const livePubs = c.pubs.filter((p) => p.status !== 'cancelled');
  const hasContent = livePubs.length > 0;
  const edited = [...new Set([...(c.item.editedFields || []), ...result.edited])];
  const $set = { ...result.set, updatedBy: toId(userId), editedFields: edited };
  // Only a change to what was APPROVED (wording, image text, format, platforms, product photos...) needs approving again. The planned date,
  // notes or KPI can change without touching an approval.
  const approvedChanged = result.changed.some((f) => APPROVED_INPUT_FIELDS.includes(f));
  const wasApproved = c.item.status === 'plan_approved' || !!c.item.approvalId || hasContent;
  const withdraws = approvedChanged && wasApproved;
  if (withdraws) {
    // A scheduled post would lose its schedule: say so first, and only go on when the person confirmed it.
    const scheduled = livePubs.filter((p) => p.status === 'scheduled');
    if (scheduled.length && confirmUnschedule !== true) {
      return fail('SCHEDULE_WILL_BE_CANCELLED', `This post is scheduled (${scheduled.map((p) => `${p.platform === 'facebook' ? 'Facebook' : 'Instagram'} ${p.scheduledAt}`).join(', ')}). Saving this change cancels the schedule: the post must be approved, designed if needed, and scheduled again. The scheduled version will not be published.`, { scheduled: scheduled.map((p) => ({ platform: p.platform, scheduledAt: p.scheduledAt, timezone: p.timezone })) });
    }
    Object.assign($set, { status: 'edited', planApprovedAt: null, planApprovedBy: null, approvalId: null, approvedRevision: null });
  } else if (!wasApproved && approvedChanged) {
    $set.status = 'edited';
  }

  const doc = await SocialContentCalendarItem.findOneAndUpdate(
    { _id: c.item._id, project_id: toId(projectId), calendar_id: c.calendar._id, revision: expectedRevision, status: { $ne: 'cancelled' } },
    { $set, $inc: { revision: 1 } },
    { returnDocument: 'after', runValidators: true },
  ).lean();
  if (!doc) return conflict(projectId, itemId);

  // The linked posts lose their approval (and any schedule) right after the item records the edit; a post that the scheduler claimed in
  // between is reported (it was already publishing - the cancellation did not happen for it).
  let withdrawal = { withdrawn: [], failed: [] };
  if (withdraws && hasContent) {
    withdrawal = await withdrawLinkedPosts({ projectId, userId, publicationIds: livePubs.map((p) => p.id), printedChanged: result.changed.some((f) => PRINTED_FIELDS.includes(f)) });
  }

  if (result.changed.includes('contentPillar') || result.changed.includes('platforms')) await recomputePlanSummary(projectId, c.calendar._id);
  return respond(projectId, doc, {
    changed: result.changed,
    ...approvalOutcome(doc, { revoked: withdraws }),
    scheduleCancelled: withdrawal.withdrawn.filter((w) => w.wasScheduled).map((w) => ({ platform: w.platform, previousScheduledAt: w.previousScheduledAt })),
    notWithdrawn: withdrawal.failed,
  });
}

/** A manual item: the same model, planned by a person, attached to the current calendar. */
export async function createItem(projectId, userId, body = {}, { today } = {}) {
  const c = await loadContext(projectId, null);
  if (!c.ok) return { success: false, error: c.error };
  const count = await SocialContentCalendarItem.countDocuments({ calendar_id: c.calendar._id, project_id: toId(projectId) });
  if (count >= MAX_ITEMS_PER_CALENDAR) return fail('LIMIT_REACHED', `A calendar can hold at most ${MAX_ITEMS_PER_CALENDAR} posts.`);

  const { contentType, ...fields } = body || {};
  const result = validateItemInput(fields, { current: null, ctx: validationContext({ ...c, pubs: [] }, today) });
  if (!result.ok) return failFrom(result.errors);
  const next = result.next;
  const mix = (c.strategy.contentMix || []).filter((m) => m.percentage > 0).map((m) => m.type);
  if (contentType !== undefined && (typeof contentType !== 'string' || !mix.includes(contentType))) return fail('INVALID_FIELD', `contentType must be one of your strategy's content-mix types: ${mix.join(', ')}.`, { field: 'contentType' });
  const last = await SocialContentCalendarItem.findOne({ calendar_id: c.calendar._id, project_id: toId(projectId) }).sort({ order: -1 }).select('order').lean();

  const doc = await SocialContentCalendarItem.create({
    project_id: toId(projectId),
    calendar_id: c.calendar._id,
    strategyId: c.calendar.strategy.id,
    strategyVersion: c.calendar.strategy.version,
    profileSnapshotHash: c.calendar.strategy.profileSnapshotHash || null,
    order: (last?.order ?? -1) + 1,
    contentDate: result.set.contentDate,
    dayOfWeek: result.set.dayOfWeek,
    platforms: next.platforms,
    format: next.format,
    contentPillar: next.contentPillar,
    contentType: contentType || defaultContentType(next.objective, c.strategy),
    objective: next.objective,
    primaryKpi: next.primaryKpi,
    targetAudience: next.targetAudience,
    serviceId: result.set.serviceId ?? null,
    serviceName: result.set.serviceName ?? null,
    productId: result.set.productId ?? null,
    productName: result.set.productName ?? null,
    occasion: next.occasion,
    topic: next.topic,
    angle: next.angle,
    hook: next.hook,
    hookRef: result.set.hookRef ?? null,
    onCreativeText: next.onCreativeText,
    creativeDirection: next.creativeDirection,
    contentBrief: next.contentBrief,
    captionDirection: next.captionDirection,
    caption: next.caption,
    hashtags: next.hashtags,
    platformContent: next.platformContent,
    primaryCta: next.primaryCta,
    engagementPrompt: next.engagementPrompt,
    requiredAssets: next.requiredAssets,
    selectedMediaIds: next.selectedMediaIds,
    requiresReview: next.requiresReview,
    approvalNotes: next.approvalNotes,
    footerDisclaimer: next.footerDisclaimer,
    status: 'planned',
    isManual: true,
    updatedBy: toId(userId),
  });
  await recomputePlanSummary(projectId, c.calendar._id);
  return respond(projectId, doc.toObject());
}

// ── plan approval ────────────────────────────────────────────────────────────

const APPROVABLE_ITEM_STATUSES = ['planned', 'edited', 'draft', 'plan_approved'];

/**
 * "Approve post": a person approves exactly what they see for this post (both platforms' captions and hashtags, the text on the image or
 * slides, format, creative direction, product photos). Records it immutably (SocialPostApproval) and makes ONE linked post per platform
 * from it, approved by this person - ready for its design (or for a separate wording review when the project asks for one).
 *
 * Safe to repeat: a double click or a retried request finds the approval already recorded and changes nothing (one post per platform:
 * a unique link key). `keepDesign` (re-approval after a caption-only edit) keeps an existing design that still matches the printed text.
 * Never schedules or publishes; no account is needed.
 */
export async function approvePost(projectId, userId, itemId, { expectedRevision, keepDesign = false } = {}, { today } = {}) {
  if (!validRevision(expectedRevision)) return needRevision();
  if (typeof keepDesign !== 'boolean') return fail('INVALID_FIELD', 'keepDesign must be true or false.', { field: 'keepDesign' });
  const c = await loadContext(projectId, itemId);
  if (!c.ok) return { success: false, error: c.error };
  const blocked = checkEditable(c);
  if (blocked) return blocked;
  const settings = await getApprovalSettings(projectId);
  const deps = { createPublication, sameCaption: (a, b) => sameCaptionKey(a) === sameCaptionKey(b) };

  // Already approved (a double click, a second tab, a retry): nothing new is recorded; the linked posts are made sure of.
  if (c.item.approvalId) {
    const approval = await loadApproval(projectId, c.item.approvalId);
    if (approval) {
      const posts = await ensureLinkedPosts({ projectId, userId, item: c.item, approval, settings, keepDesign, ...deps });
      const fresh = await SocialContentCalendarItem.findOne({ _id: c.item._id, project_id: toId(projectId) }).lean();
      return respond(projectId, fresh, { alreadyApproved: true, approval: toApiApproval(approval), posts });
    }
  }
  if (c.item.revision !== expectedRevision) return conflict(projectId, itemId);
  if (!APPROVABLE_ITEM_STATUSES.includes(c.item.status)) return fail('NOT_APPROVABLE', 'Posts were already created from this plan. Review them in Review.');

  // An incomplete or inconsistent post cannot be approved: the stored values are checked by the same rules as an edit, then the snapshot.
  const check = validateItemInput({}, { current: c.item, ctx: validationContext(c, today) });
  if (!check.ok) return failFrom(check.errors);
  const latest = await latestReadyStrategy(projectId);
  if (!latest || String(latest._id) !== String(c.item.strategyId)) return fail('STRATEGY_CHANGED', 'Your strategy has changed since this calendar was planned. Regenerate the calendar before approving posts from it.');
  const { inputs, printedKey } = approvalInputsOf(c.item);
  const ctx = await buildPlanningContext(c.strategyDoc, projectId);
  const problem = approvalProblem(inputs, { prohibitedPhrases: ctx.prohibitedPhrases });
  if (problem) return fail(problem.code, problem.message, { field: problem.field });

  const approval = await recordApproval({ projectId, item: c.item, userId, inputs, printedKey, revision: expectedRevision });
  // The item moves to approved at exactly the revision the person saw. The defaults that were approved (cover text, slide list) are
  // written into the item so the editor shows exactly what was approved.
  const $set = { status: 'plan_approved', planApprovedAt: approval.approvedAt, planApprovedBy: toId(userId), updatedBy: toId(userId), approvalId: approval._id, approvedRevision: expectedRevision + 1 };
  if (inputs.format === 'carousel' && !(c.item.slideTexts || []).length) $set.slideTexts = inputs.slideTexts;
  if (inputs.format !== 'text_post' && !c.item.onCreativeText) $set.onCreativeText = inputs.coverText;
  const doc = await SocialContentCalendarItem.findOneAndUpdate(
    { _id: c.item._id, project_id: toId(projectId), calendar_id: c.calendar._id, revision: expectedRevision, status: { $in: APPROVABLE_ITEM_STATUSES } },
    { $set, $inc: { revision: 1 } },
    { returnDocument: 'after' },
  ).lean();
  if (!doc) {
    const now = await SocialContentCalendarItem.findOne({ _id: c.item._id, project_id: toId(projectId) }).lean();
    if (now && String(now.approvalId || '') === String(approval._id)) return respond(projectId, now, { alreadyApproved: true, approval: toApiApproval(approval) });
    return conflict(projectId, itemId);
  }
  const posts = await ensureLinkedPosts({ projectId, userId, item: doc, approval, settings, keepDesign, ...deps });
  LoggerUtil.info('[SOCIAL_POST_APPROVAL] post approved', { projectId: String(projectId), itemId: String(itemId), approvalId: String(approval._id), revision: expectedRevision, separateWordingReview: settings.separateWordingReview });
  const fresh = await SocialContentCalendarItem.findOne({ _id: doc._id, project_id: toId(projectId) }).lean();
  const note = webAddressNote(inputs);
  return respond(projectId, fresh, { approval: toApiApproval(approval), posts, separateWordingReview: settings.separateWordingReview, ...(note ? { notes: [note] } : {}) });
}

/** The approval record as the client sees it: who approved what, when (the exact inputs). */
export function toApiApproval(a) {
  if (!a) return null;
  return {
    id: String(a._id), revision: a.revision, approvedAt: a.approvedAt, approvedBy: a.approvedBy ? String(a.approvedBy) : null, source: a.source,
    printedKey: a.printedKey,
    inputs: {
      ...a.inputs,
      productId: a.inputs.productId ? String(a.inputs.productId) : null,
      selectedMediaIds: (a.inputs.selectedMediaIds || []).map(String),
      copy: (a.inputs.copy || []).map((x) => ({ platform: x.platform, caption: x.caption, hashtags: [...(x.hashtags || [])], text: x.text })),
    },
  };
}

/** The approval record of an item (or null when it is not approved / was approved before these records existed). */
export async function getItemApproval(projectId, itemId, { userId = null } = {}) {
  const iid = toId(itemId);
  if (!iid) return fail('NOT_FOUND', 'That calendar item was not found.');
  const item = await SocialContentCalendarItem.findOne({ _id: iid, project_id: toId(projectId) }).select('approvalId').lean();
  if (!item) return fail('NOT_FOUND', 'That calendar item was not found.');
  const approval = toApiApproval(await loadApproval(projectId, item.approvalId));
  if (approval?.approvedBy && mongoose.Types.ObjectId.isValid(approval.approvedBy)) {
    const user = await User.findById(approval.approvedBy).select('firstName lastName').lean();
    approval.approvedByName = user ? `${user.firstName || ''} ${user.lastName || ''}`.trim() || null : null;
  }
  if (approval) approval.approvedByYou = !!userId && approval.approvedBy === String(userId);
  return { success: true, approval };
}

/** The old plan-approval endpoint is "Approve post" now (one approval, not three). */
export const approveItem = approvePost;

// ── remove from calendar ─────────────────────────────────────────────────────

/**
 * "Remove from calendar". A draft is hidden and can be brought back (restoreItem). A scheduled post is only removed after the person
 * confirmed that its schedule is cancelled (it is cancelled first, so it can never publish). A published post stays: it is history.
 */
export async function removeItem(projectId, userId, itemId, { expectedRevision, confirmCancelSchedule = false } = {}) {
  if (!validRevision(expectedRevision)) return needRevision();
  const c = await loadContext(projectId, itemId, { catalog: false });
  if (!c.ok) return { success: false, error: c.error };
  if (c.item.status === 'cancelled') return respond(projectId, c.item, { alreadyRemoved: true });
  if (c.item.revision !== expectedRevision) return conflict(projectId, itemId);
  const live = c.pubs.filter((p) => p.status !== 'cancelled');
  if (live.some((p) => ['published', 'publishing'].includes(p.status))) return fail('POST_PUBLISHED', 'This post is published (or publishing), so it stays in your calendar as history.');
  const scheduled = live.filter((p) => p.status === 'scheduled');
  if (scheduled.length && confirmCancelSchedule !== true) {
    return fail('SCHEDULE_WILL_BE_CANCELLED', `This post is scheduled. Removing it cancels the schedule (${scheduled.map((p) => `${p.platform === 'facebook' ? 'Facebook' : 'Instagram'} ${p.scheduledAt}`).join(', ')}) and it will not be published.`, { scheduled: scheduled.map((p) => ({ platform: p.platform, scheduledAt: p.scheduledAt, timezone: p.timezone })) });
  }
  // the item first (so nothing re-approves it meanwhile), then its posts
  const doc = await SocialContentCalendarItem.findOneAndUpdate(
    { _id: c.item._id, project_id: toId(projectId), revision: expectedRevision, status: { $ne: 'cancelled' } },
    { $set: { status: 'cancelled', removedAt: new Date(), removedBy: toId(userId), removedFromStatus: c.item.status, approvalId: null, approvedRevision: null, updatedBy: toId(userId) }, $inc: { revision: 1 } },
    { returnDocument: 'after' },
  ).lean();
  if (!doc) return conflict(projectId, itemId);
  const cancelled = [];
  const notCancelled = [];
  for (const p of live) {
    // eslint-disable-next-line no-await-in-loop
    const r = await cancelPublication(projectId, p.id, userId);
    if (r.success) cancelled.push({ platform: p.platform, wasScheduled: p.status === 'scheduled' }); else notCancelled.push({ platform: p.platform, code: r.error?.code });
  }
  await recomputePlanSummary(projectId, c.calendar._id);
  LoggerUtil.info('[SOCIAL_CALENDAR] post removed from calendar', { projectId: String(projectId), itemId: String(itemId), cancelled, notCancelled });
  return respond(projectId, doc, { removed: true, cancelledPosts: cancelled, notCancelled, canUndo: true });
}

/** Undo "Remove from calendar": the post comes back as a draft. Its posts were cancelled, so an approved post must be approved again. */
export async function restoreItem(projectId, userId, itemId, { expectedRevision } = {}) {
  if (!validRevision(expectedRevision)) return needRevision();
  const iid = toId(itemId);
  if (!iid) return fail('NOT_FOUND', 'That calendar item was not found.');
  const item = await SocialContentCalendarItem.findOne({ _id: iid, project_id: toId(projectId) }).lean();
  if (!item) return fail('NOT_FOUND', 'That calendar item was not found.');
  if (item.status !== 'cancelled' || !item.removedAt) return fail('NOT_REMOVED', 'This post is not removed.');
  const calendar = await currentCalendar(projectId);
  if (!calendar || String(calendar._id) !== String(item.calendar_id)) return fail('CALENDAR_ARCHIVED', 'This post belongs to an earlier version of the calendar.');
  const back = ['planned', 'edited'].includes(item.removedFromStatus) ? item.removedFromStatus : 'edited';
  const doc = await SocialContentCalendarItem.findOneAndUpdate(
    { _id: item._id, project_id: toId(projectId), revision: expectedRevision, status: 'cancelled' },
    { $set: { status: back, removedAt: null, removedBy: null, removedFromStatus: null, planApprovedAt: null, planApprovedBy: null, updatedBy: toId(userId) }, $inc: { revision: 1 } },
    { returnDocument: 'after' },
  ).lean();
  if (!doc) return conflict(projectId, itemId);
  await recomputePlanSummary(projectId, calendar._id);
  return respond(projectId, doc, { restored: true });
}

/** Takes plan approval back (only while no content exists for the item). */
export async function revokeItemApproval(projectId, userId, itemId, { expectedRevision } = {}) {
  if (!validRevision(expectedRevision)) return needRevision();
  const c = await loadContext(projectId, itemId, { catalog: false });
  if (!c.ok) return { success: false, error: c.error };
  const blocked = checkEditable(c);
  if (blocked) return blocked;
  if (c.item.status !== 'plan_approved') return fail('NOT_APPROVED', 'This plan is not approved.');
  if (c.pubs.some((p) => p.status !== 'cancelled')) return fail('NOT_APPROVABLE', 'Posts were already created from this approval. Edit the post to change it; it will need approving again.');
  const back = (c.item.editedFields || []).length ? 'edited' : 'planned';
  const doc = await SocialContentCalendarItem.findOneAndUpdate(
    { _id: c.item._id, project_id: toId(projectId), revision: expectedRevision, status: 'plan_approved' },
    { $set: { status: back, planApprovedAt: null, planApprovedBy: null, approvalId: null, approvedRevision: null, updatedBy: toId(userId) }, $inc: { revision: 1 } },
    { returnDocument: 'after' },
  ).lean();
  if (!doc) return conflict(projectId, itemId);
  return respond(projectId, doc);
}

/** The per-platform copy after an AI rewrite of the caption and / or the hashtags: rewritten parts come from the AI, the rest stays as it was. */
function mergePlatformCopy(item, result, { caption, hashtags }) {
  const old = new Map((item.platformContent || []).map((p) => [p.platform, p]));
  const ai = new Map((result.platformContent || []).map((p) => [p.platform, p]));
  return item.platforms.map((platform) => {
    const was = old.get(platform) || {};
    const now = ai.get(platform);
    return {
      platform,
      caption: caption ? (now?.caption || '') : (was.caption || ''),
      primaryCta: caption && now ? now.primaryCta : (was.primaryCta || ''),
      hashtags: hashtags ? (now?.hashtags || []) : (was.hashtags || []),
    };
  }).filter((p) => p.caption || p.primaryCta || p.hashtags.length);
}

// ── AI regeneration of the plan of ONE item ──────────────────────────────────

/**
 * Re-plans some fields of one item with AI. The server picks the context (pinned strategy, live catalog, the other
 * items' topics) and validates the answer with the same rules as a whole calendar. Fields a person has edited are not
 * overwritten unless `overwriteEdited` is true; the client asks the user first. Only planning fields are written - never a
 * caption, a design or a publication.
 */
export async function regenerateItem(projectId, userId, itemId, body = {}) {
  const { expectedRevision, fields: requested, overwriteEdited = false } = body || {};
  if (!validRevision(expectedRevision)) return needRevision();
  if (typeof overwriteEdited !== 'boolean') return fail('INVALID_FIELD', 'overwriteEdited must be true or false.', { field: 'overwriteEdited' });
  const fields = requested === undefined ? [...REGEN_FIELDS] : requested;
  if (!Array.isArray(fields) || !fields.length || !fields.every((f) => REGEN_FIELDS.includes(f)) || new Set(fields).size !== fields.length) {
    return fail('INVALID_FIELD', `fields must be a list taken from: ${REGEN_FIELDS.join(', ')}.`, { field: 'fields' });
  }
  const c = await loadContext(projectId, itemId);
  if (!c.ok) return { success: false, error: c.error };
  const blocked = checkEditable(c);
  if (blocked) return blocked;
  if (c.item.revision !== expectedRevision) return conflict(projectId, itemId);
  if (c.item.approvalId || c.pubs.some((p) => p.status !== 'cancelled')) return fail('POST_APPROVED', 'This post is approved. Edit its wording yourself (it will need approving again), so an AI rewrite never replaces approved words unseen.');

  // per-platform copy (captions, CTAs, hashtags) is part of the caption / hashtags: editing it protects them too
  const edited = c.item.editedFields || [];
  const hit = fields.filter((f) => edited.includes(f) || (edited.includes('platformContent') && (f === 'caption' || f === 'hashtags')));
  if (hit.length && !overwriteEdited) {
    return fail('EDITED_FIELDS', `You have edited the ${hit.map((f) => REGEN_LABELS[f]).join(', ')}. Regenerating would replace your changes.`, { editedFields: hit });
  }

  const provider = getCalendarProvider();
  if (!provider.isAvailable()) return fail('AI_UNAVAILABLE', 'Plan regeneration is not available right now. Please try again later.');

  const { item, calendar, strategyDoc } = c;
  let result;
  try {
    const ctx = await buildPlanningContext(strategyDoc, projectId);
    const slot = { index: 0, date: item.contentDate, dayOfWeek: item.dayOfWeek, pillar: item.contentPillar, platforms: [...item.platforms] };
    const others = await SocialContentCalendarItem.find({ calendar_id: calendar._id, project_id: toId(projectId), _id: { $ne: item._id } }).select('topic serviceId productId').lean();
    const planned = { topics: others.map((o) => o.topic.toLowerCase()), services: {}, products: {} };
    others.forEach((o) => {
      if (o.serviceId) planned.services[String(o.serviceId)] = (planned.services[String(o.serviceId)] || 0) + 1;
      if (o.productId) planned.products[String(o.productId)] = (planned.products[String(o.productId)] || 0) + 1;
    });
    const config = { ...calendar.config, platforms: [...item.platforms], distributionMode: 'balanced' };
    const system = buildSystemPrompt();
    const schema = buildCalendarToolSchema({ platforms: item.platforms, hasServices: ctx.catalog.services.size > 0, hasProducts: ctx.catalog.products.size > 0 });
    const current = Object.fromEntries(REGEN_FIELDS.map((f) => [f, item[f]]).filter(([, v]) => v));
    const fixed = { format: item.format, objective: item.objective, content_type: item.contentType, service: item.serviceName, product: item.productName, service_id: item.serviceId ? String(item.serviceId) : null, product_id: item.productId ? String(item.productId) : null };

    let validated = null;
    let feedback = [];
    for (let i = 0; i <= CALENDAR_MAX_REPAIR_ATTEMPTS && !validated; i += 1) {
      const user = buildUserPrompt({
        snapshotData: ctx.snapshotData, strategy: ctx.strategy, config, slots: [slot], progress: { batch: 1, batches: 1 }, planned,
        catalog: { services: ctx.catalogEntries.services, products: ctx.catalogEntries.products }, prohibitedPhrases: ctx.prohibitedPhrases, repairFeedback: feedback,
        regenerate: { fields, current, fixed },
      });
      // eslint-disable-next-line no-await-in-loop
      const out = await provider.generateCalendarPlan({ system, user, schema });
      const check = validateCalendarBatch(out.parsed, {
        slots: [slot], selectedPlatforms: item.platforms, strategy: ctx.strategy, catalog: ctx.catalog,
        prohibitedPhrases: ctx.prohibitedPhrases, allowedFactsText: ctx.allowedFactsText, usedTopics: new Set(planned.topics), allowFlat: ctx.allowFlat === true,
        lenientScenes: i > 0, // picture advice sends it back once; the rewrite is accepted
      });
      if (check.ok) validated = check; else feedback = check.errors.slice(0, 8);
    }
    if (!validated) throw Object.assign(new Error('CALENDAR_INVALID'), { code: 'CALENDAR_INVALID' });
    result = validated.items[0];
  } catch (error) {
    const failure = calendarFailureFor(error);
    LoggerUtil.error('[SOCIAL_CALENDAR] Item regeneration failed', { providerCode: error?.code || null }, { projectId: String(projectId), itemId: String(itemId), failureCode: failure.code });
    return fail(failure.code, failure.message);
  }

  const warnings = [];
  const $set = { updatedBy: toId(userId) };
  for (const f of fields) {
    if (f === 'caption' || f === 'hashtags') { $set[f] = result[f]; continue; }
    if (f === 'slideTexts' && item.format !== 'carousel') continue; // only a carousel has point slides
    if (f === 'primaryCta' && PURCHASE_CTA_RE.test(result.primaryCta) && item.objective !== 'conversion') { warnings.push('The suggested call to action asks for a purchase, which does not suit this post, so it was kept as it was.'); continue; }
    $set[f] = result[f];
  }
  if (fields.includes('hook')) $set.hookRef = result.hookRef ?? null;
  // the design plan follows a new picture idea or new printed words (its accent words and slide scenes belong to them)
  if (result.designPlan && ['creativeDirection', 'onCreativeText', 'slideTexts'].some((f) => fields.includes(f))) $set.designPlan = result.designPlan;
  // the platform versions follow the caption / hashtags that were rewritten (an Instagram caption must not outlive a new shared one)
  const rewroteCopy = fields.includes('caption') || fields.includes('hashtags');
  if (rewroteCopy) $set.platformContent = mergePlatformCopy(item, result, { caption: fields.includes('caption'), hashtags: fields.includes('hashtags') });
  // The AI may land on exactly the words that are already there. When EVERY chosen field is identical, nothing is written: the revision stays,
  // the person's edit markers stay, and an approval stays valid - it is provable from the stored values, not assumed.
  const identical = Object.entries($set).filter(([key]) => key !== 'updatedBy').every(([key, value]) => sameValue(item[key], value));
  if (identical) {
    const current = await SocialContentCalendarItem.findOne({ _id: item._id, project_id: toId(projectId), calendar_id: calendar._id, revision: expectedRevision, status: { $ne: 'cancelled' } }).lean();
    if (!current) return conflict(projectId, itemId); // changed while the AI was working
    return respond(projectId, current, { regenerated: [], unchanged: true, warnings, ...approvalOutcome(current) });
  }

  const editedFields = (item.editedFields || []).filter((f) => !fields.includes(f) && !(rewroteCopy && f === 'platformContent'));
  $set.editedFields = editedFields;
  const hasContent = c.pubs.length > 0;
  if (!hasContent) { $set.status = editedFields.length ? 'edited' : 'planned'; $set.planApprovedAt = null; $set.planApprovedBy = null; }
  if (hasContent && rewroteCopy) warnings.push('A post was already created from this plan. It keeps its own reviewed caption and hashtags; only the plan changed.');

  const doc = await SocialContentCalendarItem.findOneAndUpdate(
    { _id: item._id, project_id: toId(projectId), calendar_id: calendar._id, revision: expectedRevision, status: { $ne: 'cancelled' } },
    { $set, $inc: { revision: 1 } },
    { returnDocument: 'after', runValidators: true },
  ).lean();
  if (!doc) return conflict(projectId, itemId); // edited while the AI was working: nothing was overwritten
  const revoked = !hasContent && item.status === 'plan_approved';
  return respond(projectId, doc, { regenerated: fields.filter((f) => $set[f] !== undefined), warnings, ...approvalOutcome(doc, { revoked }) });
}

// ── content hand-off ─────────────────────────────────────────────────────────

/**
 * The caption a person reviewed in the plan, as it will be posted on ONE platform: that platform's own copy when it has one, else the
 * shared caption (a blank platform field falls back to the shared one - the same rule the editor shows). Hashtags likewise.
 */
export function plannedCopyFor(item, platform) {
  const entry = (item.platformContent || []).find((p) => p.platform === platform);
  const caption = String(entry?.caption || item.caption || '').trim();
  const hashtags = [...((entry?.hashtags?.length ? entry.hashtags : item.hashtags) || [])];
  return { caption, hashtags };
}

/**
 * Turns an APPROVED plan item into a post draft for ONE platform.
 *
 * Two explicit modes, so a person always knows whether a caption will be kept or rewritten:
 *   'plan' (default when the plan has a caption for that platform)
 *        the draft's text IS the caption (and hashtags) the person reviewed, verbatim - no AI call, nothing rewritten, nothing charged.
 *        It is checked against the platform's length / hashtag limits and the business's prohibited phrases and REFUSED (with the
 *        reason) rather than silently shortened. The draft records which plan revision it came from.
 *   'ai'   (default when the plan has no caption for that platform, or when asked for)
 *        the existing single-post generator writes a NEW caption from the plan. The plan's own caption is left untouched; the AI text
 *        becomes a draft in Content Approvals, where it is reviewed before anything is used.
 * Either way the draft enters the existing content approval workflow (which decides review vs. auto-approval) and is linked back to the
 * item. Nothing is designed, scheduled or published here, and the item must be plan-approved with the strategy it was planned from still current.
 */
export async function generateItemContent(projectId, userId, itemId, body = {}) {
  const platform = body?.platform;
  if (typeof platform !== 'string' || !['facebook', 'instagram'].includes(platform)) return fail('INVALID_FIELD', 'platform must be facebook or instagram.', { field: 'platform' });
  if (body?.mode !== undefined && !['plan', 'ai'].includes(body.mode)) return fail('INVALID_FIELD', "mode must be 'plan' (use the caption in this plan) or 'ai' (write a new caption with AI).", { field: 'mode' });
  const c = await loadContext(projectId, itemId, { catalog: false });
  if (!c.ok) return { success: false, error: c.error };
  const blocked = checkEditable(c);
  if (blocked) return blocked;
  const { item } = c;
  if (!c.item.platforms.includes(platform)) return fail('INVALID_FIELD', `This post is not planned for ${platform}.`, { field: 'platform' });
  if (!['plan_approved', 'content_generated'].includes(item.status)) return fail('PLAN_NOT_APPROVED', 'Approve the plan before creating content from it.');
  if (c.pubs.some((p) => p.platform === platform && p.status !== 'cancelled')) return fail('ALREADY_GENERATED', `Content for ${platform === 'facebook' ? 'Facebook' : 'Instagram'} has already been created from this plan.`);
  const latest = await latestReadyStrategy(projectId);
  if (!latest || String(latest._id) !== String(item.strategyId)) return fail('STRATEGY_CHANGED', 'Your strategy has changed since this calendar was generated. Regenerate the calendar before creating content from it.');

  const copy = plannedCopyFor(item, platform);
  const mode = body?.mode || (copy.caption ? 'plan' : 'ai');
  if (mode === 'ai') return startContentGeneration(projectId, userId, { platform, contentPillar: item.contentPillar, objective: item.contentType }, { calendarItemId: item._id });

  // ── 'plan': the reviewed caption, verbatim ──
  if (!validRevision(body.expectedRevision)) return needRevision();
  const label = platform === 'facebook' ? 'Facebook' : 'Instagram';
  if (!copy.caption) return fail('NO_PLAN_CAPTION', `This plan has no ${label} caption to use. Write one in the plan, or choose to have AI write the post.`);
  const text = copy.hashtags.length ? `${copy.caption}\n\n${copy.hashtags.join(' ')}` : copy.caption;
  if (text.length > PLATFORM_TEXT_LIMITS[platform]) return fail('CAPTION_TOO_LONG', `The ${label} caption (with its hashtags) is ${text.length} characters; ${label} posts here can be at most ${PLATFORM_TEXT_LIMITS[platform]}. Shorten it in the plan first - Odito will not cut your words.`);
  if (copy.hashtags.length > MAX_HASHTAGS[platform]) return fail('TOO_MANY_HASHTAGS', `${label} posts here can have at most ${MAX_HASHTAGS[platform]} hashtags; this plan has ${copy.hashtags.length}.`);
  const ctx = await buildPlanningContext(c.strategyDoc, projectId);
  const lowered = text.toLowerCase();
  const banned = ctx.prohibitedPhrases.find((p) => lowered.includes(String(p).toLowerCase()));
  if (banned) return fail('PROHIBITED_PHRASE', `The ${label} caption uses "${banned}", which your business profile says never to use. Edit the caption in the plan first.`);

  // Claim the item at the revision the person saw (one atomic update): a double click, a second tab or an edit made meanwhile gets a
  // conflict instead of a second draft or a draft of text that has since changed.
  const claimed = await SocialContentCalendarItem.findOneAndUpdate(
    { _id: item._id, project_id: toId(projectId), calendar_id: c.calendar._id, revision: body.expectedRevision, status: { $in: ['plan_approved', 'content_generated'] } },
    { $inc: { revision: 1 }, $set: { updatedBy: toId(userId) } },
    { returnDocument: 'after' },
  ).lean();
  if (!claimed) return conflict(projectId, itemId);

  const created = await createPublication(projectId, userId, {
    platform,
    allowUnbound: true,
    content: text,
    generation: {
      source: 'calendar_plan',
      type: 'calendar_item',
      strategyId: item.strategyId,
      strategyVersion: item.strategyVersion,
      profileSnapshotHash: item.profileSnapshotHash || null,
      contentPillar: item.contentPillar,
      objective: item.contentType,
      calendarItemId: item._id,
      planRevision: body.expectedRevision,
      planApprovedAt: item.planApprovedAt || null,
    },
  });
  if (!created.success) return fail(created.error?.code?.startsWith('ACCOUNT_') ? 'PLATFORM_NOT_CONNECTED' : (created.error?.code || 'DRAFT_CREATE_FAILED'), created.error?.message || 'The post draft could not be created.');

  const submitted = await submitContentForApproval(projectId, created.publication.id, userId);
  if (!submitted.success) LoggerUtil.warn('[SOCIAL_CALENDAR] Draft created from a plan but could not be submitted for review', { itemId: String(itemId), code: submitted.error?.code });
  await linkPublicationToItem({ projectId, itemId: item._id, publicationId: created.publication.id });
  LoggerUtil.info('[SOCIAL_CALENDAR] Post draft created from the plan caption', { projectId: String(projectId), itemId: String(itemId), publicationId: String(created.publication.id), platform, planRevision: body.expectedRevision });

  const fresh = await SocialContentCalendarItem.findOne({ _id: item._id, project_id: toId(projectId) }).lean();
  return { ...(await respond(projectId, fresh)), mode: 'plan', publication: submitted.success ? submitted.publication : created.publication };
}

export default { getItemOptions, getItem, updateItem, createItem, approveItem, approvePost, getItemApproval, removeItem, restoreItem, revokeItemApproval, regenerateItem, generateItemContent, recomputePlanSummary };

// ── upgrade creative direction ───────────────────────────────────────────────

/**
 * "Upgrade creative direction" (2026-12-09): ONE AI call fills the design plan of an existing post (template, scene, style, accent words,
 * optional callouts / badge / subline, a carousel's slide scenes) from its own words and brief.
 *   - It never changes the post's words, and never changes an approval: on an APPROVED post (or one with a post already made from it)
 *     only `designPlan` is written - no revision bump, the creative direction summary stays as approved. Its new callouts / badge / subline
 *     are then NOT printed until the post is approved again (the design reads the picture part of the plan only; approvedInputs.js).
 *   - On a post that is not approved yet, the plan and its short creativeDirection summary are written as an edit (revision + 1),
 *     unless the person wrote the creative direction themselves (then only the plan is added).
 * Conditional on `expectedRevision`, like every item write.
 */
export async function upgradeDesignPlan(projectId, userId, itemId, body = {}) {
  const { expectedRevision } = body || {};
  if (!validRevision(expectedRevision)) return needRevision();
  const c = await loadContext(projectId, itemId);
  if (!c.ok) return { success: false, error: c.error };
  const blocked = checkEditable(c);
  if (blocked) return blocked;
  if (c.item.revision !== expectedRevision) return conflict(projectId, itemId);
  const { item, strategyDoc } = c;
  if (item.format === 'text_post') return fail('FORMAT_NOT_SUPPORTED', 'A text post has no picture, so it has no creative direction to upgrade.');

  const provider = getCalendarProvider();
  if (!provider.isAvailable()) return fail('AI_UNAVAILABLE', 'Creative direction upgrades are not available right now. Please try again later.');

  // the words the design prints: the approved ones when the post is approved, else the live ones
  const approval = item.approvalId ? await loadApproval(projectId, item.approvalId) : null;
  const a = approval?.inputs || null;
  const words = {
    format: item.format,
    headline: a ? a.coverText : coverTextOf(item),
    slideTexts: a ? [...(a.slideTexts || [])] : (item.format === 'carousel' ? slideTextsOf(item) : []),
    cta: a ? (a.ctaText || item.primaryCta || '') : (item.primaryCta || ''),
    topic: item.topic || '', brief: item.contentBrief || '', caption: item.caption || '', creativeDirection: item.creativeDirection || '',
  };

  let checked;
  try {
    const ctx = await buildPlanningContext(strategyDoc, projectId);
    const brandStyle = [ctx.snapshotData?.brandKit?.visualStyle, ctx.snapshotData?.brandKit?.imageStyle, ctx.snapshotData?.visualStyle].filter((x) => typeof x === 'string' && x.trim()).join('; ');
    const out = await provider.generateCalendarPlan({
      system: UPGRADE_SYSTEM, user: upgradeUserPrompt({ words, facts: ctx.allowedFactsText, brandStyle }), schema: upgradeToolSchema(),
      toolName: UPGRADE_TOOL_NAME, toolDescription: 'Emit the design plan of this one post. Call this exactly once.',
    });
    checked = validateUpgrade(out.parsed, words, { facts: ctx.allowedFactsText, prohibitedPhrases: ctx.prohibitedPhrases, allowFlat: ctx.allowFlat === true });
  } catch (error) {
    const failure = calendarFailureFor(error);
    LoggerUtil.error('[SOCIAL_CALENDAR] Creative direction upgrade failed', { providerCode: error?.code || null }, { projectId: String(projectId), itemId: String(itemId), failureCode: failure.code });
    return fail(failure.code, failure.message);
  }

  // an approved post, an approved plan or a post already made from it: only the plan is added (no approval is ever touched)
  const locked = Boolean(item.approvalId) || item.status === 'plan_approved' || c.pubs.some((p) => p.status !== 'cancelled');
  const plan = { ...checked.plan, updatedAt: new Date() };
  const ownDirection = (item.editedFields || []).includes('creativeDirection');
  const update = locked || ownDirection
    ? { $set: { designPlan: plan, updatedBy: toId(userId) } }
    : { $set: { designPlan: plan, creativeDirection: checked.creativeDirection, updatedBy: toId(userId) }, $inc: { revision: 1 } };
  const doc = await SocialContentCalendarItem.findOneAndUpdate(
    { _id: item._id, project_id: toId(projectId), revision: expectedRevision, status: { $ne: 'cancelled' } },
    update,
    { returnDocument: 'after', runValidators: true },
  ).lean();
  if (!doc) return conflict(projectId, itemId);
  const extras = [...plan.callouts, plan.badge, plan.subline].filter(Boolean);
  LoggerUtil.info('[SOCIAL_CALENDAR] Creative direction upgraded', { projectId: String(projectId), itemId: String(itemId), locked, adjusted: checked.adjusted.length });
  return respond(projectId, doc, {
    upgraded: true,
    // the new extra words of an approved post wait for its next approval; the picture part applies to its next design at once
    printedWordsPending: locked && extras.length > 0,
    adjusted: checked.adjusted,
  });
}
