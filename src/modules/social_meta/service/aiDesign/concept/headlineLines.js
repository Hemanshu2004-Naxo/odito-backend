import { renderText } from '../compose/designPrimitives.js';

/**
 * HEADLINE LINES (rule R7, 2026-12-14): the renderer (pango) wraps text itself and says nothing about where the lines broke, so a
 * poster headline could end with one orphan word ("vision may need / checking") or run to any number of lines. Here Odito breaks the
 * lines itself: every word is measured once, the most BALANCED break into at most `maxLines` lines is chosen (no line with a single word
 * when the headline has 4 or more words, whenever another break exists), and each line is drawn as it was chosen.
 *
 * Widths are measured at a reference size and scaled (text width is linear in the font size); the caller re-measures the final lines.
 */

const REF = 100;
const cache = new Map();

async function refWidth(text, family, weight) {
  const key = `${family}|${weight}|${text}`;
  if (cache.has(key)) return cache.get(key);
  const r = await renderText({ runs: [{ text, color: '#000000' }], family, weight, size: REF, width: null });
  if (cache.size > 4000) cache.clear();
  const out = { width: r.width, height: r.height };
  cache.set(key, out);
  return out;
}

/** Measures words at the reference size: { widths: number[] (px per 1 px of font size), space, lineHeight } (all per 1 px of size). */
export async function measureWords(words, { family, weight }) {
  const widths = [];
  for (const w of words) widths.push((await refWidth(w, family, weight)).width / REF); // eslint-disable-line no-await-in-loop
  const a = await refWidth('a', family, weight);
  const aa = await refWidth('a a', family, weight);
  const line = await refWidth('Hg', family, weight);
  return { widths, space: Math.max(0, aa.width - 2 * a.width) / REF, lineHeight: line.height / REF };
}

/** Width (px) of words[i..j) at `size`, plus `extra(i, j)` (e.g. the highlight box's padding). */
const lineWidth = (m, i, j, size, extra) => m.widths.slice(i, j).reduce((s, w) => s + w * size, 0) + (j - i - 1) * m.space * size + (extra ? extra(i, j) : 0);

/**
 * The most balanced break of the words into 1..maxLines lines that fit `maxWidth` at `size`. Fewer lines win; among breaks with the
 * same number of lines, the one whose widest line is narrowest (then the least ragged). A one-word line is refused when the headline
 * has 4+ words (strict for the LAST line; other lines only when a break without one exists). Returns [[i, j], ...] or null.
 */
export function balancedBreak(m, { size, maxWidth, maxLines = 3, extra = null, heightOk = null }) {
  const n = m.widths.length;
  if (!n) return null;
  const fits = (i, j) => lineWidth(m, i, j, size, extra) <= maxWidth + 0.5;
  const compare = (a, b) => { for (let k = 0; k < a.length; k += 1) if (a[k] !== b[k]) return a[k] - b[k]; return 0; };
  let best = null;
  const consider = (lines) => {
    if (heightOk && !heightOk(lines.length)) return;
    const ws = lines.map(([i, j]) => lineWidth(m, i, j, size, extra));
    const widest = Math.max(...ws);
    const ragged = ws.reduce((s, w) => s + (widest - w) ** 2, 0);
    const singles = n >= 4 ? lines.filter(([i, j]) => j - i === 1).length : 0;
    // no one-word line first (an extra line is better than an orphan), then fewer lines, then the narrowest widest line, then evenness
    const score = [singles, lines.length, Math.round(widest), Math.round(ragged)];
    if (!best || compare(score, best.score) < 0) best = { lines, score };
  };
  const walk = (start, lines) => {
    if (start === n) { consider(lines); return; }
    if (lines.length >= maxLines) return;
    for (let j = start + 1; j <= n; j += 1) {
      if (!fits(start, j)) break;
      // the last line never holds one word alone when the headline has 4 or more words
      if (j === n && n >= 4 && j - start === 1 && lines.length > 0) continue; // eslint-disable-line no-continue
      walk(j, [...lines, [start, j]]);
    }
  };
  walk(0, []);
  return best ? best.lines : null;
}

/** Greedy (renderer-like) wrap of a text at `size` in `maxWidth`: the lines pango would most likely make. For measuring old renders. */
export async function greedyLines(text, { family, weight, size, maxWidth }) {
  const words = String(text || '').trim().split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  const m = await measureWords(words, { family, weight });
  const lines = [];
  let i = 0;
  while (i < words.length) {
    let j = i + 1;
    while (j < words.length && lineWidth(m, i, j + 1, size) <= maxWidth + 0.5) j += 1;
    lines.push(words.slice(i, j).join(' '));
    i = j;
  }
  return lines;
}

/** R7 for a list of line strings: at most `maxLines`, and the last line is not one word alone when the headline has 4+ words. */
export function headlineLineProblems(lines, { maxLines = 3 } = {}) {
  const words = lines.join(' ').split(/\s+/).filter(Boolean).length;
  const out = [];
  if (lines.length > maxLines) out.push(`${lines.length} lines (max ${maxLines})`);
  const last = String(lines[lines.length - 1] || '').trim().split(/\s+/).filter(Boolean);
  if (words >= 4 && lines.length > 1 && last.length === 1) out.push(`last line is one word alone ("${last[0]}")`);
  return out;
}

export default { measureWords, balancedBreak, greedyLines, headlineLineProblems };
