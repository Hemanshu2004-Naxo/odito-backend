/**
 * AUTO-META (design §1.1): open meta_description_missing | _too_short | _too_long issues -> meta_description changes.
 * Suggestion only from the page's stored Recommendation (sections.contentRewrite.optimized) when it passes the
 * 70–160 bounds and is about this page; otherwise the owner writes it (Claude drafts come with the LLM layer).
 */
import { makePageFieldRule } from './pageFieldRule.js';
import { relatesToPage } from './titleSuggestion.js';
import { metaProblems } from '../service/fields.js';
import { normalizeUrlKey } from './urlKey.js';

export const CATALOG_ID = 'AUTO-META';
export const ISSUE_CODES = Object.freeze(['meta_description_missing', 'meta_description_too_short', 'meta_description_too_long']);

export function suggestMeta({ current, pageUrl, recommended }) {
  const rec = typeof recommended === 'string' ? recommended.replace(/\s+/g, ' ').trim() : '';
  if (rec && !metaProblems(rec, { current }).length && relatesToPage(rec, { current, pageUrl })) return { value: rec, source: 'recommendation' };
  return null;
}

export const autoMetaRule = makePageFieldRule({
  catalogId: CATALOG_ID,
  issueCodes: ISSUE_CODES,
  field: 'meta_description',
  issuesKey: 'metaIssues',
  openKey: 'openMetaChangeUrls',
  baseImpact: 2,
  staleText: 'meta descriptions',
  describe: ({ issue, page }) => {
    const current = issue.detectedMeta ?? page.metaDescription ?? null;
    return { current, currentLength: current ? [...current].length : 0 };
  },
  suggest: ({ issue, ctx, current }) => suggestMeta({ current, pageUrl: issue.pageUrl, recommended: ctx.recommendedMetas?.get(normalizeUrlKey(issue.pageUrl)) ?? null }),
});

export default autoMetaRule;
