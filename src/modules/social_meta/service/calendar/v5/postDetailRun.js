import SocialMonthPlan from '../../../model/SocialMonthPlan.js';
import SocialContentCalendar from '../../../model/SocialContentCalendar.js';
import SocialContentCalendarItem from '../../../model/SocialContentCalendarItem.js';
import SocialAIStrategy from '../../../model/SocialAIStrategy.js';
import SocialAIUsage from '../../../model/SocialAIUsage.js';
import SeoProject from '../../../../app_user/model/SeoProject.js';
import { attemptRecord } from '../../aiStrategy/strategyDiagnostics.js';
import { buildPlanningContext, getProvider, MAX_REPAIR_FEEDBACK } from '../calendarPlanningContext.js';
import { REGULATED_RE } from '../calendarOutputSchema.js';
import { defaultContentType } from '../calendarItemRules.js';
import { reserveCalendarQuota } from '../calendarQuotaService.js';
import { CALENDAR_MAX_REPAIR_ATTEMPTS, CALENDAR_V5_POST_CONCURRENCY } from '../calendarConfig.js';
import { buildPostDetailToolSchema, validatePostDetail, sceneDirection, POST_DETAIL_TOOL_NAME } from './postDetailSchema.js';
import { buildPostDetailSystemPrompt, buildPostDetailUserPrompt, POST_DETAIL_PROMPT_VERSION } from './postDetailPrompt.js';

/**
 * Calendar v5 stage C - the run half: ONE AI call (+ one repair) per approved month plan row, each saved as a calendar item at once.
 * It plugs into the v4 durable runner (calendarGenerationRunner.js), which keeps owning the lease, heartbeat, quota, partial/resume,
 * recovery and the ready transition; this module only decides what each post says. It never imports the runner (no cycle).
 *
 * Saved items are the existing SocialContentCalendarItem, so the calendar page, editing, approval and design work on them unchanged.
 */

const coded = (code, message) => Object.assign(new Error(message || code), { code });

/** The month plan row as stage C reads it (the item's own values win when regenerating: the person may have edited them since). */
export function rowFromItem(item, planRow) {
  return {
    slot: item.slot,
    date: item.contentDate,
    weekday: item.dayOfWeek,
    format: item.format,
    platforms: [...(item.platforms || [])],
    pillar: item.contentPillar,
    topic: item.topic,
    hookIdea: planRow?.hookIdea || item.hook || '',
    objective: item.objective,
    primaryKpi: item.primaryKpi,
    audienceRef: item.targetAudience || planRow?.audienceRef || null,
    funnel: planRow?.funnel || item.postDetails?.funnel || null,
    offerRef: planRow?.offerRef || item.postDetails?.offerRef || null,
    occasion: planRow?.occasion || null,
    postTime: planRow?.postTime || item.postDetails?.postTime || null,
    timeBasis: planRow?.timeBasis || item.postDetails?.timeBasis || null,
  };
}

/** The offer a row names (the only offer its post may mention), from the plan's request. */
export const offerOf = (plan, row) => (row.offerRef ? (plan.request?.offers || []).find((o) => o.name === row.offerRef) || null : null);

/**
 * Writes ONE post: one call, and one repair when Odito's checks refuse it. Returns { post, warnings, adjusted, spent, rejected }.
 * Throws CALENDAR_INVALID (with `validation` and `spent`) when the repair is refused too.
 * `spent` = { inputTokens, outputTokens, attempts, model } - always reported, so a failed post is still counted.
 */
export async function writeOnePost({ ctx, plan, row, otherTopics = [], current = null, provider = getProvider() }) {
  const offer = offerOf(plan, row);
  const system = buildPostDetailSystemPrompt();
  const schema = buildPostDetailToolSchema({ format: row.format, platforms: row.platforms });
  const spent = { inputTokens: 0, outputTokens: 0, attempts: 0, model: null };
  const rejected = [];
  let feedback = [];
  for (let i = 0; i <= CALENDAR_MAX_REPAIR_ATTEMPTS; i += 1) {
    const user = buildPostDetailUserPrompt({
      snapshotData: ctx.snapshotData, strategy: ctx.strategy, row, offer, profile: plan.profile || {}, prohibitedPhrases: ctx.prohibitedPhrases, otherTopics, current, repairFeedback: feedback,
    });
    let result;
    try {
      // eslint-disable-next-line no-await-in-loop
      result = await provider.generateCalendarPlan({ system, user, schema, toolName: POST_DETAIL_TOOL_NAME, toolDescription: 'Emit the details of the one requested post. Call this exactly once.' });
    } catch (error) {
      throw Object.assign(error, { spent, validation: rejected });
    }
    spent.attempts += result.attempts || 1;
    spent.inputTokens += result.usage?.inputTokens || 0;
    spent.outputTokens += result.usage?.outputTokens || 0;
    spent.model = result.model || spent.model;
    const check = validatePostDetail(result.parsed, {
      row, strategy: ctx.strategy, prohibitedPhrases: ctx.prohibitedPhrases, allowedFactsText: ctx.allowedFactsText, offer, complianceLimits: plan.profile?.complianceLimits || [],
      lenientScenes: i > 0, // picture advice sends the post back once; the rewrite is accepted
    });
    if (check.ok) return { post: check.post, warnings: check.warnings, adjusted: check.adjusted, spent, rejected };
    feedback = check.errors.slice(0, MAX_REPAIR_FEEDBACK);
    rejected.push({ ...attemptRecord({ attempt: i + 1, errors: check.errors, outputTokens: result.usage?.outputTokens || 0 }), batch: row.slot + 1 });
  }
  throw Object.assign(new Error('CALENDAR_INVALID'), { code: 'CALENDAR_INVALID', validation: rejected, spent });
}

/** The item fields stage C writes (shared fields the design / approval read, plus postDetails). */
export function itemFieldsFromPost(post, row, { strategy, category, monthPlanId, warnings = [] }) {
  const carousel = row.format === 'carousel';
  let requiresReview = post.requiresReview || REGULATED_RE.test(`${category || ''} ${row.topic} ${post.contentBrief}`);
  let approvalNotes = post.approvalNotes;
  if (requiresReview && !approvalNotes) approvalNotes = 'Check any claims against what you can substantiate before approving.';
  if (row.offerRef) requiresReview = true;
  return {
    slot: row.slot,
    contentDate: row.date,
    dayOfWeek: row.weekday,
    platforms: [...row.platforms],
    format: row.format,
    deliverable: carousel ? `Carousel (${post.slides.length + 2} slides)` : 'Static post',
    contentPillar: row.pillar || 'General',
    contentType: defaultContentType(row.objective, strategy || {}),
    objective: row.objective,
    primaryKpi: row.primaryKpi,
    targetAudience: row.audienceRef || '',
    serviceId: null,
    serviceName: null,
    productId: null,
    productName: null,
    occasion: row.occasion?.name || '',
    topic: row.topic,
    angle: post.angle,
    hook: post.hook,
    hookRef: null,
    onCreativeText: post.headline,
    slideTexts: carousel ? [...post.slides] : [],
    creativeDirection: sceneDirection(post.scene, post.pictureStyle),
    contentBrief: post.contentBrief,
    captionDirection: '',
    primaryCta: post.primaryCta,
    engagementPrompt: post.engagement.text,
    caption: post.caption,
    hashtags: [...post.hashtags],
    platformContent: post.platformContent.map((p) => ({ ...p, hashtags: [...p.hashtags] })),
    selectedMediaIds: [],
    requiredAssets: [],
    requiresReview,
    approvalNotes,
    footerDisclaimer: post.footerDisclaimer,
    postDetails: {
      monthPlanId: monthPlanId || null,
      funnel: row.funnel || null,
      postTime: row.postTime || null,
      timeBasis: row.timeBasis || null,
      offerRef: row.offerRef || null,
      headline: post.headline,
      subline: post.subline || '',
      kicker: post.kicker || null,
      lastSlide: carousel ? { ...post.lastSlide } : { cta: '', saveShareLine: '' },
      seoKeywords: [...post.seoKeywords],
      engagement: { ...post.engagement },
      facebookNotes: post.facebookNotes || '',
      scene: post.scene ? { ...post.scene } : { object: '', action: '', setting: '' },
      pictureStyle: post.pictureStyle,
      warnings: [...warnings],
      promptVersion: POST_DETAIL_PROMPT_VERSION,
      writtenAt: new Date(),
    },
  };
}

/** A whole saved item for the runner's idempotent saveBatch (insert-only upsert keyed on calendar + slot). */
export function v5ItemDocument(fields, doc, strategyDoc) {
  return {
    ...fields,
    project_id: doc.project_id,
    calendar_id: doc._id,
    strategyId: strategyDoc._id,
    strategyVersion: strategyDoc.version,
    profileSnapshotHash: strategyDoc.profileSnapshot?.hash || null,
    order: fields.slot,
    status: 'planned',
    revision: 0,
    editedFields: [],
    isManual: false,
    publicationIds: [],
  };
}

/**
 * The stage C body of a claimed v5 calendar generation. `h` is the runner's: { lock, checkpoint, save(items, strategyDoc), account(spent) }.
 * Rows already saved (an earlier or crashed run) are never written again. A post refused twice stops the run (the runner makes it
 * partial: the person resumes, and only the missing posts are written). Returns { slots, distribution } for the runner's ready check.
 */
export async function runV5Posts(doc, h) {
  const plan = await SocialMonthPlan.findOne({ _id: doc.monthPlanId, project_id: doc.project_id }).lean();
  if (!plan || plan.status !== 'approved') throw coded('GENERATION_FAILED', 'approved month plan missing');
  const strategyDoc = await SocialAIStrategy.findOne({ _id: doc.strategy.id, project_id: doc.project_id }).lean();
  if (!strategyDoc?.strategy || !strategyDoc.profileSnapshot?.data) throw coded('GENERATION_FAILED', 'strategy missing');
  const ctx = await buildPlanningContext(strategyDoc, doc.project_id);
  const rows = [...plan.rows].sort((a, b) => a.slot - b.slot);
  if (!rows.length) throw coded('GENERATION_FAILED', 'no rows');

  const saved = await SocialContentCalendarItem.find({ calendar_id: doc._id, slot: { $type: 'number' } }).select('slot').lean();
  const done = new Set(saved.map((i) => i.slot));
  const remaining = rows.filter((r) => !done.has(r.slot));

  // the same usage-ledger guarantee as v4: no AI call without a reservation (a crash between claim and reserve gets one now)
  if (!(await SocialAIUsage.exists({ 'reservations.calendar_id': doc._id }))) {
    const owner = doc.generatedBy || (await SeoProject.findById(doc.project_id).select('user_id').lean())?.user_id;
    const reserved = await reserveCalendarQuota({
      userId: owner, projectId: doc.project_id, calendarId: doc._id, posts: remaining.length,
      base: { saved: done.size, inputTokens: doc.generation?.usage?.inputTokens || 0, outputTokens: doc.generation?.usage?.outputTokens || 0, aiCalls: doc.generation?.attempts || 0 },
    });
    if (!reserved.success) throw Object.assign(new Error(reserved.error.code), { code: reserved.error.code, quotaError: reserved.error });
  }

  await h.checkpoint();
  await SocialContentCalendar.updateOne(h.lock, {
    $set: {
      'plan.pillarDistribution': plan.summary?.pillarDistribution || [],
      'generation.progress.totalPosts': rows.length,
      'generation.progress.plannedPosts': done.size,
      'generation.progress.totalBatches': rows.length,
      'generation.progress.completedBatches': done.size,
    },
  });

  const topics = rows.map((r) => r.topic);
  const category = ctx.snapshotData.business?.category;
  const writeRow = async (planRow) => {
    await h.checkpoint();
    const row = { ...planRow, platforms: [...planRow.platforms] };
    let written;
    try {
      written = await writeOnePost({ ctx, plan, row, otherTopics: topics.filter((t) => t !== row.topic) });
    } catch (error) {
      if (error.spent) h.account(error.spent);
      throw error;
    }
    const fields = itemFieldsFromPost(written.post, row, { strategy: ctx.strategy, category, monthPlanId: plan._id, warnings: written.warnings });
    await h.checkpoint(); // still the owner, right before writing
    await h.save([fields], strategyDoc);
    const plannedPosts = await SocialContentCalendarItem.countDocuments({ calendar_id: doc._id, slot: { $type: 'number' } });
    const progressed = await SocialContentCalendar.updateOne(h.lock, {
      $set: { 'generation.progress.plannedPosts': plannedPosts, ...(written.spent.model ? { 'generation.model': written.spent.model } : {}) },
      $inc: { 'generation.progress.completedBatches': 1, 'generation.batches': 1, 'generation.usage.inputTokens': written.spent.inputTokens, 'generation.usage.outputTokens': written.spent.outputTokens, 'generation.attempts': written.spent.attempts },
    });
    if (!progressed.matchedCount) throw coded('LOCK_LOST');
    if (written.rejected.length) h.rejected?.push(...written.rejected); // repaired posts: listed in the run's log line, never sent to the client
  };

  // a small pool: at most CALENDAR_V5_POST_CONCURRENCY posts in flight; the first failure stops new posts (in-flight ones finish and are saved)
  let next = 0;
  let firstError = null;
  const worker = async () => {
    while (!firstError && next < remaining.length) {
      const row = remaining[next];
      next += 1;
      try {
        // eslint-disable-next-line no-await-in-loop
        await writeRow(row);
      } catch (error) {
        if (!firstError) firstError = error;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(CALENDAR_V5_POST_CONCURRENCY, remaining.length) }, worker));
  if (firstError) throw firstError;

  return {
    slots: rows.map((r) => ({ index: r.slot, date: r.date, platforms: [...r.platforms] })),
    distribution: plan.summary?.pillarDistribution || [],
  };
}

export default { writeOnePost, itemFieldsFromPost, v5ItemDocument, runV5Posts, rowFromItem, offerOf };
