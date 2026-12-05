/**
 * resultTrim — makes a SUCCESSFUL read tool result smaller before it goes back to the model (agent cost controls).
 * The registry has already kept only outputFields and wrapped site text; this layer, per tool:
 *   - keeps only the fields the task's focus needs (read_page_seo for an alt-text task does not need FAQ pairs),
 *   - filters to the pages / images the request names, when any of them match (never to an empty list),
 *   - caps the result at maxChars (about 4,000 tokens by default) by dropping list items from the end, with
 *     `truncated: "X more items"` so the model knows the list goes on.
 * Error results, propose_* and draft results are never touched (the runner reads change ids from them).
 * Every function is pure: (result object, request) -> new result object. trimToolResult works on the JSON text.
 */

/** What the request names: page paths and image file names, from the user's own task text (never from site text). */
export function requestRefs(text) {
  const t = String(text || '');
  const pages = new Set();
  for (const m of t.match(/https?:\/\/[^\s)<>"']+/gi) || []) pages.add(pathOf(m));
  for (const m of t.match(/(?:^|[\s(])(\/[a-z0-9\-_./%]*)/gi) || []) pages.add(pathOf(m.trim().replace(/^\(/, '')));
  if (/\bhome ?page\b/i.test(t)) pages.add('/');
  const images = new Set((t.match(/[\w\-%.]+\.(?:jpe?g|png|webp|gif|svg|avif)\b/gi) || []).map(imageKey));
  return { pages: [...pages].filter(Boolean), images: [...images].filter(Boolean) };
}

/** "/about/" for https://www.shop.example/about?x=1 ; "/" for the root. */
export function pathOf(url) {
  const s = String(url || '').trim();
  if (!s) return null;
  let p;
  try { p = /^https?:\/\//i.test(s) ? new URL(s).pathname : s.split(/[?#]/)[0]; } catch { return null; }
  p = decodeURIComponent(p).toLowerCase();
  if (!p.startsWith('/')) p = `/${p}`;
  return p.endsWith('/') ? p : `${p}/`;
}

/** "photo" for .../photo-300x200.webp, photo.webp or photo-scaled.jpg: the same image at any WordPress size. */
export function imageKey(src) {
  const file = String(src || '').split(/[?#]/)[0].split('/').pop() || '';
  let base = file.toLowerCase();
  try { base = decodeURIComponent(base); } catch { /* keep */ }
  return base.replace(/\.(jpe?g|png|webp|gif|svg|avif)$/i, '').replace(/-(\d+x\d+|scaled|e\d{10,})$/i, '') || null;
}

/** Keeps the items `match` accepts, unless none match (then all stay: a wrong guess must not hide everything). */
function filterOrKeep(items, match) {
  if (!Array.isArray(items) || !items.length) return { items, dropped: 0 };
  const kept = items.filter(match);
  return kept.length ? { items: kept, dropped: items.length - kept.length } : { items, dropped: 0 };
}

const PAGE_FIELDS_LEFT_OUT = Object.freeze({
  alt: ['faqPairs', 'canonical', 'metaDescription', 'imagesCrawledAt'],
  title: ['images', 'faqPairs', 'canonical', 'imagesSource', 'imagesCrawledAt'],
  meta: ['images', 'faqPairs', 'canonical', 'imagesSource', 'imagesCrawledAt'],
  title_meta: ['images', 'faqPairs', 'canonical', 'imagesSource', 'imagesCrawledAt'],
  ctr: ['images', 'faqPairs', 'canonical', 'imagesSource', 'imagesCrawledAt'],
  faq: ['images', 'canonical', 'imagesSource', 'imagesCrawledAt'],
  canonical: ['images', 'faqPairs', 'imagesSource', 'imagesCrawledAt'],
});

const TRIMMERS = Object.freeze({
  read_issues(r, req) {
    if (!Array.isArray(r.issues)) return r;
    const pages = new Set(req.refs.pages);
    const { items, dropped } = pages.size ? filterOrKeep(r.issues, (i) => pages.has(pathOf(i.page_url))) : { items: r.issues, dropped: 0 };
    // rule_id repeats issue_code on most rules, and category is not used by any propose tool.
    const issues = items.map(({ category, rule_id: ruleId, ...rest }) => (ruleId && ruleId !== rest.issue_code ? { ...rest, rule_id: ruleId } : rest));
    return { ...r, issues, ...(dropped ? { filtered: `${dropped} issue${dropped === 1 ? '' : 's'} on pages this task does not name left out` } : {}) };
  },
  read_page_seo(r, req) {
    const leaveOut = PAGE_FIELDS_LEFT_OUT[req.focus] || [];
    const out = { ...r };
    const removed = [];
    for (const k of leaveOut) if (Object.prototype.hasOwnProperty.call(out, k)) { if (out[k] !== null) removed.push(k); delete out[k]; }
    if (req.focus === 'alt' && Array.isArray(out.images) && req.refs.images.length) {
      const keys = new Set(req.refs.images);
      const { items, dropped } = filterOrKeep(out.images, (img) => keys.has(imageKey(img?.src)));
      out.images = items;
      if (dropped) out.otherImages = `${dropped} other image${dropped === 1 ? '' : 's'} on this page left out`;
    }
    if (removed.length) out.notIncluded = removed;
    return out;
  },
  read_search_console(r) { return capArray(r, 'rows', 50); },
  read_reviews(r) { return capArray(r, 'reviews', 20); },
});

function capArray(r, key, max) {
  if (!Array.isArray(r?.[key]) || r[key].length <= max) return r;
  return { ...r, [key]: r[key].slice(0, max), truncated: `${r[key].length - max} more items` };
}

/** Cuts the largest top-level list until the JSON fits maxChars; adds truncated: "X more items". */
export function capToChars(r, maxChars) {
  let text = JSON.stringify(r);
  if (text.length <= maxChars || !r || typeof r !== 'object') return r;
  const key = Object.keys(r).filter((k) => Array.isArray(r[k])).sort((a, b) => JSON.stringify(r[b]).length - JSON.stringify(r[a]).length)[0];
  if (!key) return r;
  const all = r[key];
  const prior = Number(/^(\d+) more items$/.exec(r.truncated || '')?.[1] || 0);
  let lo = 0; let hi = all.length; // binary search for the most items that fit
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    text = JSON.stringify({ ...r, [key]: all.slice(0, mid), truncated: `${all.length - mid + prior} more items` });
    if (text.length <= maxChars) lo = mid; else hi = mid - 1;
  }
  return { ...r, [key]: all.slice(0, lo), truncated: `${all.length - lo + prior} more items` };
}

/** Tools whose results are trimmed. Everything else passes through as it is. */
export const TRIMMED_TOOLS = Object.freeze(['read_issues', 'read_page_seo', 'read_search_console', 'read_reviews', 'read_index_status', 'list_datasets', 'query_dataset', 'summarize_dataset']);

/**
 * @param {string} toolName
 * @param {{ content: string, isError: boolean, code: string }} envelope  the registry's result
 * @param {{ focus?: string, refs?: { pages: string[], images: string[] }, maxChars?: number }} req
 * @returns the same envelope shape; content smaller or unchanged
 */
export function trimToolResult(toolName, envelope, { focus = 'general', refs = { pages: [], images: [] }, maxChars = 16_000 } = {}) {
  if (!envelope || envelope.isError || !TRIMMED_TOOLS.includes(toolName) || typeof envelope.content !== 'string') return envelope;
  let parsed;
  try { parsed = JSON.parse(envelope.content); } catch { return envelope; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return envelope;
  const trimmer = TRIMMERS[toolName];
  const shaped = capToChars(trimmer ? trimmer(parsed, { focus, refs }) : parsed, maxChars);
  const content = JSON.stringify(shaped);
  return content.length < envelope.content.length ? { ...envelope, content } : envelope;
}

export default { trimToolResult, requestRefs, pathOf, imageKey, capToChars, TRIMMED_TOOLS };
