/**
 * ONE owner for the text zone: the LAYOUT decides where Odito's text goes and which part of the picture stays empty. Briefs, the
 * carousel series world and slide prompts must not say it themselves - when they did, the image model got two opposite instructions
 * ("the top is reserved for text" from the brief, "the bottom 45% must be empty" from the layout) and followed the brief, so the text
 * landed on the subject (carousel diagnosis 2026-12-08, T0 vs T2: 8/8 pictures right once the brief's line was gone).
 *
 *   stripZoneLanguage(text, layout)    removes zone declarations ("top 40% kept plain for text", "room for the headline") and subject
 *                                      placements that put the subject INTO the layout's text zone ("sit in the lower two-thirds" for a
 *                                      bottom-text layout). layout = null (the series world, shared by every layout): every placement goes.
 *   promptZoneConflicts(prompt, layout) the final prompt check: every declared empty / text zone must be the layout's own side, and no
 *                                      subject may be placed in it. [] = consistent.
 */

/** Which side of the frame each layout prints its text on ('none' = the text is not on the picture). */
const LAYOUT_SIDE = Object.freeze({
  full_bleed_bottom: 'bottom', carousel_point: 'bottom', carousel_cta: 'bottom',
  editorial_cover: 'top',
  proof_stat: 'left', infographic_image: 'left',
  split_image_text: 'none', big_type_statement: 'none',
});
export const layoutSide = (layout) => LAYOUT_SIDE[layout] || null;

const SIDE_WORDS = { top: ['top', 'upper'], bottom: ['bottom', 'lower'], left: ['left'], right: ['right'] };
const sideOf = (word) => Object.keys(SIDE_WORDS).find((s) => SIDE_WORDS[s].includes(word.toLowerCase())) || null;
const POSITION = /\b(top|upper|bottom|lower|left|right)\b[^.;:]{0,30}?(\d+\s*(?:-|–|to)?\s*\d*\s*%|\bhalf\b|\bthirds?\b|\bquarter\b|\bportion\b|\bpart\b|\bsection\b|\barea\b|\bband\b|\bstrip\b)/i;
const EMPTY_WORDS = /\b(plain|empty|clear|calm|blank|free|reserved|kept|left open|uncluttered|negative space|copy space)\b/i;
const FOR_TEXT = /\b(for|reserved for|room for|space for|kept for|left for|placed there later)\b[^.;]{0,20}\b(the\s+)?(text|headline|headlines|copy|title|titles|words|type|typography|caption|overlay)\b|\b(text|headline|copy)\s+(zone|area|space|band|panel)\b|\bcopy[- ]space\b|\bnegative space for\b/i;
const NO_TEXT_RULE = /^\s*(the image contains|absolutely)?\s*no text\b|\bno (text|letters|words)\b[^.;]*\b(anywhere|in the (image|picture))\b/i;
const PLACEMENT_VERB = /\b(sits?|sitting|placed|place|positioned|position|set|fills?|filling|occupies|occupy|kept|keep|stands?|in)\b/i;

/** The side a fragment declares as a text / empty zone, or null. */
function zoneSide(fragment) {
  if (NO_TEXT_RULE.test(fragment)) return null;
  const pos = fragment.match(POSITION);
  if (FOR_TEXT.test(fragment)) return pos ? sideOf(pos[1]) : 'unspecified';
  if (pos && EMPTY_WORDS.test(fragment)) return sideOf(pos[1]);
  return null;
}

/** The side a fragment places the SUBJECT on (not an empty zone), or null. */
function placementSide(fragment) {
  if (NO_TEXT_RULE.test(fragment) || zoneSide(fragment)) return null;
  const pos = fragment.match(POSITION);
  return pos && PLACEMENT_VERB.test(fragment) ? sideOf(pos[1]) : null;
}

const segmentsOf = (text) => String(text || '').split(/(?<=[.;!?])\s+|\n+/).map((s) => s.trim()).filter(Boolean);

/** Removes zone language (and, for a layout, subject placements inside its text zone). Returns { text, removed[] }. */
export function stripZoneLanguage(text, layout = null) {
  const side = layout ? layoutSide(layout) : null;
  const conflicts = (frag) => {
    if (zoneSide(frag)) return true;
    const placed = placementSide(frag);
    return !!placed && (layout === null || placed === side);
  };
  const kept = []; const removed = [];
  for (const seg of segmentsOf(text)) {
    if (!conflicts(seg)) { kept.push(seg); continue; }
    // rescue the sentence's main clause when only a trailing clause carries the zone ("Every scene is one object, placed in ..., with the top kept for text.")
    const first = seg.split(/,\s+|\s+-\s+/)[0].trim();
    if (first !== seg && first.split(/\s+/).length >= 5 && !conflicts(first)) {
      kept.push(/[.!?]$/.test(first) ? first : `${first}.`);
      removed.push(seg.slice(first.length).replace(/^[,\s-]+/, ''));
    } else removed.push(seg);
  }
  return { text: kept.join(' ').replace(/;\s*$/, '.').trim(), removed };
}

/** Problems of a FINAL image prompt for this layout ([] = one consistent text zone). */
export function promptZoneConflicts(prompt, layout) {
  const side = layoutSide(layout);
  const problems = [];
  for (const seg of segmentsOf(prompt)) {
    const z = zoneSide(seg);
    if (z && side && z !== 'unspecified' && side !== 'none' && z !== side) problems.push(`declares the ${z} as the text zone, but the ${layout} layout prints on the ${side}: "${seg.slice(0, 120)}"`);
    if (z && side === 'none') problems.push(`reserves space for text, but the ${layout} layout never prints on the picture: "${seg.slice(0, 120)}"`);
    const p = placementSide(seg);
    if (p && p === side) problems.push(`places the subject in the ${side} text zone: "${seg.slice(0, 120)}"`);
  }
  return problems;
}
