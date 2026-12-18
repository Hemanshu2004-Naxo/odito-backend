/**
 * POSTER LAYOUTS (social design "Phase 2", first version): graphic poster designs - templates A and B - in place of one flat picture
 * with a headline. Behind the env flag SOCIAL_AI_POSTER_LAYOUTS=true (read at call time, so a test or a restart switches it).
 *
 *   Template A  light poster: logo, big headline with the key words in a highlight box, the hero picture in a frame, up to 3 callout
 *               pills in fixed positions (no pointers), footer (website) and a CTA pill.
 *   Template B  brand-colour poster: logo on a plate, two-tone headline, the picture in a framed circle, CTA, an icon row, footer.
 *   Carousel    one family per carousel: a graphic cover, point slides with a number badge and accent words, and a CTA slide.
 *
 * Odito draws every word, shape, icon, badge and the logo. The image model makes ONLY the hero picture, with no text. Extra words
 * (callouts, CTA, icon labels) come only from the approved slide texts, the caption's own list or the CTA; the footer is the business's
 * real website. A slot with no words is hidden - nothing is invented, and an optional callout that does not fit is hidden, never cut.
 */
import { captionPoints } from './captionList.js';
import { withoutWebAddresses, bareDomain } from './webAddress.js';
import { withoutNegations } from './creativeBrief.js';

export const posterLayoutsEnabled = () => String(process.env.SOCIAL_AI_POSTER_LAYOUTS || '').trim().toLowerCase() === 'true';

export const POSTER_FAMILIES = Object.freeze(['A', 'B']);
export const POSTER_KINDS = Object.freeze(['cover', 'point', 'cta']);
/** Every poster layout id: poster_a_cover, poster_a_point, poster_a_cta, poster_b_cover, ... */
export const POSTER_LAYOUT_IDS = Object.freeze(POSTER_FAMILIES.flatMap((f) => POSTER_KINDS.map((k) => `poster_${f.toLowerCase()}_${k}`)));
export const isPosterLayout = (layout) => POSTER_LAYOUT_IDS.includes(layout);
export const posterLayoutFor = (family, kind) => `poster_${String(family || 'A').toLowerCase()}_${kind}`;
export const posterFamilyOf = (layout) => (isPosterLayout(layout) ? layout.split('_')[1].toUpperCase() : null);

/** The picture styles a poster uses: a polished 3D render or a realistic photo. Flat illustration is not the poster default. */
export const POSTER_STYLES = Object.freeze(['3d_render', 'photo']);

/** Words on one poster (headline, callouts, CTA, footer, icon labels): a poster carries more than a photo-with-headline. */
export const MAX_POSTER_WORDS = 45;
export const MAX_CALLOUTS = 3;
/** A callout longer than this is not used (it would be a paragraph in a pill). */
export const MAX_CALLOUT_WORDS = 10;

/**
 * THE LAYOUT RULES OF EVERY POSTER (2026-12-14, the user's rules R1-R12). Both families share one skeleton and differ only in colours:
 * A small top row (the brand left, the slide counter right), the headline straight under it, then the picture full-bleed to the bottom
 * edge. The website and the CTA sit on the picture over a measured gradient. Single-image covers also carry callout pills, placed only
 * where the picture has no face, hand or main subject. Fractions are of the canvas width (x, w) or height (y, h).
 * SOCIAL_AI_POSTER_SKELETON=v1 switches back to the previous templates (posterLayoutsV1.js), as a kill switch.
 */
export const posterSkeleton = () => (String(process.env.SOCIAL_AI_POSTER_SKELETON || '').trim().toLowerCase() === 'v1' ? 'v1' : 'v2');

/** R5: every text, pill and button keeps this share of the canvas WIDTH from each edge (54 px at 1080). The picture may bleed. */
export const SAFE_MARGIN = 0.05;

export const POSTER_ZONES = Object.freeze({
  /** brand mark (left) and counter (right): small UI elements, never the only content of a zone (R12) */
  topRow: Object.freeze({ y: 0.04, h: 0.06 }),
  /** R2 / R7: real content starts at 11% of the height; at most 3 balanced lines */
  headline: Object.freeze({ y: 0.11, maxH: 0.26, maxLines: 3 }),
  /** R3: the picture runs from under the headline to the bottom edge, full width; only its top 4% strip fades into the page */
  picture: Object.freeze({ gapBelowHeadline: 0.02, fadeTop: 0.04, minShare: 0.55 }),
  /** website (left) and CTA (right), on the picture, over a gradient strong enough for 4.5:1 */
  footer: Object.freeze({ y: 0.885, h: 0.075 }),
  /** R10 / R11: pills only on single-image covers, only where the picture has no face / hand / subject, 16 px apart from everything */
  callouts: Object.freeze({ gapPx: 16, maxWidth: 0.42, carouselCover: false }),
  /** R4: no decorative shapes */
  decor: false,
});

/** R6 / R8: three sizes per poster, px at a 1080 px wide canvas (scaled by W / 1080). */
export const TYPE_SCALE = Object.freeze({
  headline: Object.freeze({ min: 64, max: 101 }),
  /** callout pills, the CTA and the website line share ONE size per poster */
  body: Object.freeze({ min: 28, max: 34 }),
  /** the brand wordmark and the slide counter */
  small: Object.freeze({ min: 26, max: 26 }),
});

/** R9: contrast minimums. Headline-box text may use 3:1 (WCAG AA large text, >= 64 px bold); every other text 4.5:1. */
export const MIN_CONTRAST = Object.freeze({ text: 4.5, headlineBox: 3 });

/** One template family per carousel / post: stable for the same post (a regenerate keeps the look), A or B. */
export function posterFamilyFor(seed) {
  const forced = String(process.env.SOCIAL_AI_POSTER_FAMILY || '').trim().toUpperCase();
  if (POSTER_FAMILIES.includes(forced)) return forced;
  const s = String(seed || '');
  let h = 0;
  for (let i = 0; i < s.length; i += 1) h = (h * 31 + s.charCodeAt(i)) >>> 0;
  return POSTER_FAMILIES[h % POSTER_FAMILIES.length];
}

const STOP = new Set(('a an the and or but if of to in on at by for with from into onto over under about as is are was were be been being do does did done '
  + 'what why how when where who which that this these those your you yours our we us my me i it its their they them he she his her not no '
  + 'can could will would should may might must just so than then very more most less too also here there each every any all some one').split(' '));

/**
 * The words to highlight in a headline: the LAST run of 1-3 content words (no stop words), as they are written - never new words.
 * "What does a page title do?" -> "page title"; "Check your pages for missing descriptions" -> "missing descriptions".
 * Returns { before, accent, after } (accent '' when the headline has no content word).
 */
export function accentSplit(headline, preferred = []) {
  const text = String(headline || '');
  // planned accent words (the calendar's design plan): the first one found in the headline, as written there
  for (const w of preferred || []) {
    const word = String(w || '').trim();
    if (!word) continue;
    const at = text.toLowerCase().indexOf(word.toLowerCase());
    const edgeOk = at >= 0 && !/[\p{L}\p{N}]/u.test(text[at - 1] || '') && !/[\p{L}\p{N}]/u.test(text[at + word.length] || '');
    if (edgeOk && word.length < text.trim().length) return { before: text.slice(0, at), accent: text.slice(at, at + word.length), after: text.slice(at + word.length) };
  }
  const tokens = [...text.matchAll(/[\p{L}\p{N}'’-]+/gu)].map((m) => ({ word: m[0], start: m.index, end: m.index + m[0].length }));
  const content = (t) => !STOP.has(t.word.toLowerCase().replace(/[’']/g, "'")) && t.word.length > 1;
  let end = -1;
  for (let i = tokens.length - 1; i >= 0; i -= 1) if (content(tokens[i])) { end = i; break; }
  if (end < 0) return { before: text, accent: '', after: '' };
  let start = end;
  while (start - 1 >= 0 && content(tokens[start - 1]) && end - (start - 1) < 3 && /^\s+$/.test(text.slice(tokens[start - 1].end, tokens[start].start))) start -= 1;
  // the whole headline as one accent reads as no accent at all
  if (start === 0 && end === tokens.length - 1 && tokens.length > 1) start = end;
  const a = tokens[start].start; const b = tokens[end].end;
  return { before: text.slice(0, a), accent: text.slice(a, b), after: text.slice(b) };
}

/** A pictogram for an icon-row label, by its words (drawn by Odito; a generic check mark when nothing matches). */
export function iconFor(text) {
  const t = String(text || '').toLowerCase();
  if (/\b(search|google|find|look|check|spot|audit|scan|review)\b/.test(t)) return 'search';
  if (/\b(write|edit|rewrite|add|fix|update|sentence|describe)\b/.test(t)) return 'pen';
  if (/\b(page|title|description|content|post|article|blog|text)\b/.test(t)) return 'page';
  if (/\b(link|links|url)\b/.test(t)) return 'link';
  if (/\b(fast|speed|slow|load|time|minute|seconds?)\b/.test(t)) return 'clock';
  if (/\b(call|phone)\b/.test(t)) return 'phone';
  if (/\b(site|website|web|online)\b/.test(t)) return 'globe';
  return 'check';
}

const cleanWords = (s) => String(withoutWebAddresses(String(s || '').trim()).text || '').replace(/\s+/g, ' ').trim();
const nWords = (s) => cleanWords(s).split(/\s+/).filter(Boolean).length;

/**
 * The extra words a poster may print, all from what the business wrote or approved (never invented):
 *   callouts  the approved slide texts (an approved carousel), else the caption's own numbered/bulleted list - first 3 that are short
 *   cta       the approved CTA text, else the CTA the brief took from the caption
 *   footer    the business's real website as a bare domain
 * Any of them may be empty: the template hides that slot.
 */
export function posterWords({ approved = null, caption = '', cta = '', website = '' } = {}) {
  // callouts approved with the post's design plan win: they were chosen for this design and approved like every printed word
  const planned = (approved?.design?.callouts || []).map(cleanWords).filter(Boolean);
  if (planned.length) {
    return { callouts: planned.slice(0, MAX_CALLOUTS), cta: cleanWords(approved.ctaText || cta), footer: bareDomain(website) || '' };
  }
  const fromApproved = (approved?.slideTexts || []).map(cleanWords).filter(Boolean);
  const fromCaption = captionPoints(caption).map((p) => cleanWords(p.text)).filter(Boolean);
  const short = (list) => list.filter((t) => nWords(t) <= MAX_CALLOUT_WORDS);
  const pool = short(fromApproved).length ? short(fromApproved) : short(fromCaption);
  const seen = new Set();
  const callouts = pool.filter((t) => { const k = t.toLowerCase(); if (seen.has(k)) return false; seen.add(k); return true; }).slice(0, MAX_CALLOUTS);
  return {
    callouts,
    cta: cleanWords(approved ? approved.ctaText : cta),
    footer: bareDomain(website) || '',
  };
}

/** The poster part of a concept for one slide kind: which words go in which slot. */
export function posterSlot({ family, kind, words = {}, headline = '', cta = '', accentWords = [], carousel = false, hideCallouts = false }) {
  const ctaText = cleanWords(words.cta || cta);
  // a carousel cover shows no callouts: they are the next slides' own words, repeated (user decision 2026-12-14); a person's note may
  // also hide them (designRequest layout.callouts = 'hide')
  const calloutsOn = kind === 'cover' && !hideCallouts && !(carousel && !POSTER_ZONES.callouts.carouselCover && posterSkeleton() === 'v2');
  return {
    family, kind,
    accent: accentSplit(headline, accentWords).accent,
    // the cover carries the callouts / icon row and the CTA pill; a point slide only its own words; the CTA slide its CTA (as the headline
    // when approved, so the button is not a repeat) and the website
    callouts: calloutsOn ? [...(words.callouts || [])] : [],
    cta: kind === 'point' ? '' : (ctaText && ctaText.toLowerCase() !== String(headline).trim().toLowerCase() ? ctaText : ''),
    footer: kind === 'point' ? '' : (words.footer || ''),
  };
}

/** The rules the brief / carousel planner get for a poster picture (only when SOCIAL_AI_POSTER_LAYOUTS is on). */
export const POSTER_PICTURE_RULES = `
POSTER DESIGNS (these override any rule above about flat styles, empty text areas or screens)
Odito draws every word, the logo, highlight boxes, callout pills, number badges, icons and the CTA around ONE hero picture, which fills the lower part of the poster edge to edge. The image model makes ONLY that hero picture, with no text.
- visual_style: "3d_render" (preferred) or "photo" - never "editorial_illustration" or "bold_typographic". A polished, glossy 3D render (an object, or a small isometric 3D scene such as a city map with a glowing route) or a bright, realistic photo (e.g. hands on a laptop seen from above), with real depth and lighting.
- COLOURFUL: vivid, saturated, high-key colour with the brand colours as bold accents (a glowing bar, a coloured route, coloured objects) - never pale, grey, washed-out or monochrome.
- Each picture is a CONCRETE scene that EXPLAINS its own slide's words: a specific object plus its visible state or action. Never a generic notebook, open book, blank page, pen on paper, empty desk or abstract shapes.
  Good: "What does a page title do?" -> a large glossy 3D search-result card floating at a slight angle, its top title bar glowing in the brand colour, a 3D mouse cursor about to click it.
  Good: "Slow pages lose visitors" -> a 3D phone showing a spinning loading ring, a stopwatch beside it.
  Good: "Fix broken links" -> a 3D chain with one link snapped open, the two ends apart.
  Bad: "a clean notebook on a desk", "an abstract representation of SEO", "a calm modern workspace", "an open book with a bookmark".
- Simple screens, browser windows, phones and cards ARE allowed as objects, but with NO readable text: where text would be, show plain bars or blocks only. No dashboards with numbers or charts.
- Do not say where text goes and never ask for an empty or plain part: the picture is a full, detailed scene edge to edge.
- A PLANNED PICTURE ("Scene: ... Style: ...") in the art direction is the picture to make: keep its object, action and setting.
- Any other creative direction ("clean", "plain background", "typographic", "minimal", "no stock imagery") is a hint for colours and layout only: it never turns the picture into a flat illustration, a blank page or an empty scene.`;

/**
 * The composition and quality lines of the final image prompt for a poster picture. A: the subject on a seamless pure white background
 * (the poster is white and the picture blends into it with no frame). B: a full, colourful scene (shown in a large arc).
 */
export function posterImageRules(family = 'A', palette = '', { background = null } = {}) {
  const colours = palette ? ` Use the brand colours ${palette} as bold accents.` : '';
  // the person asked for a page colour (designRequest.js): the picture sits on that same colour, so it blends into the poster
  const bgRule = background ? `Composition rule: ONE hero subject (or a small group of objects that tell one story), large and centred, isolated on a seamless, flat, solid ${background} background that fills the frame edge to edge - no vignette, no frame, no border, no horizon, no wall or table.` : null;
  // v2 skeleton: both families show the picture full-bleed under the headline, detailed edge to edge (the user's rule, 2026-12-14);
  // the square picture is cropped to a wide band, so nothing important may sit at its very top or bottom
  const fullScene = 'Composition rule: a full, detailed scene that fills the whole frame edge to edge - every part of the frame shows the scene (no empty, plain or blank areas, no seamless studio backdrop). The hero subject is large and in the middle of the frame; keep heads, faces and key objects out of the top and bottom tenth (the frame is cropped there). All text and graphics are added later.';
  return [
    bgRule || (posterSkeleton() === 'v2' ? fullScene : family === 'B'
      ? 'Composition rule: a full, colourful scene that fills the whole frame, the hero subject large and slightly left of centre (the right edge may be cropped by the poster). All text and graphics are added later, outside the picture.'
      : 'Composition rule: ONE hero subject (or a small group of objects that tell one story), large and centred, isolated on a seamless PURE WHITE background that fades out softly at every edge - no horizon, no wall, no table edge, no frame, no vignette. All text and graphics are added later, around it.'),
    `Colour and quality: vivid, saturated, high-key and colourful - glossy premium 3D (or a bright, crisp photograph) with real depth, soft studio light, reflections and a soft contact shadow.${colours} Never pale, grey, washed-out, flat illustration, line art, clip art or an empty page.`,
    'Absolutely no text, letters, numbers, signs, labels, logos or watermarks anywhere in the image. Screens, cards, phones, browser windows or search-result cards may appear as objects, but every place where text would be is shown as plain coloured bars or blocks - nothing readable.',
  ];
}

/** Generic props that mean the poster picture explains nothing (the "notebook and pen" covers the user rejected). */
const GENERIC_PROPS = /\b(notebook|notepad|open book|blank (page|sheet|paper|card)|empty (page|sheet|desk)|journal)\b/i;

/** Problems of a poster picture idea (only when poster layouts are on). */
export function posterPictureProblems({ text, p }) {
  const clean = withoutNegations(text);
  const m = clean.match(GENERIC_PROPS);
  return m ? [`${p}: "${m[0]}" is a generic prop that explains nothing - show a concrete object whose state or action explains this slide's words`] : [];
}

export const posterStyleProblem = (style, p) => (POSTER_STYLES.includes(style) ? [] : [`${p}: poster designs use visual_style "3d_render" or "photo" (a polished 3D render or a realistic photo), not "${style}"`]);

export default { posterLayoutsEnabled, posterFamilyFor, posterLayoutFor, posterWords, posterSlot, accentSplit, iconFor, POSTER_LAYOUT_IDS, POSTER_PICTURE_RULES, posterImageRules };
