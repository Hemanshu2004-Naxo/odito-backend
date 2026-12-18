/**
 * DIY-AUTHOR-PROFILE. Pure: (context) -> { candidates, notes }.
 *
 * Fires when author data is missing, from two kinds of evidence:
 *   - open `author_name_bio` / `author_photo` findings of the latest crawl (the page shows no real author name, bio or
 *     photo), only when that crawl is fresh;
 *   - an Author & Schema Auto-Fix plan that stopped at "needs your input" for author fields (a fresh crawl of the page
 *     was read when that plan was made), within the crawl freshness window.
 * One task per site: the profile is per author, and one completed profile covers every post of that author.
 * The rule never guesses WHICH fields are missing from a crawl finding alone; only a plan names them.
 */
import { normalizeUrlKey } from './urlKey.js';

export const CATALOG_ID = 'DIY-AUTHOR-PROFILE';
export const AUTHOR_ISSUE_CODES = Object.freeze(['author_name_bio', 'author_photo']);
export const PAGES_PER_TASK = 10;
const DAY = 24 * 60 * 60 * 1000;
const FIELD_ORDER = ['display_name', 'bio', 'avatar', 'job_title', 'knows_about', 'same_as', 'works_for_site'];

export function diyAuthorProfileRule(ctx) {
  const notes = [];
  const byPage = new Map();
  const add = (url, patch) => {
    const key = normalizeUrlKey(url);
    if (!key) return;
    const p = byPage.get(key) || { url, key, issueCodes: [], fields: [], fromPlan: false };
    for (const c of patch.issueCodes || []) if (!p.issueCodes.includes(c)) p.issueCodes.push(c);
    for (const f of patch.fields || []) if (!p.fields.includes(f)) p.fields.push(f);
    if (patch.fromPlan) p.fromPlan = true;
    byPage.set(key, p);
  };

  if (ctx.crawl?.used) {
    for (const i of ctx.authorIssues || []) if (AUTHOR_ISSUE_CODES.includes(i.issueCode)) add(i.pageUrl, { issueCodes: [i.issueCode] });
  }
  const windowMs = (ctx.config?.freshness?.crawlDays ?? 14) * DAY;
  let planAt = null;
  for (const n of ctx.authorFixNeeds || []) {
    const at = n.at ? new Date(n.at) : null;
    if (!at || Number.isNaN(at.getTime()) || ctx.now.getTime() - at.getTime() > windowMs) continue;
    add(n.pageUrl, { fields: n.fields || [], fromPlan: true });
    if (!planAt || at > planAt) planAt = at;
  }
  if (!byPage.size) return { candidates: [], notes };

  const pages = [...byPage.values()].sort((a, b) => (Number(b.fromPlan) - Number(a.fromPlan)) || (b.issueCodes.length - a.issueCodes.length) || a.key.localeCompare(b.key));
  const batch = pages.slice(0, PAGES_PER_TASK);
  const fields = FIELD_ORDER.filter((f) => batch.some((p) => p.fields.includes(f)));
  const sources = [];
  if (batch.some((p) => p.issueCodes.length)) sources.push({ source: 'site_audit', collection: 'seo_page_issues', at: ctx.crawl.at });
  if (planAt) sources.push({ source: 'author_schema_fix', collection: 'author_schema_fix_plans', at: planAt });
  return {
    candidates: [{
      catalogId: CATALOG_ID,
      type: 'diy',
      dedupeKey: `${CATALOG_ID}:${ctx.homeKey || ctx.project?.id || 'site'}`,
      targets: batch.map((p) => ({ kind: 'page', url: p.url })),
      impact: 3,
      effort: 2,
      freshnessSource: 'crawl',
      manualFallback: !ctx.wordpress?.connected,
      suggestions: null,
      evidence: {
        rule: CATALOG_ID,
        values: {
          pages: batch.map((p) => ({ url: p.url, issueCodes: p.issueCodes, missingFields: p.fields })),
          pageCount: pages.length,
          missingFields: fields,
          wordpressConnected: !!ctx.wordpress?.connected,
        },
        sources,
      },
    }],
    notes,
  };
}

export default diyAuthorProfileRule;
