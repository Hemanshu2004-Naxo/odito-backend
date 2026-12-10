import { TREND_CLAIM_RE, PROHIBITION_RE, PLATFORMS, fitText, FIT_TOLERANCE } from '../../aiStrategy/strategyOutputSchema.js';
import { unsupportedFigures } from '../../aiContent/contentOutputSchema.js';
import { PLATFORM_TEXT_LIMITS } from '../../aiContent/contentConfig.js';
import { PURCHASE_CTA_RE } from '../calendarOutputSchema.js';
import { WEB_ADDRESS_RE } from '../calendarItemRules.js';
import { OFFER_TALK_RE } from './monthPlanSchema.js';
import { unsupportedClaims } from './claims.js';
import { V5_FORMATS } from './formatPlan.js';
import { sceneSchema, applySceneCheck, directionFromScene } from '../creativeDirection.js';

/**
 * Calendar v5 stage C - the details of ONE post, from ONE approved month plan row. Two formats only (v5 has no Reels):
 *
 *   static_post  headline + subline (printed on the picture), a call to action
 *   carousel     cover { headline, kicker|null }, 3-8 point slides, last slide { cta, saveShareLine }  -> 5 to 10 slides in all
 *
 * and for both: the caption, at most 5 hashtags, 3 SEO keywords, an engagement prompt { type, text }, notes for Facebook, and ONE
 * concrete scene { object, action, setting } + picture style. The scene is written into creativeDirection ("Scene: ... Style: ...") so
 * the existing design step reads it; PART 2 (template fields) is not built.
 *
 * Code decides, never the AI: the date, time, format, pillar, platforms, topic, objective and KPI come from the approved row.
 * Code limits:
 *   hashtags   deduped case-insensitively, the first 5 kept; more than 8 (after dedupe) -> one repair
 *   slides     3-8 point slides; more than 8 are trimmed; fewer than 3 -> repair. 12 words per slide is a GUIDE (a warning), never a reject
 *   honesty    claim words, offers, figures, web addresses on the picture, trend claims, banned phrases -> repair
 *
 * Pure: no AI, no database. buildPostDetailToolSchema() and validatePostDetail() are written from the same constants.
 */

export const POST_DETAIL_TOOL_NAME = 'emit_post_details';
export const POST_DETAIL_LIMITS = Object.freeze({
  headline: 70, subline: 100, kicker: 40, slide: 120, slideWordsGuide: 12, slidesMin: 3, slidesMax: 8, saveShareLine: 60, cta: 60,
  hook: 150, angle: 200, brief: 380, caption: 1800, hashtag: 50, hashtagsKeep: 5, hashtagsRepairOver: 8,
  seoKeywords: 3, seoKeyword: 40, engagement: 140, facebookNotes: 200, sceneObject: 80, sceneAction: 100, sceneSetting: 80,
  approvalNotes: 220, disclaimer: 160,
});
export const ENGAGEMENT_TYPES = Object.freeze(['question', 'poll', 'share_prompt', 'save_prompt', 'tag_a_friend']);
export const PICTURE_STYLES = Object.freeze(['photo', 'illustration', 'flat_graphic', '3d_render']);

const str = (maxLength, description) => ({ type: 'string', maxLength, ...(description ? { description } : {}) });

/** The forced tool for one post of `format`, targeting `platforms`. */
export function buildPostDetailToolSchema({ format, platforms = ['instagram'] }) {
  if (!V5_FORMATS.includes(format)) throw new Error(`unknown v5 format ${format}`);
  const L = POST_DETAIL_LIMITS;
  const both = platforms.length > 1;
  const common = {
    hook: str(L.hook, 'The opening line of the caption, written from the approved hook idea.'),
    angle: str(L.angle, 'The point of view this post takes, in one sentence.'),
    contentBrief: str(L.brief, 'What the post covers, in two sentences at most. NOT the caption.'),
    caption: str(L.caption, 'The complete, ready-to-post caption. Opens with the hook, ends with the call to action, contains NO hashtags.'),
    hashtags: { type: 'array', maxItems: 12, items: str(L.hashtag), description: `At most ${L.hashtagsKeep} hashtags starting with #, no duplicates. Empty when the strategy does not recommend hashtags.` },
    seoKeywords: { type: 'array', minItems: L.seoKeywords, maxItems: L.seoKeywords, items: str(L.seoKeyword), description: 'Exactly 3 short phrases people would search for, taken from the topic.' },
    engagement: {
      type: 'object', additionalProperties: false, required: ['type', 'text'],
      properties: { type: { type: 'string', enum: [...ENGAGEMENT_TYPES] }, text: str(L.engagement, 'The line that invites a reply, a save or a share.') },
    },
    facebookNotes: str(L.facebookNotes, platforms.includes('facebook') ? 'How to adapt this post for Facebook, in one or two sentences.' : 'An empty string (this post is not for Facebook).'),
    scene: sceneSchema(),
    pictureStyle: { type: 'string', enum: [...PICTURE_STYLES] },
    requiresReview: { type: 'boolean', description: 'True for medical / legal / financial / product-claim / promotional content.' },
    approvalNotes: str(L.approvalNotes, 'What the person should check before approving, or an empty string.'),
    footerDisclaimer: str(L.disclaimer, 'Only when a disclaimer is genuinely needed, otherwise an empty string.'),
    ...(both ? {
      platformContent: {
        type: 'array', minItems: 2, maxItems: 2,
        description: 'One entry per platform with its own adapted caption, call to action and hashtags (Instagram shorter and more visual, Facebook may say more).',
        items: {
          type: 'object', additionalProperties: false, required: ['platform', 'caption', 'primaryCta', 'hashtags'],
          properties: { platform: { type: 'string', enum: [...platforms] }, caption: str(L.caption), primaryCta: str(L.cta), hashtags: { type: 'array', maxItems: 12, items: str(L.hashtag) } },
        },
      },
    } : {}),
  };
  const byFormat = format === 'static_post'
    ? {
      headline: str(L.headline, 'Printed on the picture exactly as written: the one point of the post, short.'),
      subline: str(L.subline, 'Printed under the headline: one supporting line.'),
      primaryCta: str(L.cta, 'The call to action.'),
    }
    : {
      cover: {
        type: 'object', additionalProperties: false, required: ['headline', 'kicker'],
        properties: { headline: str(L.headline, 'Printed on the first slide exactly as written.'), kicker: { type: ['string', 'null'], maxLength: L.kicker, description: 'A short label above the headline, or null.' } },
      },
      slides: { type: 'array', minItems: L.slidesMin, maxItems: L.slidesMax, items: str(L.slide), description: `The point slides between the cover and the last slide, in order: ${L.slidesMin} to ${L.slidesMax}, about ${L.slideWordsGuide} words each, one point per slide, the same points as the caption.` },
      lastSlide: {
        type: 'object', additionalProperties: false, required: ['cta', 'saveShareLine'],
        properties: { cta: str(L.cta, 'The call to action printed on the last slide.'), saveShareLine: str(L.saveShareLine, 'One line asking to save or share the carousel.') },
      },
    };
  const properties = { ...byFormat, ...common };
  return { type: 'object', additionalProperties: false, required: Object.keys(properties), properties };
}

// ── validation ───────────────────────────────────────────────────────────────

// eslint-disable-next-line no-control-regex
const BAD_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;
const HASHTAG_RE = /^#[\p{L}\p{N}_]{1,50}$/u;
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
/**
 * v5 adds to the shared figure guard (which catches prices, percentages, "5,000", links, phones): a bare number of 3 or more digits
 * ("5000 families", "300+ patients") that the facts do not contain. Years (1900-2099) are not counted.
 */
export function unsupportedNumbers(text, factsText = '') {
  const facts = String(factsText || '').replace(/[,\s]/g, ' ');
  const found = new Set();
  for (const m of String(text || '').match(/(?<![\d.,])\d{3,}(?![\d.,]\d)/g) || []) {
    const n = Number(m);
    if (n >= 1900 && n <= 2099) continue;
    if (!new RegExp(`(^|\\D)${m}(\\D|$)`).test(facts)) found.add(m);
  }
  return [...found];
}
const wordCount = (s) => String(s || '').trim().split(/\s+/).filter(Boolean).length;

/** "Scene: a printed results page - a hand underlines one title - on a desk by a window. Style: photo." (fits creativeDirection, 360). */
export function sceneDirection(scene, pictureStyle) {
  // one direction format for every calendar engine (creativeDirection.js)
  return directionFromScene(scene, PICTURE_STYLES.includes(pictureStyle) ? pictureStyle : 'photo');
}

/**
 * @param {unknown} raw  the model's tool input
 * @param {object} ctx
 * @param {object} ctx.row  the approved month plan row (slot, format, platforms, topic, hookIdea, objective, offerRef, occasion, ...)
 * @param {object} [ctx.strategy]  for hashtagStrategy
 * @param {string[]} [ctx.prohibitedPhrases]
 * @param {string} [ctx.allowedFactsText]  the business facts (snapshot + strategy)
 * @param {{name:string, details?:string|null}|null} [ctx.offer]  the row's offer, when it has one (the only offer this post may mention)
 * @param {string[]} [ctx.complianceLimits]
 * @returns {{ ok: boolean, post: object|null, errors: string[], warnings: string[], adjusted: string[] }}
 */
export function validatePostDetail(raw, ctx) {
  const { row } = ctx;
  const L = POST_DETAIL_LIMITS;
  const errors = [];
  const warnings = [];
  const adjusted = [];
  const fail = (path, message) => { if (errors.length < 20) errors.push(`${path}: ${message}`); };
  if (!isObj(raw)) return { ok: false, post: null, errors: ['the answer must be an object'], warnings, adjusted };
  const format = row.format;
  const platforms = PLATFORMS.filter((p) => (row.platforms || []).includes(p));

  const text = (v, path, max, { allowEmpty = true } = {}) => {
    if (typeof v !== 'string') { fail(path, 'must be text'); return ''; }
    const t = v.replace(/\s+/g, ' ').trim();
    if (!t && !allowEmpty) { fail(path, 'must not be empty'); return ''; }
    if (BAD_CHARS.test(t)) { fail(path, 'contains control characters'); return ''; }
    if (t.length > max) {
      if (t.length > max * FIT_TOLERANCE) { fail(path, `must be ${max} characters or fewer`); return t.slice(0, max); }
      adjusted.push(`${path}: shortened to ${max} characters`);
      return fitText(t, max);
    }
    return t;
  };
  const copy = (v, path, max) => {
    if (typeof v !== 'string') { fail(path, 'must be text'); return ''; }
    const t = v.replace(/\r\n/g, '\n').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
    if (!t) { fail(path, 'must not be empty: write the complete caption'); return ''; }
    if (t.length > max) { fail(path, `must be ${max} characters or fewer`); return t.slice(0, max); }
    if (BAD_CHARS.test(t)) { fail(path, 'contains control characters'); return ''; }
    if (/(^|\s)#[\p{L}\p{N}_]+/u.test(t)) fail(path, 'must not contain hashtags (put them in "hashtags")');
    return t;
  };
  const tagsRecommended = ctx.strategy?.hashtagStrategy?.enabled === true;
  const tagList = (v, path) => {
    if (!Array.isArray(v)) { fail(path, 'must be a list'); return []; }
    const out = [];
    const seen = new Set();
    let dupes = 0;
    v.forEach((h, i) => {
      const tag = typeof h === 'string' ? h.trim() : '';
      if (!HASHTAG_RE.test(tag)) { fail(`${path}[${i}]`, 'must start with # and contain only letters, numbers or underscores'); return; }
      if (seen.has(tag.toLowerCase())) { dupes += 1; return; }
      seen.add(tag.toLowerCase());
      out.push(tag);
    });
    if (dupes) adjusted.push(`${path}: ${dupes} duplicate${dupes === 1 ? '' : 's'} removed`);
    if (!tagsRecommended && out.length) { fail(path, 'must be empty - the strategy does not recommend hashtags'); return []; }
    if (out.length > L.hashtagsRepairOver) { fail(path, `has ${out.length} hashtags; use at most ${L.hashtagsKeep}`); return out.slice(0, L.hashtagsKeep); }
    if (out.length > L.hashtagsKeep) { adjusted.push(`${path}: trimmed to ${L.hashtagsKeep}`); out.length = L.hashtagsKeep; }
    return out;
  };
  const checkLength = (path, caption, tags, forPlatforms) => {
    for (const platform of forPlatforms) {
      const total = caption.length + (tags.length ? 2 + tags.join(' ').length : 0);
      if (total > PLATFORM_TEXT_LIMITS[platform]) fail(path, `the post (with hashtags) must be ${PLATFORM_TEXT_LIMITS[platform]} characters or fewer for ${platform}`);
    }
  };
  const objective = row.objective;
  const ctaCheck = (cta, path) => { if (cta && PURCHASE_CTA_RE.test(cta) && objective !== 'conversion') fail(path, `"${cta}" asks for a purchase, which only suits a conversion objective`); };

  // format-specific printed words
  const printed = {}; // field -> text that is printed on the picture
  let headline = '';
  let subline = '';
  let kicker = null;
  let slides = [];
  let lastSlide = null;
  let primaryCta = '';
  if (format === 'static_post') {
    headline = text(raw.headline, 'headline', L.headline, { allowEmpty: false });
    subline = text(raw.subline, 'subline', L.subline);
    primaryCta = text(raw.primaryCta, 'primaryCta', L.cta, { allowEmpty: false });
    Object.assign(printed, { headline, subline, primaryCta });
  } else if (format === 'carousel') {
    if (!isObj(raw.cover)) fail('cover', 'must be an object { headline, kicker }');
    headline = text(raw.cover?.headline, 'cover.headline', L.headline, { allowEmpty: false });
    kicker = raw.cover?.kicker === null || raw.cover?.kicker === undefined || raw.cover?.kicker === '' ? null : text(raw.cover.kicker, 'cover.kicker', L.kicker) || null;
    if (!Array.isArray(raw.slides)) fail('slides', 'must be a list');
    slides = (Array.isArray(raw.slides) ? raw.slides : []).map((s, j) => text(s, `slides[${j}]`, L.slide)).filter(Boolean);
    if (slides.length < L.slidesMin) fail('slides', `a carousel needs ${L.slidesMin} to ${L.slidesMax} point slides (got ${slides.length})`);
    if (slides.length > L.slidesMax) { adjusted.push(`slides: trimmed to ${L.slidesMax}`); slides = slides.slice(0, L.slidesMax); }
    slides.forEach((s, j) => { if (wordCount(s) > L.slideWordsGuide) warnings.push(`Slide ${j + 1} has ${wordCount(s)} words; about ${L.slideWordsGuide} reads best.`); });
    if (!isObj(raw.lastSlide)) fail('lastSlide', 'must be an object { cta, saveShareLine }');
    lastSlide = { cta: text(raw.lastSlide?.cta, 'lastSlide.cta', L.cta, { allowEmpty: false }), saveShareLine: text(raw.lastSlide?.saveShareLine, 'lastSlide.saveShareLine', L.saveShareLine) };
    primaryCta = lastSlide.cta;
    Object.assign(printed, { 'cover.headline': headline, 'cover.kicker': kicker || '', 'lastSlide.cta': lastSlide.cta, 'lastSlide.saveShareLine': lastSlide.saveShareLine });
    slides.forEach((s, j) => { printed[`slides[${j}]`] = s; });
  } else {
    fail('format', `"${format}" is not a v5 format`);
  }
  for (const [path, value] of Object.entries(printed)) if (value && WEB_ADDRESS_RE.test(value)) fail(path, 'must not contain a web address (it goes in the caption)');
  ctaCheck(primaryCta, format === 'carousel' ? 'lastSlide.cta' : 'primaryCta');

  // common
  const hook = text(raw.hook, 'hook', L.hook, { allowEmpty: false });
  const angle = text(raw.angle, 'angle', L.angle);
  const contentBrief = text(raw.contentBrief, 'contentBrief', L.brief);
  const caption = copy(raw.caption, 'caption', L.caption);
  const hashtags = tagList(raw.hashtags, 'hashtags');
  checkLength('caption', caption, hashtags, platforms);

  let seoKeywords = [];
  if (!Array.isArray(raw.seoKeywords)) fail('seoKeywords', 'must be a list');
  else {
    const seen = new Set();
    seoKeywords = raw.seoKeywords.map((k, j) => text(k, `seoKeywords[${j}]`, L.seoKeyword)).filter((k) => k && !seen.has(k.toLowerCase()) && seen.add(k.toLowerCase()));
    if (seoKeywords.length < L.seoKeywords) fail('seoKeywords', `needs ${L.seoKeywords} different keywords (got ${seoKeywords.length})`);
    seoKeywords = seoKeywords.slice(0, L.seoKeywords);
  }

  let engagement = { type: 'question', text: '' };
  if (!isObj(raw.engagement)) fail('engagement', 'must be an object { type, text }');
  else {
    if (!ENGAGEMENT_TYPES.includes(raw.engagement.type)) fail('engagement.type', `must be one of ${ENGAGEMENT_TYPES.join(', ')}`);
    engagement = { type: ENGAGEMENT_TYPES.includes(raw.engagement.type) ? raw.engagement.type : 'question', text: text(raw.engagement.text, 'engagement.text', L.engagement, { allowEmpty: false }) };
  }
  const facebookNotes = platforms.includes('facebook') ? text(raw.facebookNotes, 'facebookNotes', L.facebookNotes) : '';

  let scene = null;
  if (!isObj(raw.scene)) fail('scene', 'must be an object { object, action, setting }');
  else {
    scene = {
      object: text(raw.scene.object, 'scene.object', L.sceneObject),
      action: text(raw.scene.action, 'scene.action', L.sceneAction),
      setting: text(raw.scene.setting, 'scene.setting', L.sceneSetting),
    };
    // any weak or empty picture idea is written again once; on the rewrite it is accepted with a note, and a still-empty one becomes
    // a safe default scene (a picture idea never stops a calendar)
    const headlineNow = isObj(raw.cover) ? raw.cover.headline : raw.headline;
    scene = applySceneCheck(scene, 'scene', {
      lenient: ctx.lenientScenes === true, fail, adjusted,
      about: [row?.topic, headlineNow, ...(Array.isArray(raw.slides) ? raw.slides : []), raw.contentBrief, raw.caption].filter((x) => typeof x === 'string').join(' | '),
      fallback: { headline: typeof headlineNow === 'string' ? headlineNow : '', topic: row?.topic || '' },
    });
  }
  if (!PICTURE_STYLES.includes(raw.pictureStyle)) adjusted.push('pictureStyle: not a known style, set to photo'); // a style is never worth stopping a post
  const pictureStyle = PICTURE_STYLES.includes(raw.pictureStyle) ? raw.pictureStyle : 'photo';
  if (typeof raw.requiresReview !== 'boolean') fail('requiresReview', 'must be true or false');
  let approvalNotes = text(raw.approvalNotes, 'approvalNotes', L.approvalNotes);
  const footerDisclaimer = text(raw.footerDisclaimer, 'footerDisclaimer', L.disclaimer);
  let requiresReview = raw.requiresReview === true;

  let platformContent = [];
  if (platforms.length > 1) {
    if (!Array.isArray(raw.platformContent)) fail('platformContent', 'must be a list with one entry per platform');
    else {
      const seen = new Set();
      raw.platformContent.forEach((pc, j) => {
        const q = `platformContent[${j}]`;
        if (!isObj(pc)) { fail(q, 'must be an object'); return; }
        if (!platforms.includes(pc.platform) || seen.has(pc.platform)) { fail(`${q}.platform`, `must be one of ${platforms.join(', ')}, once each`); return; }
        seen.add(pc.platform);
        const pcCaption = copy(pc.caption, `${q}.caption`, L.caption);
        const pcCta = text(pc.primaryCta, `${q}.primaryCta`, L.cta, { allowEmpty: false });
        ctaCheck(pcCta, `${q}.primaryCta`);
        const pcTags = tagList(pc.hashtags, `${q}.hashtags`);
        checkLength(`${q}.caption`, pcCaption, pcTags, [pc.platform]);
        platformContent.push({ platform: pc.platform, caption: pcCaption, primaryCta: pcCta, hashtags: pcTags });
      });
      for (const p of platforms) if (!seen.has(p)) fail('platformContent', `needs an entry for ${p}`);
      platformContent = PLATFORMS.map((p) => platformContent.find((x) => x.platform === p)).filter(Boolean);
    }
  }

  // honesty, over everything that can be published (direction notes may NAME a banned phrase to forbid it)
  const published = [hook, angle, caption, engagement.text, facebookNotes, footerDisclaimer, ...Object.values(printed), ...platformContent.flatMap((x) => [x.caption, x.primaryCta]), ...seoKeywords].join(' \n ');
  // the approved row (the person's own words: topic, hook idea) and the row's own offer and key date are facts for this post
  const offerText = ctx.offer ? `${ctx.offer.name} ${ctx.offer.details || ''}` : '';
  const occasionText = row.occasion ? `${row.occasion.name} ${row.occasion.details || ''}` : '';
  const facts = [ctx.allowedFactsText || '', offerText, occasionText, row.topic || '', row.hookIdea || ''].join(' \n ');
  if (TREND_CLAIM_RE.test(published)) fail('caption', 'must not claim a topic is trending or viral (there is no live trend data)');
  const banned = (ctx.prohibitedPhrases || []).map((x) => String(x).trim().toLowerCase()).filter(Boolean);
  if (banned.length) {
    const internal = [contentBrief, approvalNotes, scene ? `${scene.object} ${scene.action} ${scene.setting}` : ''].join(' \n ');
    const hit = banned.find((b) => published.toLowerCase().includes(b)) || (PROHIBITION_RE.test(internal) ? null : banned.find((b) => internal.toLowerCase().includes(b)));
    if (hit) fail('post', `uses the prohibited phrase "${hit}"`);
  }
  const claims = unsupportedClaims(published, facts);
  if (claims.length) fail('post', `makes an unsupported claim (${claims.join(', ')}); say what the post shows instead`);
  const figures = [...new Set([...unsupportedFigures(published, facts), ...unsupportedNumbers(published, facts)])];
  if (figures.length) fail('post', `states figures or addresses that are not in the business facts: ${figures.slice(0, 3).join(', ')}`);
  if (OFFER_TALK_RE.test(published) && !OFFER_TALK_RE.test(facts)) fail('post', ctx.offer ? `mentions an offer other than "${ctx.offer.name}"` : 'mentions an offer or discount, but this post has no offer');

  // compliance limits are the business's own words: a person checks them, every time
  const compliance = (ctx.complianceLimits || []).filter(Boolean);
  if (compliance.length) {
    requiresReview = true;
    if (!/compliance/i.test(approvalNotes)) approvalNotes = fitText(`${approvalNotes ? `${approvalNotes} ` : ''}Check against your compliance limits.`, L.approvalNotes);
  }
  if (ctx.offer) requiresReview = true;

  if (errors.length) return { ok: false, post: null, errors, warnings, adjusted };
  return {
    ok: true,
    errors: [],
    warnings,
    adjusted,
    post: {
      format, headline, subline, kicker, slides, lastSlide, primaryCta,
      hook, angle, contentBrief, caption, hashtags, platformContent, seoKeywords, engagement, facebookNotes,
      scene, pictureStyle, requiresReview, approvalNotes, footerDisclaimer,
    },
  };
}

export default { unsupportedNumbers, POST_DETAIL_TOOL_NAME, POST_DETAIL_LIMITS, ENGAGEMENT_TYPES, PICTURE_STYLES, buildPostDetailToolSchema, validatePostDetail, sceneDirection };
