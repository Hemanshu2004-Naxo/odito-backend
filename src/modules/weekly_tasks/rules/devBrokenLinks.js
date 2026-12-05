/**
 * DEV-BROKEN-LINKS (design §1.3). Pure: (context) -> { candidates, notes }.
 *
 * Open `broken_links` findings of the latest crawl (each lists the broken URLs found on that page, with their status
 * code) and open `4xx_error_pages` findings. One task = up to 10 source pages. Only offered when the project has
 * developer tasks switched on (settings.includeDev); the selector enforces that.
 */
import { normalizeUrlKey } from './urlKey.js';

export const CATALOG_ID = 'DEV-BROKEN-LINKS';
export const PAGES_PER_TASK = 10;

export function devBrokenLinksRule(ctx) {
  const notes = [];
  if (!ctx.crawl?.used) return { candidates: [], notes };
  const pages = [];
  const seen = new Set();
  for (const issue of ctx.brokenLinkIssues || []) {
    const key = normalizeUrlKey(issue.pageUrl);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    pages.push({ url: issue.pageUrl, key, issueCode: issue.issueCode, links: (issue.links || []).slice(0, 5) });
  }
  if (!pages.length) return { candidates: [], notes };
  pages.sort((a, b) => (b.links.length - a.links.length) || a.key.localeCompare(b.key));
  const candidates = [];
  for (let i = 0; i < pages.length; i += PAGES_PER_TASK) {
    const batch = pages.slice(i, i + PAGES_PER_TASK);
    const serverErrors = batch.some((p) => p.links.some((l) => Number(l.statusCode) >= 500));
    candidates.push({
      catalogId: CATALOG_ID,
      type: 'dev',
      dedupeKey: `${CATALOG_ID}:${batch.map((p) => p.key).sort().join(',')}`,
      targets: batch.map((p) => ({ kind: 'page', url: p.url })),
      impact: serverErrors ? 5 : 4,
      effort: 2,
      freshnessSource: 'crawl',
      manualFallback: false,
      suggestions: null,
      evidence: {
        rule: CATALOG_ID,
        values: { pages: batch.map((p) => ({ url: p.url, issueCode: p.issueCode, brokenLinks: p.links })) },
        sources: [{ source: 'site_audit', collection: 'seo_page_issues', at: ctx.crawl.at }],
      },
    });
  }
  return { candidates, notes };
}

export default devBrokenLinksRule;
