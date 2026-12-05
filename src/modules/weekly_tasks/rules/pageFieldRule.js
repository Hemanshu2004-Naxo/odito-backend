/**
 * Factory for page-field auto rules (AUTO-TITLE, AUTO-META). Pure: (context) -> { candidates, notes }.
 *
 * Fires for open audit issues of the latest crawl, on pages the crawl saw with HTTP 2xx (or no recorded status), that
 * are indexable, are real pages (not files), and have no open change of this field already. Pages are batched into
 * tasks of at most `perTask` (10), best pages first. Without a usable WordPress connection the task is still made but
 * flagged `manualFallback` (shown as DIY with the exact suggested value, design §9 change 5).
 */
import { canApply } from '../service/sitePlatform.js';
import { normalizeUrlKey } from './urlKey.js';

export const PAGES_PER_TASK = 10;
const SEVERITY_ORDER = { critical: 0, high: 1, medium: 2, low: 3 };
// The crawl can record files (e.g. /wp-content/uploads/…/13.jpg) as pages; a file has no editable SEO field, so only
// extension-less paths and HTML-like files are pages (seen on real dev data, 2026-11-30).
const PAGE_EXTENSIONS = new Set(['html', 'htm', 'php', 'asp', 'aspx']);

export function isPageUrl(url) {
  let path;
  try { path = new URL(url).pathname; } catch { return false; }
  const last = path.split('/').pop() || '';
  const dot = last.lastIndexOf('.');
  if (dot <= 0) return true;
  return PAGE_EXTENSIONS.has(last.slice(dot + 1).toLowerCase());
}

export function pageImpact(key, ctx, base) {
  let impact = base;
  if (ctx.trackedKeywordPages?.has(key)) impact += 1;
  if (ctx.homeKey && key === ctx.homeKey) impact += 1;
  return Math.min(5, impact);
}

/**
 * @param {{ catalogId, issueCodes, field, issuesKey, openKey, suggest, describe, baseImpact?, effort?, staleText }} spec
 *   issuesKey  ctx property holding the issues ({ issueCode, pageUrl, severity, detected })
 *   openKey    ctx property holding the Set of page keys that already have an open change of this field
 *   suggest    ({ issue, page, ctx }) -> { value, source } | null
 *   describe   ({ issue, page }) -> { current, currentLength }  (what the page has now, for the evidence)
 */
export function makePageFieldRule(spec) {
  const perTask = spec.perTask || PAGES_PER_TASK;
  return function pageFieldRule(ctx) {
    const notes = [];
    if (!ctx.crawl?.used) {
      notes.push({ code: 'CRAWL_STALE', text: ctx.crawl?.at ? `Not checked: ${spec.staleText} — the last site crawl is ${ctx.crawl.ageDays} days old.` : `Not checked: ${spec.staleText} — there is no completed site crawl yet.` });
      return { candidates: [], notes };
    }
    const covered = ctx[spec.openKey] || new Set();
    const pages = [];
    const seen = new Set();
    for (const issue of ctx[spec.issuesKey] || []) {
      if (!spec.issueCodes.includes(issue.issueCode)) continue;
      const key = normalizeUrlKey(issue.pageUrl);
      if (!key || seen.has(key) || covered.has(key) || !isPageUrl(issue.pageUrl)) continue;
      const page = ctx.pages?.get(key);
      if (!page) continue;
      if (Number.isInteger(page.statusCode) && (page.statusCode < 200 || page.statusCode > 299)) continue;
      if (page.noindex === true) continue;
      seen.add(key);
      const { current, currentLength } = spec.describe({ issue, page });
      pages.push({
        pageUrl: issue.pageUrl, key, issueCode: issue.issueCode, severity: issue.severity || 'medium',
        current, currentLength, suggestion: spec.suggest({ issue, page, ctx, current }),
        impact: pageImpact(key, ctx, spec.baseImpact ?? 3),
      });
    }
    if (!pages.length) return { candidates: [], notes };
    pages.sort((a, b) => (b.impact - a.impact) || ((SEVERITY_ORDER[a.severity] ?? 9) - (SEVERITY_ORDER[b.severity] ?? 9))
      || ((b.suggestion ? 1 : 0) - (a.suggestion ? 1 : 0)) || a.key.localeCompare(b.key));

    const candidates = [];
    for (let i = 0; i < pages.length; i += perTask) {
      const batch = pages.slice(i, i + perTask);
      candidates.push({
        catalogId: spec.catalogId,
        type: 'auto',
        dedupeKey: `${spec.catalogId}:${batch.map((p) => p.key).sort().join(',')}`,
        targets: batch.map((p) => ({ kind: 'page', url: p.pageUrl })),
        impact: Math.max(...batch.map((p) => p.impact)),
        effort: spec.effort ?? 1,
        freshnessSource: 'crawl',
        manualFallback: !canApply(ctx, spec.catalogId),
        suggestions: Object.fromEntries(batch.map((p) => [p.pageUrl, p.suggestion ? { value: p.suggestion.value, source: p.suggestion.source } : null])),
        evidence: {
          rule: spec.catalogId,
          values: {
            field: spec.field,
            pages: batch.map((p) => ({ url: p.pageUrl, issueCode: p.issueCode, severity: p.severity, currentValue: p.current, currentLength: p.currentLength, impact: p.impact, ...(spec.field === 'title' ? { currentTitle: p.current } : {}) })),
            linkedKeywords: batch.flatMap((p) => ctx.trackedKeywordPages?.get(p.key) || []).slice(0, 10),
          },
          sources: [{ source: 'site_audit', collection: 'seo_page_issues', at: ctx.crawl.at }],
        },
      });
    }
    return { candidates, notes };
  };
}

export default { makePageFieldRule, isPageUrl, pageImpact, PAGES_PER_TASK };
