/**
 * AUTO-TITLE (design §1.1): open title_missing | title_too_short | title_too_long issues -> meta_title changes.
 * Suggestions are never invented: the stored Recommendation or the current title without its brand ending.
 */
import { suggestTitle } from './titleSuggestion.js';
import { makePageFieldRule, isPageUrl, PAGES_PER_TASK } from './pageFieldRule.js';
import { normalizeUrlKey } from './urlKey.js';

export const CATALOG_ID = 'AUTO-TITLE';
export const ISSUE_CODES = Object.freeze(['title_missing', 'title_too_short', 'title_too_long']);
export { isPageUrl, PAGES_PER_TASK };

export const autoTitleRule = makePageFieldRule({
  catalogId: CATALOG_ID,
  issueCodes: ISSUE_CODES,
  field: 'title',
  issuesKey: 'titleIssues',
  openKey: 'openTitleChangeUrls',
  staleText: 'page titles',
  describe: ({ issue, page }) => {
    const current = issue.detectedTitle ?? page.title ?? null;
    return { current, currentLength: current ? [...current].length : 0 };
  },
  suggest: ({ issue, ctx, current }) => suggestTitle({
    issueCode: issue.issueCode, current, pageUrl: issue.pageUrl, recommended: ctx.recommendedTitles?.get(normalizeUrlKey(issue.pageUrl)) ?? null,
  }),
});

export default autoTitleRule;
