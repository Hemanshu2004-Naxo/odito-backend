import { TREND_CLAIM_RE, KPIS_BY_OBJECTIVE, PLATFORMS, fitText } from '../aiStrategy/strategyOutputSchema.js';
import { unsupportedFigures } from '../aiContent/contentOutputSchema.js';
import { MAX_HASHTAGS, PLATFORM_TEXT_LIMITS } from '../aiContent/contentConfig.js';
import { ASSET_TYPES } from '../../model/SocialContentCalendarItem.js';
import { validateCalendarBatch, CALENDAR_LIMITS, PURCHASE_CTA_RE, normalizeFormat } from './calendarOutputSchema.js';
import { defaultScene } from './creativeDirection.js';

/**
 * calendarSalvage - the LAST step of a calendar batch, so a calendar never dead-ends on Odito's own checks (owner rule 2026-12-14:
 * "it will generate no matter what"). A real run (asgeyehospital, 2026-12-14) lost a whole 13-post calendar because ONE post listed an
 * asset type Odito does not know, on the second try.
 *
 * When the AI's answers are still refused after the repair attempts, every slot that is still missing is finished here, without another
 * AI call:
 *   1. REPAIR   the AI's own post for that slot is fixed field by field from the validator's messages (a bad optional field is cleared,
 *               a long one shortened, a duplicate topic made unique, a sentence with an unsupported figure / banned phrase / trend
 *               claim removed ...) and validated again, until it passes (a few passes at most);
 *   2. TEMPLATE when the AI gave nothing usable for the slot, Odito writes a plain post from the strategy itself (the slot's pillar, one
 *               of its example topics, a strategy hook, a strategy call to action) and validates it the same way.
 * Every post finished here is marked "needs review" with a note saying what happened. The SAME validator decides: nothing unchecked is saved.
 *
 * Pure: no AI, no database.
 */

export const SALVAGE_NOTES = Object.freeze({
  repaired: 'Odito fixed parts of this post automatically after the AI\'s answer failed its checks. Read it before approving.',
  template: 'Odito wrote this post from your strategy because the AI\'s answer failed its checks. Edit it or rewrite it with AI before approving.',
});
const MAX_REPAIR_PASSES = 6;
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const clone = (v) => JSON.parse(JSON.stringify(v ?? null));
const asText = (v) => (typeof v === 'string' ? v : '');
// eslint-disable-next-line no-control-regex
const stripControl = (s) => s.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '');
const HASHTAG_IN_TEXT = /(^|\s)#[\p{L}\p{N}_]+/gu;
const HASHTAG_RE = /^#[\p{L}\p{N}_]{1,50}$/u;
const SAFE_CTA = 'Learn more';
const TOPIC_SUFFIXES = ['', ': a closer look', ': what to know', ': common questions', ': a quick guide', ': the basics', ': myths and facts', ': tips that help', ': your questions answered', ': how it works'];

const SHORT_FIELDS = Object.freeze({
  deliverable: CALENDAR_LIMITS.deliverable, targetAudience: CALENDAR_LIMITS.audience, occasion: CALENDAR_LIMITS.occasion, topic: CALENDAR_LIMITS.topic,
  angle: CALENDAR_LIMITS.angle, hook: CALENDAR_LIMITS.hook, onCreativeText: CALENDAR_LIMITS.onCreativeText, contentBrief: CALENDAR_LIMITS.brief,
  captionDirection: CALENDAR_LIMITS.captionDirection, primaryCta: CALENDAR_LIMITS.cta, engagementPrompt: CALENDAR_LIMITS.engagementPrompt,
  approvalNotes: CALENDAR_LIMITS.approvalNotes, footerDisclaimer: CALENDAR_LIMITS.disclaimer, creativeDirection: CALENDAR_LIMITS.creativeDirection,
});

/** A short field cleaned and fitted to its limit (never an error). */
const fitShort = (v, max) => { const t = stripControl(asText(v)).replace(/\s+/g, ' ').trim(); return t.length > max ? fitText(t, max).slice(0, max) : t; };
/** A caption cleaned: no hashtags in it, no control characters, fitted to `max`. */
const fitCopy = (v, max) => {
  const t = stripControl(asText(v)).replace(HASHTAG_IN_TEXT, '$1').replace(/\r\n/g, '\n').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  return t.length > max ? fitText(t, max).slice(0, max).trim() : t;
};

/** The words of `text` that would be refused for honesty (a trend claim, a banned phrase, a figure the business did not supply). */
function dishonest(text, { banned, facts }) {
  if (!text) return false;
  if (TREND_CLAIM_RE.test(text)) return true;
  const low = text.toLowerCase();
  if (banned.some((b) => low.includes(b))) return true;
  return facts !== undefined && unsupportedFigures(text, facts).length > 0;
}

/** Removes every sentence that would be refused for honesty, keeping the line breaks of the rest. */
export function scrubText(text, honesty) {
  const t = asText(text);
  if (!dishonest(t, honesty)) return t;
  return t.split('\n').map((line) => (line.match(/[^.!?]+[.!?]*\s*/g) || [line]).filter((s) => !dishonest(s, honesty)).join('').trim()).join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

/** Hashtags that pass: well-formed, unique, within the platforms' maximum; derived from the strategy when it wants some and none are left. */
function fixTags(list, platforms, { strategy, topic }) {
  const enabled = strategy.hashtagStrategy?.enabled === true;
  if (!enabled) return [];
  const max = Math.min(...(platforms.length ? platforms : PLATFORMS).map((p) => MAX_HASHTAGS[p]));
  const seen = new Set();
  const out = [];
  const add = (tag) => { if (HASHTAG_RE.test(tag) && !seen.has(tag.toLowerCase()) && out.length < max) { seen.add(tag.toLowerCase()); out.push(tag); } };
  (Array.isArray(list) ? list : []).forEach((h) => add(typeof h === 'string' ? h.trim() : ''));
  if (!out.length) {
    const words = [...(strategy.hashtagStrategy?.categories || []), topic].filter(Boolean);
    const wanted = Math.max(1, Math.min(max, strategy.hashtagStrategy?.recommendedCount || 3));
    for (const w of words) {
      const tag = `#${String(w).replace(/[^\p{L}\p{N}\s]+/gu, ' ').split(/\s+/).filter(Boolean).map((x) => x[0].toUpperCase() + x.slice(1)).join('').slice(0, 40)}`;
      if (out.length < wanted) add(tag);
    }
    if (!out.length) add('#Tips');
  }
  return out;
}

/** The caption made to fit every platform's limit together with its hashtags. */
function fitForPlatforms(caption, tags, platforms) {
  const room = Math.min(...(platforms.length ? platforms : PLATFORMS).map((p) => PLATFORM_TEXT_LIMITS[p])) - (tags.length ? 2 + tags.join(' ').length : 0);
  return fitCopy(caption, Math.max(40, Math.min(CALENDAR_LIMITS.caption, room)));
}

const safeCta = (cta, objective, strategy) => {
  const ok = (c) => c && !(PURCHASE_CTA_RE.test(c) && objective !== 'conversion');
  if (ok(cta)) return cta;
  const pick = (strategy.ctaStrategy?.preferredCTAs || []).map((c) => fitShort(c, CALENDAR_LIMITS.cta)).find(ok);
  return pick || SAFE_CTA;
};

/** A topic not used yet (topics compare lower-cased). */
function uniqueTopic(topic, used) {
  const base = fitShort(topic, CALENDAR_LIMITS.topic - 30) || 'Tips from our team';
  for (const suffix of TOPIC_SUFFIXES) {
    const t = `${base}${suffix}`;
    if (!used.has(t.toLowerCase())) return t;
  }
  let n = 2;
  while (used.has(`${base} (part ${'abcdefghijklmnopqrstuvwxyz'[n % 26]})`.toLowerCase())) n += 1;
  return `${base} (part ${'abcdefghijklmnopqrstuvwxyz'[n % 26]})`;
}

/**
 * One repair pass over the AI's post for `slot`, driven by the validator's messages. Returns the changed entry (a copy).
 * `ctx` is the validator context of this slot.
 */
export function repairEntry(rawEntry, errors, slot, ctx) {
  const e = isObj(rawEntry) ? clone(rawEntry) : {};
  e.slot = slot.index;
  const strategy = ctx.strategy;
  const hooks = strategy.workingHooks || [];
  const allowedTypes = (strategy.contentMix || []).filter((m) => m.percentage > 0).map((m) => m.type);
  const honesty = { banned: (ctx.prohibitedPhrases || []).map((x) => String(x).trim().toLowerCase()).filter(Boolean), facts: ctx.allowedFactsText };
  const used = new Set(ctx.usedTopics || []);
  const fields = new Set(errors.map((m) => (String(m).match(/^items\[\d+\]\.([A-Za-z]+)/) || [])[1] || (/^items\[\d+\]:/.test(m) ? '*item' : '*')));

  // platforms: the slot's own when fixed, else the selected ones the AI chose (or all selected)
  if (fields.has('platforms') || !Array.isArray(e.platforms)) {
    const chosen = Array.isArray(e.platforms) ? e.platforms.filter((p) => ctx.selectedPlatforms.includes(p)) : [];
    e.platforms = slot.platforms ? [...slot.platforms] : (chosen.length ? [...new Set(chosen)] : [...ctx.selectedPlatforms]);
  }
  const platforms = PLATFORMS.filter((p) => e.platforms.includes(p));

  // enums
  if (fields.has('format')) e.format = normalizeFormat(e.format) && !(normalizeFormat(e.format) === 'text_post' && platforms.includes('instagram')) ? normalizeFormat(e.format) : 'static_post';
  if (fields.has('contentType')) e.contentType = allowedTypes.includes(e.contentType) ? e.contentType : (allowedTypes[0] || 'educational');
  if (fields.has('objective') || !KPIS_BY_OBJECTIVE[e.objective]) e.objective = KPIS_BY_OBJECTIVE[e.objective] ? e.objective : 'awareness';
  if (fields.has('primaryKpi') || !KPIS_BY_OBJECTIVE[e.objective].includes(e.primaryKpi)) e.primaryKpi = KPIS_BY_OBJECTIVE[e.objective][0];
  if (fields.has('requiresReview')) e.requiresReview = true;
  if (fields.has('serviceId')) e.serviceId = null;
  if (fields.has('productId')) e.productId = null;
  if (fields.has('requiredAssets')) e.requiredAssets = (Array.isArray(e.requiredAssets) ? [...new Set(e.requiredAssets)] : []).filter((a) => ASSET_TYPES.includes(a)).slice(0, CALENDAR_LIMITS.assetsMax);

  // honesty problems anywhere in the post: the sentences that carry them are removed from every text field
  const honestyHit = errors.some((m) => /prohibited phrase|trending or viral|figures or addresses|figures or offers/.test(m));
  if (honestyHit) {
    for (const f of [...Object.keys(SHORT_FIELDS), 'caption']) if (typeof e[f] === 'string') e[f] = scrubText(e[f], honesty);
    if (Array.isArray(e.slideTexts)) e.slideTexts = e.slideTexts.map((t) => scrubText(t, honesty)).filter((t) => asText(t).trim());
    if (Array.isArray(e.platformContent)) e.platformContent = e.platformContent.map((pc) => (isObj(pc) ? { ...pc, caption: scrubText(pc.caption, honesty), primaryCta: scrubText(pc.primaryCta, honesty) } : pc));
    for (const f of ['callouts', 'accentWords']) if (Array.isArray(e[f])) e[f] = e[f].filter((t) => !dishonest(asText(t), honesty));
    for (const f of ['badge', 'subline']) if (dishonest(asText(e[f]), honesty)) e[f] = '';
  }

  // short text fields: cleaned and fitted
  for (const [f, max] of Object.entries(SHORT_FIELDS)) if (fields.has(f) || honestyHit || typeof e[f] !== 'string') e[f] = fitShort(e[f], max);

  // the hook: a strategy hook by index, or the AI's own text
  if (fields.has('hookRef')) e.hookRef = null;
  if (fields.has('hook') && !e.hook) { if (hooks.length) e.hookRef = 0; else e.hook = e.topic || ''; }

  // the topic: never empty, never one already planned
  if (fields.has('topic') || !e.topic) e.topic = uniqueTopic(e.topic || slot.pillar || 'Tips from our team', used);

  // the call to action
  if (fields.has('primaryCta') || !e.primaryCta) e.primaryCta = safeCta(fitShort(e.primaryCta, CALENDAR_LIMITS.cta), e.objective, strategy);

  // the copy
  e.hashtags = fields.has('hashtags') || fields.has('caption') ? fixTags(e.hashtags, platforms, { strategy, topic: e.topic }) : e.hashtags;
  if (fields.has('caption') || honestyHit || typeof e.caption !== 'string') {
    let caption = fitCopy(e.caption, CALENDAR_LIMITS.caption);
    if (!caption) caption = [e.hook || (hooks[e.hookRef]?.hook) || e.topic, e.contentBrief, e.primaryCta].filter(Boolean).join('\n\n');
    e.caption = fitForPlatforms(caption, Array.isArray(e.hashtags) ? e.hashtags : [], platforms);
  }
  if (fields.has('platformContent') || !Array.isArray(e.platformContent)) {
    e.platformContent = platforms.length < 2 ? [] : platforms.map((p) => {
      const given = (Array.isArray(e.platformContent) ? e.platformContent : []).find((pc) => isObj(pc) && pc.platform === p) || {};
      const tags = fixTags(given.hashtags ?? e.hashtags, [p], { strategy, topic: e.topic });
      return { platform: p, caption: fitForPlatforms(fitCopy(given.caption, CALENDAR_LIMITS.caption) || e.caption, tags, [p]), primaryCta: safeCta(fitShort(given.primaryCta, CALENDAR_LIMITS.cta) || e.primaryCta, e.objective, strategy), hashtags: tags };
    });
  }

  // carousel slides: a slide with a web address is dropped; too few left and the post becomes a single image
  if (fields.has('slideTexts') || (e.format === 'carousel' && !Array.isArray(e.slideTexts))) {
    const slides = (Array.isArray(e.slideTexts) ? e.slideTexts : []).map((t) => fitShort(t, CALENDAR_LIMITS.slideText)).filter((t) => t && !/(https?:\/\/|www\.)\S+|\b[a-z0-9-]+\.(com|net|org|in|co|io|info|biz|us|uk)\b/i.test(t));
    if (slides.length >= CALENDAR_LIMITS.slidesMin) e.slideTexts = slides.slice(0, CALENDAR_LIMITS.slidesMax);
    else { e.format = 'static_post'; e.slideTexts = []; e.slideScenes = []; e.deliverable = 'Single image post'; }
  }

  // the picture and the design extras: a safe scene; optional printed words cleared
  if (fields.has('scene') || fields.has('creativeDirection') || !isObj(e.scene)) { e.scene = defaultScene({ headline: e.onCreativeText || e.hook, topic: e.topic }); delete e.creativeDirection; }
  if (fields.has('callouts')) e.callouts = [];
  if (fields.has('accentWords')) e.accentWords = [];
  if (fields.has('badge')) e.badge = '';
  if (fields.has('subline')) e.subline = '';
  if (fields.has('slideScenes')) delete e.slideScenes; // the design step then takes each slide's picture from the cover, as for older posts
  if (fields.has('template')) e.template = 'B';
  return e;
}

/** A plain post written from the strategy alone for `slot` (no AI): the slot's pillar, an example topic, a strategy hook and call to action. */
export function templateEntry(slot, ctx, n = 0) {
  const strategy = ctx.strategy;
  const used = new Set(ctx.usedTopics || []);
  const pillar = (strategy.contentPillars || []).find((p) => p.name === slot.pillar) || {};
  const examples = (pillar.exampleTopics || []).map((t) => fitShort(t, CALENDAR_LIMITS.topic - 30)).filter(Boolean);
  const topicBase = examples.find((t) => !used.has(t.toLowerCase())) || examples[n % (examples.length || 1)] || slot.pillar || 'Tips from our team';
  const topic = uniqueTopic(topicBase, used);
  const hooks = strategy.workingHooks || [];
  const hookRef = hooks.length ? (slot.index + n) % hooks.length : null;
  const hook = hookRef !== null ? hooks[hookRef].hook : topic;
  const allowedTypes = (strategy.contentMix || []).filter((m) => m.percentage > 0).map((m) => m.type);
  const contentType = allowedTypes.includes('educational') ? 'educational' : (allowedTypes[0] || 'educational');
  const objective = 'awareness';
  const platforms = slot.platforms ? [...slot.platforms] : [...ctx.selectedPlatforms];
  const primaryCta = safeCta('', objective, strategy);
  const brief = fitShort(pillar.description || `A helpful post about ${topic}.`, CALENDAR_LIMITS.brief);
  const hashtags = fixTags([], platforms, { strategy, topic });
  const caption = fitForPlatforms([hook, brief, primaryCta].filter(Boolean).join('\n\n'), hashtags, platforms);
  return {
    slot: slot.index,
    platforms,
    format: 'static_post',
    deliverable: 'Single image post',
    contentType,
    objective,
    primaryKpi: KPIS_BY_OBJECTIVE[objective][0],
    targetAudience: '',
    occasion: '',
    topic,
    angle: '',
    hook: hookRef !== null ? '' : hook,
    hookRef,
    onCreativeText: '',
    slideTexts: [],
    scene: defaultScene({ headline: hook, topic }),
    pictureStyle: '3d_render',
    template: 'B',
    accentWords: [],
    callouts: [],
    badge: '',
    subline: '',
    slideScenes: [],
    contentBrief: brief,
    captionDirection: 'Written by Odito from the strategy: make it specific to the business before approving.',
    primaryCta,
    engagementPrompt: '',
    caption,
    hashtags,
    platformContent: platforms.length < 2 ? [] : platforms.map((p) => {
      const tags = fixTags(hashtags, [p], { strategy, topic });
      return { platform: p, caption: fitForPlatforms(caption, tags, [p]), primaryCta, hashtags: tags };
    }),
    requiredAssets: [],
    serviceId: null,
    productId: null,
    requiresReview: true,
    approvalNotes: SALVAGE_NOTES.template,
    footerDisclaimer: '',
  };
}

const withNote = (item, note) => ({ ...item, requiresReview: true, approvalNotes: fitShort(note, CALENDAR_LIMITS.approvalNotes) });

/** Validates one entry for one slot, repairing it up to MAX_REPAIR_PASSES times. Returns { item, adjusted } or null. */
function settleEntry(entry, slot, checkCtx) {
  let current = entry;
  for (let pass = 0; pass <= MAX_REPAIR_PASSES; pass += 1) {
    const ctx = checkCtx([slot]);
    const check = validateCalendarBatch({ items: [{ ...current, slot: slot.index }] }, ctx);
    if (check.ok) return { item: check.items[0], adjusted: check.adjusted || [] };
    if (pass === MAX_REPAIR_PASSES) return null;
    current = repairEntry(current, check.errors, slot, ctx);
  }
  return null;
}

/**
 * Finishes every `pending` slot without another AI call: the AI's own post for the slot (from `raw`, the last answer) repaired, else a
 * template post. `checkCtx(slots)` returns the validator context (lenient); its usedTopics must already hold every planned topic.
 * Returns { items, report: [{ slot, how: 'repaired'|'template' }] }. Throws only when even a template post cannot pass (a broken strategy).
 */
export function salvageSlots(raw, pending, checkCtx, { answers = [] } = {}) {
  const items = [];
  const report = [];
  const taken = new Set();
  const lastFirst = [raw, ...answers.slice().reverse()].filter(Boolean);
  const entryFor = (slot) => {
    for (const answer of lastFirst) {
      const list = isObj(answer) && Array.isArray(answer.items) ? answer.items : [];
      const found = list.find((it) => isObj(it) && it.slot === slot.index);
      if (found) return found;
    }
    return null;
  };
  // the topics this salvage adds count as planned for the next slot
  const ctxNow = (slots) => { const c = checkCtx(slots); c.usedTopics = new Set([...(c.usedTopics || []), ...taken]); return c; };

  for (const slot of pending) {
    const own = entryFor(slot);
    let done = own ? settleEntry(own, slot, ctxNow) : null;
    let how = 'repaired';
    if (!done) {
      how = 'template';
      for (let n = 0; n < 3 && !done; n += 1) done = settleEntry(templateEntry(slot, ctxNow([slot]), n), slot, ctxNow);
    }
    if (!done) throw Object.assign(new Error('CALENDAR_INVALID'), { code: 'CALENDAR_INVALID' });
    const item = withNote(done.item, how === 'template' ? SALVAGE_NOTES.template : SALVAGE_NOTES.repaired);
    taken.add(item.topic.toLowerCase());
    items.push(item);
    report.push({ slot: slot.index, date: slot.date, how });
  }
  return { items, report };
}

export default { salvageSlots, repairEntry, templateEntry, scrubText, SALVAGE_NOTES };
