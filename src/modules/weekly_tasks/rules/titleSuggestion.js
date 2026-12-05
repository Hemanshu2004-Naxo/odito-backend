/**
 * Where a suggested <title> may come from in Step 1 (no model call): pure, deterministic.
 *
 *   1. 'recommendation'  the issue's stored Recommendation (sections.contentRewrite.optimized), if it passes the checks
 *   2. 'trimmed'         for title_too_long only: the current title without its last " | Brand" / " - Brand" segment
 *   3. null              nothing safe: the owner types the title in the drawer (the LLM layer comes in a later step)
 *
 * A suggestion is never invented: 1 is text Odito already stored for this page, 2 only removes text the page already has.
 */
export const TITLE_BOUNDS = Object.freeze({ min: 30, max: 60 });
const SEPARATORS = [' | ', ' - ', ' – ', ' — ', ' :: ', ' · '];

const clean = (s) => (typeof s === 'string' ? s.replace(/\s+/g, ' ').trim() : '');

/** Plain text only: no markup, control characters or line breaks. */
export function isPlainTitle(value) {
  return typeof value === 'string' && !/[<>{}\u0000-\u001f\u007f]/.test(value);
}

export function titleProblems(value, { current = null } = {}) {
  const v = clean(value);
  const problems = [];
  if (!v) problems.push('EMPTY');
  if (v && !isPlainTitle(value)) problems.push('NOT_PLAIN_TEXT');
  const len = [...v].length;
  if (v && len < TITLE_BOUNDS.min) problems.push('TOO_SHORT');
  if (len > TITLE_BOUNDS.max) problems.push('TOO_LONG');
  if (current && clean(current).toLowerCase() === v.toLowerCase()) problems.push('SAME_AS_CURRENT');
  return problems;
}

const words = (s) => new Set(clean(s).toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w.length >= 4));

/**
 * A stored suggestion must be about THIS page: it shares at least one word of 4+ letters with the current title or the
 * URL path. Rejects generic placeholders (e.g. test data "New SEO Title") without a word list.
 */
export function relatesToPage(value, { current = null, pageUrl = null } = {}) {
  const mine = words(value);
  let path = '';
  try { path = decodeURIComponent(new URL(pageUrl).pathname).replace(/[-_/]+/g, ' '); } catch { /* no url */ }
  const theirs = new Set([...words(current || ''), ...words(path)]);
  for (const w of mine) if (theirs.has(w)) return true;
  return false;
}

export function trimBrandSuffix(title) {
  const t = clean(title);
  for (const sep of SEPARATORS) {
    const i = t.lastIndexOf(sep);
    if (i > 0) {
      const head = t.slice(0, i).trim();
      if (head) return head;
    }
  }
  return null;
}

/**
 * @param {{ issueCode: string, current: string|null, pageUrl: string, recommended: string|null }} p
 * @returns {{ value: string, source: 'recommendation'|'trimmed' } | null}
 */
export function suggestTitle({ issueCode, current = null, pageUrl = null, recommended = null }) {
  const rec = clean(recommended);
  if (rec && !titleProblems(rec, { current }).length && relatesToPage(rec, { current, pageUrl })) {
    return { value: rec, source: 'recommendation' };
  }
  if (issueCode === 'title_too_long' && current) {
    const trimmed = trimBrandSuffix(current);
    if (trimmed && !titleProblems(trimmed, { current }).length) return { value: trimmed, source: 'trimmed' };
  }
  return null;
}

export default { suggestTitle, titleProblems, trimBrandSuffix, relatesToPage, TITLE_BOUNDS };
