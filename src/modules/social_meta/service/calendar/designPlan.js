import { unsupportedFigures } from '../aiContent/contentOutputSchema.js';
import { WEB_ADDRESS_RE } from './calendarItemRules.js';
import { sceneSchema, applySceneCheck, defaultScene, stems, SCENE_LIMITS } from './creativeDirection.js';

/**
 * THE DESIGN PLAN of a calendar post (2026-12-09): the structured design idea next to the short `creativeDirection` summary that older
 * code reads.
 *
 *   template      A | B | C - A: white poster, big headline with highlighted words, hero picture, up to 3 callouts; B: brand-colour
 *                 background, two-tone headline, framed picture, icon row; C: the classic picture + headline
 *   scene         the cover / single image picture { object, action, setting }
 *   pictureStyle  3d_render | photo | photo_object | flat_illustration (flat only for an illustrated brand)
 *   accentWords   1-3 words OF THE HEADLINE that are highlighted (never new words)
 *   callouts, badge, subline   extra printed words - only from the caption, brief or business facts, never invented figures or offers
 *   slideScenes   carousel: one scene per slide - the cover, each point slide, the last slide - one shared style, no repeats
 *
 * Extra printed words print only once they are part of an approved post (postApproval includes them in the approved snapshot), like
 * every other word on the picture. A post planned before this has no design plan; the design step then works as before.
 *
 * Pure: no AI, no database.
 */

export const DESIGN_TEMPLATES = Object.freeze(['A', 'B', 'C']);
export const DESIGN_LIMITS = Object.freeze({ accentWords: 3, accentWord: 30, callouts: 3, callout: 40, calloutWords: 6, badge: 24, badgeWords: 3, subline: 100 });
export const DESIGN_PLAN_VERSION = 1;

const str = (maxLength, description) => ({ type: 'string', maxLength, ...(description ? { description } : {}) });

/** The extra tool properties every calendar post carries (v4 batch, v4 regenerate, "Upgrade creative direction"). */
export function designPlanProperties() {
  const L = DESIGN_LIMITS;
  return {
    template: { type: 'string', enum: [...DESIGN_TEMPLATES], description: 'A = a white poster with the big headline, the picture and up to 3 short callouts (best for tips, how-tos, lists). B = a brand-colour poster with a two-tone headline, a framed picture and an icon row (best for one strong message or an announcement). C = the classic full picture with the headline (best for real photos of places, people or products).' },
    accentWords: { type: 'array', maxItems: L.accentWords, items: str(L.accentWord), description: '1 to 3 words copied EXACTLY from the image headline (onCreativeText) that are highlighted in the brand colour. Never a word that is not in the headline.' },
    callouts: { type: 'array', maxItems: L.callouts, items: str(L.callout), description: `0 to ${L.callouts} very short points (at most ${L.calloutWords} words each) printed around the picture, taken from the caption, the brief or the business facts. Empty when there is nothing short and true to say. No figures or offers that are not in the business information.` },
    badge: str(L.badge, `A 1-${L.badgeWords} word label (e.g. "Quick tip", "Myth vs fact") from the post's own content type or words, or an empty string.`),
    subline: str(L.subline, 'One supporting line under the headline, from the caption or the brief, or an empty string.'),
    slideScenes: {
      type: 'array', maxItems: 12, items: sceneSchema(),
      description: 'Carousel only (otherwise an empty list): one scene for EACH point slide, in order, then one for the last (call-to-action) slide. Each explains its own slide\'s words; every scene is different; the cover scene is "scene".',
    },
  };
}

/** The prompt text that goes with the design plan fields. */
export const DESIGN_PLAN_RULE = `THE DESIGN PLAN (template, accentWords, callouts, badge, subline, slideScenes): choose the template that suits the post; accentWords are 1-3 words copied exactly from onCreativeText; callouts, badge and subline are optional extra words printed on the design, so they may ONLY restate what the caption, the brief or the business facts already say - never a new figure, price, offer, result or claim (leave them empty when unsure). A carousel gets one scene per point slide plus one for the last slide in slideScenes, all in the post's one pictureStyle, each showing its own slide's point, no two alike.`;

const normalize = (s) => String(s || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const nWords = (s) => normalize(s).split(' ').filter(Boolean).length;

/** Whether `word` (one word or a short phrase) appears in `headline` as whole word(s). */
export function inHeadline(word, headline) {
  const w = normalize(word);
  if (!w) return false;
  return ` ${normalize(headline)} `.includes(` ${w} `);
}

/**
 * Whether extra printed words come from the post's own text: at least 60% of their content words also appear in the caption, brief,
 * slides or business facts (and a phrase of one or two words must have all of them).
 */
export function fromSources(words, sourcesText) {
  // an offer word ("win", "prize", "discount" ...) is an offer: it must be in the post's own text
  const offers = String(words || '').toLowerCase().match(OFFER_WORDS_RE) || [];
  const srcLower = String(sourcesText || '').toLowerCase();
  if (offers.some((o) => !new RegExp(`\\b${o}`, 'i').test(srcLower))) return false;
  const own = [...stems(words)];
  if (!own.length) return true; // "Quick tip" style labels made of short words
  const src = stems(sourcesText);
  const hit = own.filter((s) => src.has(s)).length;
  return own.length <= 2 ? hit === own.length : hit / own.length >= 0.75;
}
const OFFER_WORDS_RE = /\b(win|wins|winner|prize|giveaway|discount|sale|deal|bonus|gift|guarantee\w*|cashback|coupon|voucher|off)\b/gi;

/** The problem with one extra printed text, or null. */
function printedProblem(value, { sources, facts, prohibited }) {
  if (WEB_ADDRESS_RE.test(value)) return 'must not contain a web address (it goes in the caption)';
  const banned = prohibited.find((b) => value.toLowerCase().includes(b));
  if (banned) return `uses the prohibited phrase "${banned}"`;
  if (facts !== undefined) {
    const extra = unsupportedFigures(value, facts);
    if (extra.length) return `states figures or offers that are not in the business information: ${extra.slice(0, 2).join(', ')}`;
  }
  if (!fromSources(value, sources)) return 'says something the caption, brief and business facts do not say - extra words may only restate them';
  return null;
}

const sceneKey = (s) => [...stems(`${s.object} ${s.action}`)].sort().join(' ');

/**
 * Validates the design-plan part of one post. `entry` is the AI's item; `post` = { format, headline, slideTexts, topic, caption, brief,
 * scene, pictureStyle }. On a first answer every problem fails (`fail(path, message)`), so the post is asked again with the reasons; on
 * the rewrite (`lenient`) nothing fails: a bad word is dropped, a missing or unusable slide scene becomes a safe default, and each fix
 * is noted in `adjusted`. Fields the answer does not carry at all (an older answer shape) get quiet defaults.
 * Returns the design plan to store.
 */
export function validateDesignPlan(entry, post, { path, lenient = false, fail, adjusted, allowedFactsText, prohibitedPhrases = [] }) {
  const L = DESIGN_LIMITS;
  const problem = (field, message, drop) => {
    if (lenient) { adjusted.push(`${path}.${field}: ${message} (removed)`); drop(); } else fail(`${path}.${field}`, message);
  };
  const carousel = post.format === 'carousel';
  const sources = [post.caption, post.brief, post.topic, post.headline, ...(post.slideTexts || []), allowedFactsText || ''].join(' \n ');
  const prohibited = prohibitedPhrases.map((x) => String(x).trim().toLowerCase()).filter(Boolean);
  const clip = (v, max) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max);

  // template: an unknown or missing one is chosen by code (a carousel or a post with callouts suits A)
  let template = entry.template;
  if (!DESIGN_TEMPLATES.includes(template)) {
    if (template !== undefined) adjusted.push(`${path}.template: not A, B or C, chosen by Odito`);
    template = null;
  }

  // accent words: only words of the headline
  let accentWords = Array.isArray(entry.accentWords) ? entry.accentWords.map((w) => clip(w, L.accentWord)).filter(Boolean) : [];
  if (accentWords.length > L.accentWords) { accentWords = accentWords.slice(0, L.accentWords); adjusted.push(`${path}.accentWords: trimmed to ${L.accentWords}`); }
  for (const w of [...accentWords]) {
    if (!inHeadline(w, post.headline)) problem('accentWords', `"${w}" is not in the image headline - accent words are copied from it`, () => { accentWords = accentWords.filter((x) => x !== w); });
  }

  // extra printed words
  let callouts = Array.isArray(entry.callouts) ? entry.callouts.map((c) => clip(c, L.callout)).filter(Boolean) : [];
  if (callouts.length > L.callouts) { callouts = callouts.slice(0, L.callouts); adjusted.push(`${path}.callouts: trimmed to ${L.callouts}`); }
  callouts.forEach((c, j) => {
    const why = nWords(c) > L.calloutWords ? `must be at most ${L.calloutWords} words` : printedProblem(c, { sources, facts: allowedFactsText, prohibited });
    if (why) problem(`callouts[${j}]`, why, () => { callouts = callouts.filter((x) => x !== c); });
  });
  callouts = [...new Map(callouts.map((c) => [normalize(c), c])).values()];
  let badge = clip(entry.badge, L.badge);
  if (badge) {
    const why = nWords(badge) > L.badgeWords ? `must be at most ${L.badgeWords} words` : printedProblem(badge, { sources: `${sources} quick tip myth fact checklist guide tip`, facts: allowedFactsText, prohibited });
    if (why) problem('badge', why, () => { badge = ''; });
  }
  let subline = clip(entry.subline, L.subline);
  if (subline) {
    const why = printedProblem(subline, { sources, facts: allowedFactsText, prohibited });
    if (why) problem('subline', why, () => { subline = ''; });
  }

  // carousel slide scenes: cover (the post's scene) + one per point slide + the last slide
  let slideScenes = [];
  if (carousel) {
    const want = (post.slideTexts || []).length + 1; // point slides + the last slide
    const given = Array.isArray(entry.slideScenes) ? entry.slideScenes.filter((s) => s && typeof s === 'object') : null;
    if (given === null) {
      // an older answer shape: each slide gets its picture from the cover later, as before
      slideScenes = [];
    } else {
      if (given.length < want && !lenient) fail(`${path}.slideScenes`, `needs exactly ${want} scenes: one per point slide (${want - 1}) and one for the last slide (got ${given.length})`);
      const texts = [...(post.slideTexts || []), post.cta || 'the call to action'];
      const seen = new Set([post.scene ? sceneKey(post.scene) : '']);
      for (let j = 0; j < want; j += 1) {
        const raw = given[j];
        const slideHeadline = texts[j] || post.headline;
        let scene = raw
          ? { object: clip(raw.object, SCENE_LIMITS.object), action: clip(raw.action, SCENE_LIMITS.action), setting: clip(raw.setting, SCENE_LIMITS.setting) }
          : null;
        if (!scene) {
          if (lenient) adjusted.push(`${path}.slideScenes[${j}]: missing, so a safe default scene was used`);
          scene = defaultScene({ headline: slideHeadline });
        } else {
          scene = applySceneCheck(scene, `${path}.slideScenes[${j}]`, { lenient, fail, adjusted, about: [slideHeadline, post.topic, post.headline, post.brief, post.caption].filter(Boolean).join(' | '), fallback: { headline: slideHeadline } });
        }
        const key = sceneKey(scene);
        if (key && seen.has(key)) {
          if (lenient) adjusted.push(`${path}.slideScenes[${j}]: repeats another slide's scene (accepted after a rewrite)`);
          else fail(`${path}.slideScenes[${j}]`, 'repeats another slide\'s scene - every slide needs its own picture');
        }
        seen.add(key);
        slideScenes.push(scene);
      }
      if (given.length > want) adjusted.push(`${path}.slideScenes: trimmed to ${want}`);
    }
  }

  if (!template) template = carousel || callouts.length ? 'A' : 'B';
  return {
    version: DESIGN_PLAN_VERSION,
    template,
    scene: post.scene || null,
    pictureStyle: post.pictureStyle || '3d_render',
    accentWords,
    callouts,
    badge,
    subline,
    slideScenes: carousel && slideScenes.length ? [post.scene || defaultScene({ headline: post.headline }), ...slideScenes] : [],
  };
}

/** The printed extras of a design plan, or null when it has none (an old post: its approval key is unchanged). */
export function printedExtrasOf(plan) {
  if (!plan) return null;
  const callouts = [...(plan.callouts || [])];
  const badge = plan.badge || '';
  const subline = plan.subline || '';
  const accentWords = [...(plan.accentWords || [])];
  if (!callouts.length && !badge && !subline && !accentWords.length && !plan.template) return null;
  return { template: plan.template || null, accentWords, callouts, badge, subline };
}

export default { DESIGN_TEMPLATES, DESIGN_LIMITS, DESIGN_PLAN_RULE, designPlanProperties, validateDesignPlan, printedExtrasOf, inHeadline, fromSources };
