/**
 * Shared shape for DIY tasks built from open site-audit findings grouped by page (DIY-HEADINGS, DIY-SCHEMA).
 * Pure: (context) -> { candidates, notes }.
 *
 * Only the latest crawl's open findings count, and only while that crawl is fresh (ctx.crawl.used). Findings are grouped
 * per page (one page row lists every finding code it has), best pages first (home page / pages with tracked keywords),
 * then by number of findings and URL so a re-run picks the same pages. One task = up to `perTask` pages.
 * Nothing here is written to the site: the owner (or their developer) makes the change, Odito confirms it at the next
 * crawl (verifier: crawl_issue).
 */
import { normalizeUrlKey } from './urlKey.js';
import { pageImpact } from './pageFieldRule.js';

export const PAGES_PER_TASK = 10;

/**
 * @param {{ catalogId: string, issueCodes: string[], issuesKey: string, baseImpact?: number, effort?: number,
 *           perTask?: number, detail?: (issue) => object }} spec
 *   issuesKey  ctx property holding the findings ({ issueCode, pageUrl, ... })
 *   detail     extra facts of one finding to keep on its page row (Odito's own finding data, never page text)
 */
export function makePageIssueRule(spec) {
  const perTask = spec.perTask || PAGES_PER_TASK;
  return function pageIssueRule(ctx) {
    const notes = [];
    if (!ctx.crawl?.used) return { candidates: [], notes };
    const byPage = new Map();
    for (const issue of ctx[spec.issuesKey] || []) {
      if (!spec.issueCodes.includes(issue.issueCode)) continue;
      const key = normalizeUrlKey(issue.pageUrl);
      if (!key) continue;
      const row = byPage.get(key) || { url: issue.pageUrl, key, issueCodes: [], details: {} };
      if (!row.issueCodes.includes(issue.issueCode)) row.issueCodes.push(issue.issueCode);
      if (spec.detail) {
        const d = spec.detail(issue);
        if (d && Object.keys(d).length) row.details[issue.issueCode] = d;
      }
      byPage.set(key, row);
    }
    if (!byPage.size) return { candidates: [], notes };

    const base = spec.baseImpact ?? 2;
    const pages = [...byPage.values()]
      .map((p) => ({ ...p, issueCodes: [...p.issueCodes].sort(), impact: pageImpact(p.key, ctx, base) }))
      .sort((a, b) => (b.impact - a.impact) || (b.issueCodes.length - a.issueCodes.length) || a.key.localeCompare(b.key));

    const candidates = [];
    for (let i = 0; i < pages.length; i += perTask) {
      const batch = pages.slice(i, i + perTask);
      candidates.push({
        catalogId: spec.catalogId,
        type: 'diy',
        dedupeKey: `${spec.catalogId}:${batch.map((p) => p.key).sort().join(',')}`,
        targets: batch.map((p) => ({ kind: 'page', url: p.url })),
        impact: Math.max(...batch.map((p) => p.impact)),
        effort: spec.effort ?? 2,
        freshnessSource: 'crawl',
        manualFallback: false,
        suggestions: null,
        evidence: {
          rule: spec.catalogId,
          values: {
            // issueCode (first) keeps the shape the board and the explanation facts already read; issueCodes has all.
            pages: batch.map((p) => ({ url: p.url, issueCode: p.issueCodes[0], issueCodes: p.issueCodes, ...(Object.keys(p.details).length ? { details: p.details } : {}) })),
            pageCount: pages.length,
          },
          sources: [{ source: 'site_audit', collection: 'seo_page_issues', at: ctx.crawl.at }],
        },
      });
    }
    return { candidates, notes };
  };
}

export default makePageIssueRule;
