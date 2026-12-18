import SocialMonthPlan from '../../../model/SocialMonthPlan.js';
import SocialBusinessProfile from '../../../model/SocialBusinessProfile.js';
import SocialContentCalendarItem from '../../../model/SocialContentCalendarItem.js';
import SeoProject from '../../../../app_user/model/SeoProject.js';
import { LoggerUtil } from '../../../../../utils/LoggerUtil.js';
import { isCalendarV5Enabled, CALENDAR_V5_STALE_MS, CALENDAR_MAX_REPAIR_ATTEMPTS } from '../calendarConfig.js';
import { toId, fail, latestReadyStrategy, buildPlanningContext, getProvider, calendarFailureFor, MAX_REPAIR_FEEDBACK } from '../calendarPlanningContext.js';
import { calendarSeed, formatDate, parseDate } from '../calendarPlanner.js';
import { MARKETING_OBJECTIVES, KPIS_BY_OBJECTIVE } from '../../aiStrategy/strategyOutputSchema.js';
import { validateMonthPlanRequest, planMonthSlots } from './monthPlanSlots.js';
import { buildMonthPlanToolSchema, validateMonthPlan, strategyAudiences, similarityFeedback, FUNNEL_STAGES, MONTH_PLAN_LIMITS, OFFER_TALK_RE, MONTH_PLAN_TOOL_NAME } from './monthPlanSchema.js';
import { buildMonthPlanSystemPrompt, buildMonthPlanUserPrompt, MONTH_PLAN_PROMPT_VERSION } from './monthPlanPrompt.js';
import { findSimilarTopics } from './topicSimilarity.js';
import { unsupportedClaims } from './claims.js';
import { canonicalTimeZone, TIME_RE, TIME_BASIS } from './postTime.js';
import { V5_FORMATS, countFormats, adjacencyReport, defaultFormatMix } from './formatPlan.js';
import { unsupportedFigures } from '../../aiContent/contentOutputSchema.js';
import { postsStateFor } from './postDetailService.js';

/**
 * Calendar v5 stage B service: the month plan. Behind SOCIAL_AI_CALENDAR_V5 (every entry point refuses with FEATURE_DISABLED when it is off).
 *
 *   start    validate the request, decide every slot in code, claim the single "generating" plan of the project, then (background)
 *            ONE AI call for the rows, ONE repair if Odito's checks refuse it or topics are too similar; rows still similar after
 *            the repair are flagged for the user, never dropped.
 *   edit     the user changes a row (topic, hook idea, funnel, objective/KPI, audience, offer, format, time). Code-decided facts
 *            (date, pillar) stay. The same checks run; similarity is recomputed for every row.
 *   approve  the user approves the rows. Post details (stage C) are not built yet: nothing else happens.
 *
 * Writes only social_month_plans (and, for the settings endpoint, the profile's calendarSettings). Never touches a v4 calendar.
 */

const disabled = () => fail('FEATURE_DISABLED', 'Calendar v5 is not switched on.');
const ROW_EDITABLE = ['topic', 'hookIdea', 'funnel', 'objective', 'primaryKpi', 'audienceRef', 'offerRef', 'format', 'postTime'];
const LANG_RE = /^[a-z]{2,3}(-[A-Za-z0-9]{2,8})?$/;
const SETTINGS_LIMITS = Object.freeze({ captionLanguages: 3, complianceLimits: 10, complianceLength: 200 });
const PRIOR_DAYS = 35;
const capitalize = (t) => t.charAt(0).toUpperCase() + t.slice(1);

// ── settings on the profile ──────────────────────────────────────────────────

export async function getCalendarSettings(projectId) {
  const doc = await SocialBusinessProfile.findOne({ project_id: toId(projectId) }).select('calendarSettings').lean();
  const s = doc?.calendarSettings || {};
  return { timezone: s.timezone || null, captionLanguages: [...(s.captionLanguages || [])], complianceLimits: [...(s.complianceLimits || [])] };
}

/** Validates { timezone?, captionLanguages?, complianceLimits? }. Returns { value } or { error }. */
export function validateCalendarSettings(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { error: { code: 'INVALID_BODY', message: 'The request body must be an object.' } };
  const { projectId: _p, ...fields } = body;
  const value = {};
  for (const [key, v] of Object.entries(fields)) {
    if (key === 'timezone') {
      if (v === null || v === '') { value.timezone = null; continue; }
      const tz = canonicalTimeZone(v);
      if (!tz) return { error: { code: 'INVALID_TIMEZONE', message: 'That is not a timezone Odito knows (for example Asia/Kolkata).' } };
      value.timezone = tz;
    } else if (key === 'captionLanguages') {
      if (!Array.isArray(v) || v.length > SETTINGS_LIMITS.captionLanguages) return { error: { code: 'INVALID_LANGUAGES', message: `Choose up to ${SETTINGS_LIMITS.captionLanguages} caption languages.` } };
      const langs = [...new Set(v.map((x) => (typeof x === 'string' ? x.trim() : '')))];
      if (!langs.every((x) => LANG_RE.test(x))) return { error: { code: 'INVALID_LANGUAGES', message: 'Caption languages must be language codes like en, hi or mr.' } };
      value.captionLanguages = langs;
    } else if (key === 'complianceLimits') {
      if (!Array.isArray(v) || v.length > SETTINGS_LIMITS.complianceLimits) return { error: { code: 'INVALID_COMPLIANCE', message: `Add up to ${SETTINGS_LIMITS.complianceLimits} compliance limits.` } };
      const list = v.map((x) => (typeof x === 'string' ? x.normalize('NFC').replace(/\s+/g, ' ').trim() : null));
      if (list.some((x) => x === null || x.length > SETTINGS_LIMITS.complianceLength)) return { error: { code: 'INVALID_COMPLIANCE', message: `Each compliance limit is text of at most ${SETTINGS_LIMITS.complianceLength} characters.` } };
      value.complianceLimits = [...new Set(list.filter(Boolean))];
    } else {
      return { error: { code: 'UNKNOWN_FIELD', message: `"${key}" is not a calendar setting.` } };
    }
  }
  if (!Object.keys(value).length) return { error: { code: 'EMPTY_UPDATE', message: 'Provide at least one setting.' } };
  return { value };
}

export async function updateCalendarSettings(projectId, userId, body) {
  if (!isCalendarV5Enabled()) return disabled();
  const checked = validateCalendarSettings(body);
  if (checked.error) return { success: false, error: checked.error };
  if (!(await SeoProject.exists({ _id: toId(projectId), is_deleted: { $ne: true } }))) return fail('NOT_FOUND', 'Project not found.');
  const set = Object.fromEntries(Object.entries(checked.value).map(([k, v]) => [`calendarSettings.${k}`, v]));
  await SocialBusinessProfile.findOneAndUpdate(
    { project_id: toId(projectId) },
    { $set: { ...set, updatedBy: userId }, $setOnInsert: { createdBy: userId } },
    { upsert: true, returnDocument: 'after', runValidators: true, setDefaultsOnInsert: true },
  );
  return { success: true, settings: await getCalendarSettings(projectId) };
}

// ── read model ───────────────────────────────────────────────────────────────

const isStale = (doc, now) => doc.status === 'generating' && now - new Date(doc.generation?.startedAt || doc.createdAt).getTime() > CALENDAR_V5_STALE_MS;

export function toApiMonthPlan(doc, now = Date.now()) {
  if (!doc) return null;
  const stale = isStale(doc, now);
  return {
    id: String(doc._id),
    version: doc.version,
    status: stale ? 'failed' : doc.status,
    request: doc.request,
    profile: doc.profile,
    strategy: { id: String(doc.strategy.id), version: doc.strategy.version },
    rows: (doc.rows || []).map((r) => ({ ...r, similarTo: r.similarTo || [], warnings: r.warnings || [] })),
    summary: doc.summary,
    warnings: doc.warnings || [],
    generation: {
      startedAt: doc.generation?.startedAt || null,
      finishedAt: doc.generation?.finishedAt || null,
      attempts: doc.generation?.attempts || 0,
      repaired: (doc.generation?.rejected || []).length > 0,
      error: stale ? { code: 'GENERATION_INTERRUPTED', message: 'The month plan was interrupted. Please try again.' } : (doc.generation?.error?.code ? doc.generation.error : null),
    },
    approvedAt: doc.approvedAt || null,
    postDetailsAvailable: true,
  };
}

/** The latest month plan of the project (any status but superseded), the settings, and what the form needs. */
export async function getMonthPlanState(projectId, { now = new Date() } = {}) {
  if (!isCalendarV5Enabled()) return { success: true, state: { enabled: false } };
  const [doc, settings, strategyDoc] = await Promise.all([
    SocialMonthPlan.findOne({ project_id: toId(projectId), status: { $ne: 'superseded' } }).sort({ version: -1 }).lean(),
    getCalendarSettings(projectId),
    latestReadyStrategy(projectId),
  ]);
  return {
    success: true,
    state: {
      enabled: true,
      plan: toApiMonthPlan(doc, now.getTime()),
      // the calendar written from this plan (stage C), when "Write the posts" was used
      posts: doc && doc.status === 'approved' ? await postsStateFor(projectId, doc._id) : null,
      settings,
      hasStrategy: !!strategyDoc?.strategy,
      strategyVersion: strategyDoc?.version || null,
      strategyPlatforms: [...new Set((strategyDoc?.strategy?.platformStrategy || []).map((p) => p.platform).filter(Boolean))],
      audiences: strategyAudiences(strategyDoc?.strategy),
      defaults: { formatMix: defaultFormatMix(), postsPerWeek: 3 },
      options: { funnels: FUNNEL_STAGES, objectives: MARKETING_OBJECTIVES, kpisByObjective: KPIS_BY_OBJECTIVE, formats: V5_FORMATS, limits: MONTH_PLAN_LIMITS },
    },
  };
}

// ── start ────────────────────────────────────────────────────────────────────

/** Topics of the project's posts in the weeks before the month (v4 calendar items and earlier approved month plans). */
export async function priorTopicsFor(projectId, startDate) {
  const start = parseDate(startDate);
  const from = formatDate(start - PRIOR_DAYS * 86_400_000);
  const [items, plans] = await Promise.all([
    SocialContentCalendarItem.find({ project_id: toId(projectId), removedAt: null, contentDate: { $gte: from, $lt: startDate } }).select('topic contentDate').lean(),
    SocialMonthPlan.find({ project_id: toId(projectId), status: 'approved', 'request.endDate': { $gte: from, $lt: startDate } }).select('rows.topic rows.date').lean(),
  ]);
  const seen = new Set();
  const out = [];
  for (const t of [...items.map((i) => ({ topic: i.topic, date: i.contentDate })), ...plans.flatMap((p) => p.rows.map((r) => ({ topic: r.topic, date: r.date })))]) {
    const key = String(t.topic || '').trim().toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(t);
  }
  return out.sort((a, b) => String(a.date).localeCompare(String(b.date)));
}

export async function previewMonthPlanRequest(projectId, body, { today } = {}) {
  if (!isCalendarV5Enabled()) return disabled();
  const [settings, strategyDoc] = await Promise.all([getCalendarSettings(projectId), latestReadyStrategy(projectId)]);
  if (!strategyDoc?.strategy) return fail('NO_STRATEGY', 'Generate an AI strategy first - the month plan is made from your strategy.');
  const checked = validateMonthPlanRequest(body, { today: today || formatDate(Date.now()), profileTimezone: settings.timezone, recommendedDays: strategyDoc.strategy.postingStrategy?.recommendedDays || [] });
  if (checked.error) return { success: false, error: checked.error };
  const plan = planMonthSlots(checked.value, strategyDoc.strategy, 'preview');
  return { success: true, preview: { request: checked.value, formatCounts: plan.formatCounts, pillarDistribution: plan.pillarDistribution, unplacedKeyDates: plan.unplacedKeyDates, postTime: plan.slots[0]?.postTime || null } };
}

/**
 * Starts a month plan. Idempotent per project: a plan already generating is returned (alreadyRunning).
 * options.background=false awaits the AI step (tests).
 */
export async function startMonthPlan(projectId, userId, body, { now = new Date(), today, background = true } = {}) {
  if (!isCalendarV5Enabled()) return disabled();
  if (!(await SeoProject.exists({ _id: toId(projectId), is_deleted: { $ne: true } }))) return fail('NOT_FOUND', 'Project not found.');
  const [settings, strategyDoc] = await Promise.all([getCalendarSettings(projectId), latestReadyStrategy(projectId)]);
  if (!strategyDoc?.strategy || !strategyDoc.profileSnapshot?.data) return fail('NO_STRATEGY', 'Generate an AI strategy first - the month plan is made from your strategy.');
  const strategy = strategyDoc.strategy;
  if (!(strategy.contentPillars || []).length) return fail('NO_STRATEGY', 'Your strategy has no content pillars to plan from. Regenerate it.');
  const checked = validateMonthPlanRequest(body, { today: today || formatDate(now.getTime()), profileTimezone: settings.timezone, recommendedDays: strategy.postingStrategy?.recommendedDays || [] });
  if (checked.error) return { success: false, error: checked.error };
  const request = checked.value;

  const provider = getProvider();
  if (!provider.isAvailable()) return fail('AI_UNAVAILABLE', 'Month planning is not available right now. Please try again later.');

  // a plan stuck in "generating" after the process died is closed first, so it cannot block the project
  await SocialMonthPlan.updateMany(
    { project_id: toId(projectId), status: 'generating', 'generation.startedAt': { $lt: new Date(now.getTime() - CALENDAR_V5_STALE_MS) } },
    { $set: { status: 'failed', 'generation.finishedAt': now, 'generation.error': { code: 'GENERATION_INTERRUPTED', message: 'The month plan was interrupted. Please try again.' } } },
  );
  const running = await SocialMonthPlan.findOne({ project_id: toId(projectId), status: 'generating' }).lean();
  if (running) return { success: true, alreadyRunning: true, plan: toApiMonthPlan(running, now.getTime()) };

  const last = await SocialMonthPlan.findOne({ project_id: toId(projectId) }).sort({ version: -1 }).select('version').lean();
  const version = (last?.version || 0) + 1;
  const seed = calendarSeed({ projectId: String(projectId), version, startDate: request.startDate, endDate: request.endDate, strategyVersion: strategyDoc.version });
  const planned = planMonthSlots(request, strategy, `v5|${seed}`);
  const warnings = [];
  if (planned.adjacentRepeats) warnings.push(`This mix puts the same format on ${planned.adjacentRepeats} pair${planned.adjacentRepeats === 1 ? '' : 's'} of neighbouring posts.`);
  for (const k of planned.unplacedKeyDates) warnings.push(`No post is within 3 days of "${k.name}" (${k.date}).`);

  let doc;
  try {
    doc = await SocialMonthPlan.create({
      project_id: toId(projectId), version, status: 'generating', promptVersion: MONTH_PLAN_PROMPT_VERSION,
      request: { ...request, totalPosts: undefined },
      profile: { captionLanguages: settings.captionLanguages, complianceLimits: settings.complianceLimits },
      strategy: { id: strategyDoc._id, version: strategyDoc.version },
      rows: planned.slots.map((s) => ({ ...s, platforms: s.platforms || [] })),
      summary: { formatCounts: planned.formatCounts, pillarDistribution: planned.pillarDistribution, adjacentSameFormat: planned.adjacency.sameFormat, unplacedKeyDates: planned.unplacedKeyDates },
      warnings,
      generation: { startedAt: now },
      createdBy: userId || null,
    });
  } catch (error) {
    if (error?.code === 11000) { // another request claimed the project's generating slot (or the version) first
      const other = await SocialMonthPlan.findOne({ project_id: toId(projectId), status: 'generating' }).lean();
      if (other) return { success: true, alreadyRunning: true, plan: toApiMonthPlan(other, now.getTime()) };
    }
    throw error;
  }

  const job = runMonthPlan(doc._id).catch((error) => LoggerUtil.error('[SOCIAL_MONTH_PLAN] run failed', { message: error.message }, { projectId }));
  if (!background) await job;
  const fresh = await SocialMonthPlan.findById(doc._id).lean();
  return { success: true, alreadyRunning: false, plan: toApiMonthPlan(fresh, Date.now()) };
}

/**
 * The AI step of one month plan: one call, one repair at most. Never throws for a refused or failed answer: the plan ends `failed`
 * with a user-safe message. Previous plans of the project become `superseded` only when this one reaches `review`.
 */
export async function runMonthPlan(planId) {
  const doc = await SocialMonthPlan.findById(planId).lean();
  if (!doc || doc.status !== 'generating') return;
  const projectId = doc.project_id;
  const usage = { inputTokens: 0, outputTokens: 0 };
  const rejected = [];
  let attempts = 0;
  let model = null;
  try {
    const strategyDoc = await latestReadyStrategy(projectId);
    if (!strategyDoc || String(strategyDoc._id) !== String(doc.strategy.id)) throw Object.assign(new Error('STRATEGY_CHANGED'), { code: 'STRATEGY_CHANGED' });
    const ctx = await buildPlanningContext(strategyDoc, projectId);
    const audiences = strategyAudiences(ctx.strategy);
    const priorTopics = await priorTopicsFor(projectId, doc.request.startDate);
    const slots = doc.rows.map((r) => ({ slot: r.slot, date: r.date, weekday: r.weekday, format: r.format, pillar: r.pillar, occasion: r.occasion || null }));
    const schema = buildMonthPlanToolSchema({ slots, audiences, offerNames: doc.request.offers.map((o) => o.name) });
    const system = buildMonthPlanSystemPrompt();
    const checkCtx = { slots, audiences, offers: doc.request.offers, keyDates: doc.request.keyDates, prohibitedPhrases: ctx.prohibitedPhrases, allowedFactsText: ctx.allowedFactsText, priorTopics };

    let accepted = null;
    let feedback = [];
    for (let i = 0; i <= CALENDAR_MAX_REPAIR_ATTEMPTS && !accepted; i += 1) {
      const user = buildMonthPlanUserPrompt({ snapshotData: ctx.snapshotData, strategy: ctx.strategy, request: doc.request, profile: doc.profile, slots, audiences, prohibitedPhrases: ctx.prohibitedPhrases, priorTopics, repairFeedback: feedback });
      // eslint-disable-next-line no-await-in-loop
      const result = await getProvider().generateCalendarPlan({ system, user, schema, toolName: MONTH_PLAN_TOOL_NAME, toolDescription: 'Emit the month plan rows for the given slots. Call this exactly once.' });
      attempts += result.attempts || 1;
      usage.inputTokens += result.usage?.inputTokens || 0;
      usage.outputTokens += result.usage?.outputTokens || 0;
      model = result.model || model;
      const check = validateMonthPlan(result.parsed, checkCtx);
      const last = i === CALENDAR_MAX_REPAIR_ATTEMPTS;
      if (check.ok && (!check.similar.length || last)) accepted = check;
      else {
        feedback = [...check.errors, ...similarityFeedback(check.similar)].slice(0, MAX_REPAIR_FEEDBACK);
        rejected.push({ attempt: i + 1, messages: feedback });
        if (check.ok && last) accepted = check;
      }
    }
    if (!accepted) throw Object.assign(new Error('CALENDAR_INVALID'), { code: 'CALENDAR_INVALID' });

    const byRow = new Map(accepted.rows.map((r) => [r.slot, r]));
    const rows = doc.rows.map((r) => {
      const ai = byRow.get(r.slot);
      return { ...r, ...ai, similarTo: [], warnings: accepted.warnings.filter((w) => w.startsWith(`slot ${r.slot}: `)).map((w) => capitalize(w.replace(/^slot \d+: /, ''))) };
    });
    applySimilarity(rows, priorTopics);
    const planWarnings = accepted.warnings.filter((w) => !/^slot \d+: /.test(w));
    const updated = await SocialMonthPlan.updateOne({ _id: planId, status: 'generating' }, {
      $set: {
        status: 'review', rows, 'summary.priorTopicCount': priorTopics.length,
        'generation.finishedAt': new Date(), 'generation.model': model, 'generation.attempts': attempts, 'generation.usage': usage, 'generation.rejected': rejected,
      },
      $addToSet: { warnings: { $each: planWarnings } },
    });
    if (updated.matchedCount) {
      await SocialMonthPlan.updateMany({ project_id: projectId, _id: { $ne: planId }, status: { $in: ['review', 'failed'] } }, { $set: { status: 'superseded' } });
    }
  } catch (error) {
    const failure = error?.code === 'STRATEGY_CHANGED'
      ? { code: 'STRATEGY_CHANGED', message: 'Your strategy changed while the plan was being made. Please start again.' }
      : calendarFailureFor(error);
    if (!['CALENDAR_INVALID', 'STRATEGY_CHANGED'].includes(error?.code)) LoggerUtil.error('[SOCIAL_MONTH_PLAN] generation failed', { code: error?.code, message: error?.message }, { projectId: String(projectId) });
    await SocialMonthPlan.updateOne({ _id: planId, status: 'generating' }, {
      $set: { status: 'failed', 'generation.finishedAt': new Date(), 'generation.model': model, 'generation.attempts': attempts, 'generation.usage': usage, 'generation.rejected': rejected, 'generation.error': failure },
    });
  }
}

/** Recomputes every row's similarTo (rows and last month). Mutates and returns rows. */
export function applySimilarity(rows, priorTopics = []) {
  const pairs = findSimilarTopics(rows.filter((r) => r.topic), priorTopics);
  for (const r of rows) r.similarTo = [];
  const bySlot = new Map(rows.map((r) => [r.slot, r]));
  for (const p of pairs) {
    bySlot.get(p.slot).similarTo.push({ otherSlot: p.otherSlot, otherTopic: p.otherTopic, priorDate: p.priorDate, score: p.score });
    if (p.otherSlot !== null) {
      const other = bySlot.get(p.otherSlot);
      if (other) other.similarTo.push({ otherSlot: p.slot, otherTopic: bySlot.get(p.slot).topic, priorDate: null, score: p.score });
    }
  }
  return rows;
}

// ── edit and approve ─────────────────────────────────────────────────────────

const loadOwned = (projectId, planId) => SocialMonthPlan.findOne({ _id: toId(planId), project_id: toId(projectId) });

/**
 * Validates a user's change to one row. Code-decided facts (date, weekday, pillar, platforms, key date) cannot be changed here.
 * Hard errors: bad enums/lengths, a prohibited phrase, an offer that is not this month's.
 * Claim words and figures the facts do not support are WARNINGS on the user's own words (their decision, shown on the row).
 */
export function validateRowEdit(patch, { row, plan, audiences, prohibitedPhrases = [], factsText = '' }) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return { error: { code: 'INVALID_BODY', message: 'The change must be an object.' } };
  const { projectId: _p, ...fields } = patch;
  const set = {};
  for (const [key, v] of Object.entries(fields)) {
    if (!ROW_EDITABLE.includes(key)) return { error: { code: 'NOT_EDITABLE', message: `"${key}" cannot be changed here.` } };
    if (key === 'topic' || key === 'hookIdea') {
      if (typeof v !== 'string') return { error: { code: 'INVALID_ROW', message: `${key} must be text.` } };
      const t = v.normalize('NFC').replace(/\s+/g, ' ').trim();
      const max = MONTH_PLAN_LIMITS[key];
      if (!t || t.length > max) return { error: { code: 'INVALID_ROW', message: `${key === 'topic' ? 'Topic' : 'Hook idea'} must be 1 to ${max} characters.` } };
      set[key] = t;
    } else if (key === 'funnel') {
      if (!FUNNEL_STAGES.includes(v)) return { error: { code: 'INVALID_ROW', message: `Funnel must be one of ${FUNNEL_STAGES.join(', ')}.` } };
      set.funnel = v;
    } else if (key === 'objective') {
      if (!MARKETING_OBJECTIVES.includes(v)) return { error: { code: 'INVALID_ROW', message: 'Unknown objective.' } };
      set.objective = v;
    } else if (key === 'primaryKpi') {
      set.primaryKpi = v;
    } else if (key === 'audienceRef') {
      const match = audiences.find((a) => a.toLowerCase() === String(v || '').trim().toLowerCase());
      if (audiences.length && !match) return { error: { code: 'INVALID_ROW', message: 'Choose one of your strategy\'s audiences.' } };
      set.audienceRef = match || (typeof v === 'string' && v.trim() ? v.trim().slice(0, MONTH_PLAN_LIMITS.audienceRef) : null);
    } else if (key === 'offerRef') {
      if (v === null || v === '') { set.offerRef = null; continue; }
      const offer = plan.request.offers.find((o) => o.name.toLowerCase() === String(v).trim().toLowerCase());
      if (!offer) return { error: { code: 'INVALID_ROW', message: 'Choose one of this month\'s offers, or none.' } };
      set.offerRef = offer.name;
    } else if (key === 'format') {
      if (!V5_FORMATS.includes(v)) return { error: { code: 'INVALID_ROW', message: 'Format must be static_post or carousel.' } };
      set.format = v;
    } else if (key === 'postTime') {
      if (typeof v !== 'string' || !TIME_RE.test(v)) return { error: { code: 'INVALID_ROW', message: 'Time must be HH:mm, for example 18:30.' } };
      set.postTime = v;
      set.timeBasis = TIME_BASIS.USER;
    }
  }
  if (!Object.keys(set).length) return { error: { code: 'EMPTY_UPDATE', message: 'Change at least one field.' } };
  const objective = set.objective || row.objective;
  if (set.objective && !set.primaryKpi && !KPIS_BY_OBJECTIVE[objective].includes(row.primaryKpi)) set.primaryKpi = KPIS_BY_OBJECTIVE[objective][0];
  if ((set.primaryKpi || set.objective) && !KPIS_BY_OBJECTIVE[objective]?.includes(set.primaryKpi || row.primaryKpi)) return { error: { code: 'INVALID_ROW', message: `That KPI does not measure ${objective}. Use ${KPIS_BY_OBJECTIVE[objective].join(' or ')}.` } };

  const words = `${set.topic ?? row.topic} \n ${set.hookIdea ?? row.hookIdea}`;
  const lower = words.toLowerCase();
  const hit = prohibitedPhrases.map((p) => String(p).toLowerCase()).find((p) => p && lower.includes(p));
  if (hit) return { error: { code: 'PROHIBITED_PHRASE', message: `"${hit}" is on your list of phrases never to use.` } };
  const facts = [factsText, ...plan.request.offers.map((o) => `${o.name} ${o.details || ''}`), ...plan.request.keyDates.map((k) => `${k.name} ${k.details || ''}`)].join(' \n ');
  const warnings = [];
  const claims = unsupportedClaims(words, facts);
  if (claims.length) warnings.push(`uses a claim word your business facts do not support (${claims.join(', ')})`);
  const figures = unsupportedFigures(words, facts);
  if (figures.length) warnings.push(`states figures that are not in your business facts: ${figures.slice(0, 3).join(', ')}`);
  if (!(set.offerRef ?? row.offerRef) && OFFER_TALK_RE.test(words) && !OFFER_TALK_RE.test(facts)) warnings.push('mentions an offer that is not one of this month\'s offers');
  return { value: { set, warnings } };
}

export async function updateMonthPlanRow(projectId, userId, planId, slot, patch, { now = new Date() } = {}) {
  if (!isCalendarV5Enabled()) return disabled();
  const plan = await loadOwned(projectId, planId).lean();
  if (!plan) return fail('NOT_FOUND', 'Month plan not found.');
  if (plan.status !== 'review') return fail('NOT_EDITABLE', plan.status === 'approved' ? 'This plan is approved. Start a new plan to change it.' : 'This plan cannot be edited now.');
  const index = plan.rows.findIndex((r) => r.slot === Number(slot));
  if (index < 0) return fail('NOT_FOUND', 'That post is not in this plan.');
  const strategyDoc = await latestReadyStrategy(projectId);
  const ctx = strategyDoc ? await buildPlanningContext(strategyDoc, projectId) : { prohibitedPhrases: [], allowedFactsText: '', strategy: {} };
  const checked = validateRowEdit(patch, { row: plan.rows[index], plan, audiences: strategyAudiences(ctx.strategy), prohibitedPhrases: ctx.prohibitedPhrases, factsText: ctx.allowedFactsText });
  if (checked.error) return { success: false, error: checked.error };

  const rows = plan.rows.map((r) => ({ ...r }));
  const row = rows[index];
  Object.assign(row, checked.value.set);
  row.editedAt = now;
  row.editedFields = [...new Set([...(row.editedFields || []), ...Object.keys(checked.value.set).filter((k) => k !== 'timeBasis')])];
  // the user's own words carry their own warnings; a key-date note stays
  row.warnings = [...(row.warnings || []).filter((w) => /key date/.test(w)), ...checked.value.warnings.map(capitalize)];
  applySimilarity(rows, await priorTopicsFor(projectId, plan.request.startDate));
  const counts = countFormats(rows);
  const updated = await SocialMonthPlan.updateOne({ _id: plan._id, status: 'review', updatedAt: plan.updatedAt }, {
    $set: { rows, 'summary.formatCounts': counts, 'summary.adjacentSameFormat': adjacencyReport(rows).sameFormat },
  });
  if (!updated.matchedCount) return fail('CONFLICT', 'The plan changed while you were editing. Reload and try again.');
  return { success: true, plan: toApiMonthPlan(await SocialMonthPlan.findById(plan._id).lean(), now.getTime()) };
}

export async function approveMonthPlan(projectId, userId, planId, { now = new Date() } = {}) {
  if (!isCalendarV5Enabled()) return disabled();
  const plan = await loadOwned(projectId, planId).lean();
  if (!plan) return fail('NOT_FOUND', 'Month plan not found.');
  if (plan.status === 'approved') return { success: true, plan: toApiMonthPlan(plan, now.getTime()) };
  if (plan.status !== 'review') return fail('NOT_EDITABLE', 'Only a plan waiting for review can be approved.');
  const empty = plan.rows.filter((r) => !r.topic || !r.funnel || !r.objective);
  if (empty.length) return fail('PLAN_INCOMPLETE', `Posts ${empty.map((r) => r.slot + 1).join(', ')} need a topic, funnel and objective.`);
  const updated = await SocialMonthPlan.updateOne({ _id: plan._id, status: 'review' }, { $set: { status: 'approved', approvedAt: now, approvedBy: userId || null } });
  if (!updated.matchedCount) return fail('CONFLICT', 'The plan changed. Reload and try again.');
  return { success: true, plan: toApiMonthPlan(await SocialMonthPlan.findById(plan._id).lean(), now.getTime()) };
}

export default { getCalendarSettings, updateCalendarSettings, validateCalendarSettings, getMonthPlanState, previewMonthPlanRequest, startMonthPlan, runMonthPlan, applySimilarity, validateRowEdit, updateMonthPlanRow, approveMonthPlan, priorTopicsFor, toApiMonthPlan };
