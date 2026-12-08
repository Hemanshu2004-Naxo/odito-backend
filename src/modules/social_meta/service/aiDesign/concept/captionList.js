import { MAX_POINT_SLIDE_WORDS, MIN_CAROUSEL_POINTS, MAX_LISTED_POINTS } from './conceptConfig.js';

/** The list inside a caption (one carousel slide per item). Kept apart from carousel.js so the calendar planner can use it without loading the design pipeline. */

// ── list detection ───────────────────────────────────────────────────────────
// A caption's list, in order - the carousel gets one slide per item. Each style below is tried in turn; the first that yields
// 3-10 items wins (9-10 items are merged into at most MAX_CAROUSEL_POINTS by Claude, see carouselEligibility).
//   numbered        "1. ...", "2) ..."                         emoji numbers   "1️⃣ ...", "🔟 ..."
//   steps           "Step 1: ...", "Step 2 - ..."               bullets         "• ...", "- ...", "* ...", "✅ ...", "→ ..."
//   bold headings   "**Slow pages**", "𝗦𝗹𝗼𝘄 𝗽𝗮𝗴𝗲𝘀" (a line that is all bold)
//   label lines     "Speed: visitors leave..." / "Slow pages:" (3+ short labels ending in a colon)
//   plain list      3+ short lines in a row with no marker and no sentence punctuation, between blank lines

const BULLET_RE = /^(?:(?:[•●▪◦‣∙·*✓✔✅☑➤►→▶➡◆◇■□-]|[–—])️?\s+|(?:👉|🔹|🔸)️?\s*)(.+)$/u;
const KEYCAP_RE = /^(?:(10|[0-9])️?⃣|(🔟))\s*[.):\-–—]?\s*(.+)$/u;
const STEP_RE = /^(?:step|tip|sign|reason|mistake|rule|way|lesson|day)\s+(\d{1,2})\s*[:.)\-–—]\s*(.+)$/iu;
const NUMBERED_RE = /^(\d{1,2})[.)]\s+(.+)$/;
const MD_BOLD_RE = /^(?:\*\*|__)(.+?)(?:\*\*|__)\s*[:.\-–—]?\s*(.*)$/u;
// Mathematical bold / sans-bold letters and digits (what "bold" fonts in captions are made of)
const MATH_BOLD_RE = /[\u{1D400}-\u{1D433}\u{1D5D4}-\u{1D607}\u{1D63C}-\u{1D66F}\u{1D7CE}-\u{1D7FF}]/gu;
const LABEL_RE = /^([A-Z0-9][^:.!?#]{1,48}):\s*(.*)$/u;
const HASHTAG_LINE_RE = /^(?:#\S+\s*)+$/u;
const MAX_LIST_LINE_WORDS = 10;

const plain = (s) => String(s || '').normalize('NFKC').replace(/\s+/g, ' ').trim();
const countWords = (s) => plain(s).split(' ').filter(Boolean).length;
const numbered = (texts) => texts.map((text, i) => ({ number: i + 1, text: plain(text) })).filter((p) => p.text);
const inRange = (n) => n >= MIN_CAROUSEL_POINTS && n <= MAX_LISTED_POINTS;

/** "Label: rest" or a bold heading -> the slide text (the heading alone; with its line's text when that is short). */
const headingText = (head, rest) => {
  const h = plain(head).replace(/[:\s]+$/, '');
  const r = plain(rest);
  return r && countWords(`${h} ${r}`) <= MAX_POINT_SLIDE_WORDS ? `${h}: ${r}` : h;
};

function detectNumbered(lines) {
  const found = lines.map((l) => l.match(NUMBERED_RE)).filter(Boolean).map((m) => ({ n: Number(m[1]), text: m[2] }));
  const inOrder = found.filter((p, i) => p.n === i + 1);
  return inOrder.map((p) => p.text);
}
function detectKeycaps(lines) {
  const found = lines.map((l) => l.match(KEYCAP_RE)).filter(Boolean).map((m) => ({ n: m[2] ? 10 : Number(m[1]), text: m[3] }));
  const start = found.length && found[0].n === 0 ? 0 : 1; // some captions start at 0️⃣
  return found.filter((p, i) => p.n === i + start).map((p) => p.text);
}
function detectSteps(lines) {
  const found = lines.map((l) => l.match(STEP_RE)).filter(Boolean).map((m) => ({ n: Number(m[1]), text: m[2] }));
  return found.filter((p, i) => p.n === i + 1).map((p) => p.text);
}
const detectBullets = (lines) => lines.map((l) => l.match(BULLET_RE)?.[1]).filter((t) => t && t.trim());
function detectBoldHeadings(lines) {
  const out = [];
  for (const line of lines) {
    const md = line.match(MD_BOLD_RE);
    if (md && countWords(md[1]) <= MAX_LIST_LINE_WORDS) { out.push(headingText(md[1], md[2])); continue; }
    // a unicode-bold heading: most of the line's letters are mathematical-bold characters
    const letters = line.replace(/[\s\p{P}\p{S}]/gu, '');
    const bold = (line.match(MATH_BOLD_RE) || []).length;
    if (letters.length >= 3 && bold / [...letters].length >= 0.6 && countWords(line) <= MAX_LIST_LINE_WORDS) out.push(headingText(line, ''));
  }
  return out;
}
function detectLabels(lines) {
  const found = [];
  for (const line of lines) {
    const m = line.match(LABEL_RE);
    if (m && countWords(m[1]) <= 6 && !/https?$/i.test(m[1])) found.push(headingText(m[1], m[2]));
  }
  return found;
}
function detectPlainList(lines) {
  // blocks of consecutive non-empty lines; a block (not the opening one) of 3+ short marker-free lines without sentence punctuation
  const blocks = [];
  let cur = [];
  for (const line of [...lines, '']) {
    if (line) cur.push(line); else if (cur.length) { blocks.push(cur); cur = []; }
  }
  for (const block of blocks.slice(1)) {
    if (block.length < MIN_CAROUSEL_POINTS || block.length > MAX_LISTED_POINTS) continue;
    const ok = block.every((l) => countWords(l) <= MAX_LIST_LINE_WORDS && !/[.!?…]$/.test(l) && !HASHTAG_LINE_RE.test(l) && !/:$/.test(l));
    if (ok) return block;
  }
  return [];
}

const DETECTORS = [
  ['numbered', detectNumbered], ['emoji_numbers', detectKeycaps], ['steps', detectSteps], ['bullets', detectBullets],
  ['bold_headings', detectBoldHeadings], ['labels', detectLabels], ['plain_list', detectPlainList],
];

/** The caption's list as { style, points: [{ number, text }] } - the first list style with 3-10 items; points [] when none. */
export function detectCaptionList(caption) {
  const lines = String(caption || '').split(/\r?\n/).map((l) => l.trim());
  for (const [style, detect] of DETECTORS) {
    const pts = numbered(detect(lines));
    if (inRange(pts.length)) return { style, points: pts };
  }
  return { style: null, points: [] };
}

/** The caption's own 3-10 item list (numbered, emoji numbers, steps, bullets, bold headings, label lines, a plain list), in order. */
export const captionPoints = (caption) => detectCaptionList(caption).points;
