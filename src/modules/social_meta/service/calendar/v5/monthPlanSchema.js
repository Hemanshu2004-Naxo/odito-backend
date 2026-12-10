import { MARKETING_OBJECTIVES, KPIS_BY_OBJECTIVE, fitText, FIT_TOLERANCE } from '../../aiStrategy/strategyOutputSchema.js';
import { unsupportedFigures } from '../../aiContent/contentOutputSchema.js';
import { ALL_KPIS } from '../calendarOutputSchema.js';
import { unsupportedClaims } from './claims.js';
import { findSimilarTopics } from './topicSimilarity.js';

/**
 * Calendar v5 stage B - the month plan. ONE definition used twice:
 *   buildMonthPlanToolSchema()  the forced tool schema handed to the model;
 *   validateMonthPlan()         the strict server-side validator (every row rebuilt from known keys).
 *
 * Code already decided each slot's date, time, format, pillar, platforms and key date; the model fills in only
 * funnel, topic, objective, KPI, hook idea, audience and (optionally) the offer the post is about.
 *
 * Hard rules (a violation rejects the plan, which gets ONE repair):
 *   structure    exactly one row per slot; known enums; bounded text; no control characters
 *   audience     audienceRef is one of the strategy's audiences (when it has any)
 *   offers       offerRef is null or the name of an offer the user entered for THIS month; a "free audit" / "20% off" with no offer is refused
 *   facts        no claim words (most, always, best, ...) and no figures the business facts do not support; no prohibited phrase
 *   similarity   no two rows (and no row and last month's post) on the same topic - checked here so the repair can fix it;
 *                rows still similar after the repair are FLAGGED for the user (similarTo), never silently kept or dropped
 */

export const MONTH_PLAN_TOOL_NAME = 'emit_month_plan';
export const FUNNEL_STAGES = Object.freeze(['tofu', 'mofu', 'bofu']);
export const FUNNEL_LABELS = Object.freeze({ tofu: 'Reach new people', mofu: 'Build trust', bofu: 'Ask for action' });
export const MONTH_PLAN_LIMITS = Object.freeze({ topic: 120, hookIdea: 150, audienceRef: 160, topicMin: 8 });

// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;
/** Offer language that needs an offer the user entered (the #42 "Audit both sides free" case). */
export const OFFER_TALK_RE = /\bfree\s+(?:audit|consultation|consult|trial|check(?:-?up)?|session|delivery|gift|sample|quote|assessment|demo)s?\b|\b\d+\s?%\s?off\b|\bdiscount(?:s|ed)?\b|\bcoupon\b|\bpromo\s?code\b|\bbogo\b|\bbuy\s+one\s+get\b/i;

/** The audiences a row may name: the strategy's primary audience and its secondary audiences (personas come later). */
export function strategyAudiences(strategy) {
  const a = strategy?.audience || {};
  return [...new Set([a.primaryAudience, ...(a.secondaryAudiences || [])].map((x) => (typeof x === 'string' ? x.trim() : '')).filter(Boolean))];
}

export function buildMonthPlanToolSchema({ slots, audiences = [], offerNames = [] }) {
  const n = slots.length;
  return {
    type: 'object',
    additionalProperties: false,
    required: ['rows'],
    properties: {
      rows: {
        type: 'array', minItems: n, maxItems: n,
        items: {
          type: 'object', additionalProperties: false,
          required: ['slot', 'funnel', 'topic', 'objective', 'primaryKpi', 'hookIdea', 'audienceRef', 'offerRef'],
          properties: {
            slot: { type: 'integer', enum: slots.map((s) => s.slot) },
            funnel: { type: 'string', enum: [...FUNNEL_STAGES], description: 'tofu = reach new people, mofu = build trust with people who know you, bofu = ask for an action.' },
            topic: { type: 'string', maxLength: MONTH_PLAN_LIMITS.topic, description: 'What this ONE post is about, specific enough that no other post in the month could share it.' },
            objective: { type: 'string', enum: [...MARKETING_OBJECTIVES] },
            primaryKpi: { type: 'string', enum: [...ALL_KPIS], description: 'The one metric that measures the objective.' },
            hookIdea: { type: 'string', maxLength: MONTH_PLAN_LIMITS.hookIdea, description: 'The idea for the first line or first 2 seconds. Not the final words.' },
            audienceRef: audiences.length ? { type: 'string', enum: audiences } : { type: 'string', maxLength: MONTH_PLAN_LIMITS.audienceRef },
            offerRef: offerNames.length ? { type: ['string', 'null'], enum: [...offerNames, null] } : { type: 'null' },
          },
        },
      },
    },
  };
}

function text(value, path, max, errors, { min = 1 } = {}) {
  if (typeof value !== 'string') { errors.push(`${path} must be text`); return null; }
  const t = value.normalize('NFC').replace(/\s+/g, ' ').trim();
  if (CONTROL_RE.test(t)) { errors.push(`${path} contains control characters`); return null; }
  if (t.length < min) { errors.push(`${path} is too short`); return null; }
  if (t.length > max * FIT_TOLERANCE) { errors.push(`${path} is longer than ${max} characters`); return null; }
  return fitText(t, max);
}

/**
 * Validates the model's month plan.
 * ctx: { slots: [{ slot, occasion, ... }], audiences, offers: [{ name, details }], keyDates, prohibitedPhrases, allowedFactsText, priorTopics }
 * Returns { ok, rows, errors, warnings, adjusted, similar } - `rows` only when ok. `similar` is reported separately (it does not make ok false):
 * the caller decides whether to spend the repair on it.
 */
export function validateMonthPlan(raw, ctx) {
  const errors = [];
  const warnings = [];
  const adjusted = [];
  const slots = ctx.slots || [];
  const bySlot = new Map(slots.map((s) => [s.slot, s]));
  const audiences = ctx.audiences || [];
  const offers = ctx.offers || [];
  const offerByName = new Map(offers.map((o) => [o.name.toLowerCase(), o.name]));
  const prohibited = (ctx.prohibitedPhrases || []).map((p) => String(p).toLowerCase()).filter(Boolean);
  const facts = [ctx.allowedFactsText || '', ...offers.map((o) => `${o.name} ${o.details || ''}`), ...(ctx.keyDates || []).map((k) => `${k.name} ${k.details || ''}`)].join(' \n ');

  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.rows)) return { ok: false, errors: ['the answer must be an object with a "rows" list'], warnings, adjusted, rows: null, similar: [] };
  if (raw.rows.length !== slots.length) errors.push(`expected ${slots.length} rows, got ${raw.rows.length}`);

  const seen = new Set();
  const rows = [];
  raw.rows.forEach((r, i) => {
    const p = `rows[${i}]`;
    if (!r || typeof r !== 'object') { errors.push(`${p} must be an object`); return; }
    const slot = r.slot;
    if (!bySlot.has(slot)) { errors.push(`${p}.slot ${slot} is not one of the requested slots`); return; }
    if (seen.has(slot)) { errors.push(`slot ${slot} is planned twice`); return; }
    seen.add(slot);
    const sp = `slot ${slot}`;
    const funnel = FUNNEL_STAGES.includes(r.funnel) ? r.funnel : (errors.push(`${sp}.funnel must be one of ${FUNNEL_STAGES.join(', ')}`), null);
    const topic = text(r.topic, `${sp}.topic`, MONTH_PLAN_LIMITS.topic, errors, { min: MONTH_PLAN_LIMITS.topicMin });
    const hookIdea = text(r.hookIdea, `${sp}.hookIdea`, MONTH_PLAN_LIMITS.hookIdea, errors);
    const objective = MARKETING_OBJECTIVES.includes(r.objective) ? r.objective : (errors.push(`${sp}.objective must be one of ${MARKETING_OBJECTIVES.join(', ')}`), null);
    let primaryKpi = ALL_KPIS.includes(r.primaryKpi) ? r.primaryKpi : (errors.push(`${sp}.primaryKpi must be one of ${ALL_KPIS.join(', ')}`), null);
    if (objective && primaryKpi && !KPIS_BY_OBJECTIVE[objective].includes(primaryKpi)) {
      adjusted.push(`${sp}: primaryKpi ${primaryKpi} does not measure ${objective}; set to ${KPIS_BY_OBJECTIVE[objective][0]}`);
      primaryKpi = KPIS_BY_OBJECTIVE[objective][0];
    }
    let audienceRef = typeof r.audienceRef === 'string' ? r.audienceRef.trim() : '';
    if (audiences.length) {
      const match = audiences.find((a) => a.toLowerCase() === audienceRef.toLowerCase());
      if (!match) errors.push(`${sp}.audienceRef must be one of the strategy's audiences`);
      else audienceRef = match;
    } else {
      audienceRef = audienceRef ? fitText(audienceRef, MONTH_PLAN_LIMITS.audienceRef) : null;
    }
    let offerRef = null;
    if (r.offerRef !== null && r.offerRef !== undefined && r.offerRef !== '') {
      offerRef = typeof r.offerRef === 'string' ? offerByName.get(r.offerRef.trim().toLowerCase()) || null : null;
      if (!offerRef) errors.push(`${sp}.offerRef "${String(r.offerRef).slice(0, 60)}" is not one of this month's offers${offers.length ? '' : ' (there are none: use null)'}`);
    }

    const words = `${topic || ''} \n ${hookIdea || ''}`;
    if (topic && hookIdea) {
      const lower = words.toLowerCase();
      const hit = prohibited.find((ph) => lower.includes(ph));
      if (hit) errors.push(`${sp} uses the prohibited phrase "${hit}"`);
      const claims = unsupportedClaims(words, facts);
      if (claims.length) errors.push(`${sp} makes an unsupported claim (${claims.join(', ')}); say what the post shows instead`);
      const figures = unsupportedFigures(words, facts);
      if (figures.length) errors.push(`${sp} states figures that are not in the business facts: ${figures.slice(0, 3).join(', ')}`);
      if (!offerRef && OFFER_TALK_RE.test(words) && !OFFER_TALK_RE.test(facts)) errors.push(`${sp} mentions an offer or discount that is not one of this month's offers`);
      const occasion = bySlot.get(slot).occasion;
      if (occasion && !occasionMentioned(words, occasion.name)) warnings.push(`${sp}: this post is on the key date "${occasion.name}", but its topic does not name it`);
    }
    rows.push({ slot, funnel, topic, objective, primaryKpi, hookIdea, audienceRef, offerRef, personaId: null });
  });
  for (const s of slots) if (!seen.has(s.slot)) errors.push(`slot ${s.slot} is missing`);

  if (rows.length >= 6) {
    const missing = FUNNEL_STAGES.filter((f) => !rows.some((r) => r.funnel === f));
    if (missing.length) warnings.push(`no post is planned to ${missing.map((f) => FUNNEL_LABELS[f].toLowerCase()).join(' or ')}`);
  }

  const similar = errors.length ? [] : findSimilarTopics(rows.sort((a, b) => a.slot - b.slot), ctx.priorTopics || []);
  if (errors.length) return { ok: false, errors, warnings, adjusted, rows: null, similar };
  return { ok: true, errors: [], warnings, adjusted, rows: rows.sort((a, b) => a.slot - b.slot), similar };
}

/** Does `text` mention the key date by at least one of its content words (any language)? */
export function occasionMentioned(text, name) {
  const norm = (s) => String(s || '').normalize('NFC').toLocaleLowerCase();
  const words = (norm(name).match(/[\p{L}\p{M}\p{N}]+/gu) || []).filter((w) => [...w].length > 2);
  const hay = norm(text);
  return !words.length || words.some((w) => hay.includes(w));
}

/** The repair messages for similar rows (one per pair). */
export function similarityFeedback(similar) {
  return similar.map((s) => (s.otherSlot !== null
    ? `slot ${s.slot}'s topic is too close to slot ${s.otherSlot} ("${s.otherTopic}"): give one of them a different subject`
    : `slot ${s.slot}'s topic is too close to a post from last month ("${s.otherTopic}"): choose a different subject`));
}

export default { MONTH_PLAN_TOOL_NAME, FUNNEL_STAGES, FUNNEL_LABELS, MONTH_PLAN_LIMITS, OFFER_TALK_RE, strategyAudiences, buildMonthPlanToolSchema, validateMonthPlan, occasionMentioned, similarityFeedback };
