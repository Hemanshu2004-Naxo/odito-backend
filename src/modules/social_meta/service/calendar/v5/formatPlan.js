/**
 * Calendar v5 - the format of every post is decided in CODE, before any AI call (plan §3, fix 8 and 10).
 *
 *   v5 has NO Reels (owner decision 2026-12-08): every month is Statics + Carousels, default 6 / 6 per 12 posts (the user can edit).
 *   A month with a different number of posts scales the mix with largest-remainder rounding (exact totals).
 *   No two adjacent posts share a format whenever the counts allow it (a format may hold at most ceil(n / 2) slots for that).
 *
 * Pure: no AI, no database.
 */

export const V5_FORMATS = Object.freeze(['static_post', 'carousel']);
export const FORMAT_LABELS = Object.freeze({ static_post: 'Static', carousel: 'Carousel' });
/** The base the default mixes are written for. */
export const MIX_BASE = 12;

const DEFAULT_MIX = Object.freeze({ static_post: 6, carousel: 6 });

/** The default mix for 12 posts. */
export function defaultFormatMix() {
  return { ...DEFAULT_MIX };
}

/** Largest-remainder scaling of a mix to `total` posts. Ties go to the earlier format (static, then carousel). */
export function scaleFormatMix(mix, total) {
  const weights = V5_FORMATS.map((f) => Math.max(0, Number(mix?.[f]) || 0));
  const sum = weights.reduce((s, w) => s + w, 0);
  if (!sum || total <= 0) return Object.fromEntries(V5_FORMATS.map((f) => [f, 0]));
  if (sum === total) return Object.fromEntries(V5_FORMATS.map((f, i) => [f, weights[i]]));
  const exact = weights.map((w) => (w / sum) * total);
  const counts = exact.map(Math.floor);
  let left = total - counts.reduce((s, n) => s + n, 0);
  const order = V5_FORMATS.map((_, i) => i).sort((a, b) => (exact[b] - counts[b]) - (exact[a] - counts[a]) || a - b);
  for (let j = 0; left > 0; j = (j + 1) % order.length, left -= 1) counts[order[j]] += 1;
  return Object.fromEntries(V5_FORMATS.map((f, i) => [f, counts[i]]));
}

/**
 * Validates the user's mix for `total` posts. Returns { value } or { error: { code, message } }.
 *   - whole numbers, 0 or more, summing to exactly `total`;
 * A missing mix means the default for the answer, scaled to `total`.
 */
export function validateFormatMix(mix, { total }) {
  if (mix === undefined || mix === null) return { value: scaleFormatMix(defaultFormatMix(), total) };
  if (typeof mix !== 'object' || Array.isArray(mix)) return { error: { code: 'INVALID_FORMAT_MIX', message: 'formatMix must be an object like { static_post: 6, carousel: 6 }.' } };
  for (const key of Object.keys(mix)) if (!V5_FORMATS.includes(key)) return { error: { code: 'INVALID_FORMAT_MIX', message: `"${key}" is not a format. Use static_post and carousel.` } };
  const value = {};
  for (const f of V5_FORMATS) {
    const n = mix[f] === undefined ? 0 : mix[f];
    if (!Number.isInteger(n) || n < 0) return { error: { code: 'INVALID_FORMAT_MIX', message: `${FORMAT_LABELS[f]}s must be a whole number, 0 or more.` } };
    value[f] = n;
  }
  const sum = V5_FORMATS.reduce((s, f) => s + value[f], 0);
  if (sum !== total) return { error: { code: 'FORMAT_MIX_TOTAL', message: `The formats add up to ${sum}, but this month has ${total} posts.` } };
  return { value };
}

/**
 * One format per slot, in order. Greedy: each slot takes the format with the most posts still to place that differs from the
 * previous slot's format; ties go to the format used least recently, then to the earlier format. This places a mix with no
 * adjacent repeats whenever one exists (every count <= ceil(n / 2)). When none exists the repeats are unavoidable, and counted.
 * Returns { formats, adjacentRepeats }.
 */
export function assignFormats(slotCount, counts) {
  const left = Object.fromEntries(V5_FORMATS.map((f) => [f, Math.max(0, counts?.[f] || 0)]));
  const lastUsed = Object.fromEntries(V5_FORMATS.map((f) => [f, -1]));
  const formats = [];
  let adjacentRepeats = 0;
  for (let i = 0; i < slotCount; i += 1) {
    const prev = formats[i - 1];
    const live = V5_FORMATS.filter((f) => left[f] > 0);
    if (!live.length) break;
    const pool = live.filter((f) => f !== prev);
    const choose = (list) => [...list].sort((a, b) => left[b] - left[a] || lastUsed[a] - lastUsed[b] || V5_FORMATS.indexOf(a) - V5_FORMATS.indexOf(b))[0];
    const pick = pool.length ? choose(pool) : choose(live);
    if (pick === prev) adjacentRepeats += 1;
    formats.push(pick);
    left[pick] -= 1;
    lastUsed[pick] = i;
  }
  return { formats, adjacentRepeats };
}

/** Adjacent posts that share a format (and, separately, a format AND a pillar) - for the plan's warnings and the tests. */
export function adjacencyReport(slots) {
  let sameFormat = 0;
  let sameFormatAndPillar = 0;
  for (let i = 1; i < slots.length; i += 1) {
    if (slots[i].format === slots[i - 1].format) {
      sameFormat += 1;
      if (slots[i].pillar === slots[i - 1].pillar) sameFormatAndPillar += 1;
    }
  }
  return { sameFormat, sameFormatAndPillar };
}

/** The real counts per format, for the plan header ("Statics 6 / Carousels 6"). */
export function countFormats(slots) {
  const out = Object.fromEntries(V5_FORMATS.map((f) => [f, 0]));
  for (const s of slots) if (out[s.format] !== undefined) out[s.format] += 1;
  return out;
}

export default { V5_FORMATS, FORMAT_LABELS, defaultFormatMix, scaleFormatMix, validateFormatMix, assignFormats, adjacencyReport, countFormats };
