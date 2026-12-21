/**
 * DIY-HEADINGS. Pure: (context) -> { candidates, notes }.
 *
 * Fires for open heading-structure findings of the latest fresh crawl: a page with no H1, more than one H1, or heading
 * levels that skip (H3 → H5). The owner fixes it in their page editor; Odito confirms it at the next crawl.
 */
import { makePageIssueRule } from './pageIssueRule.js';

export const CATALOG_ID = 'DIY-HEADINGS';
export const ISSUE_CODES = Object.freeze(['h1_missing', 'multiple_h1_tags', 'heading_hierarchy_skipped']);

export const diyHeadingsRule = makePageIssueRule({
  catalogId: CATALOG_ID,
  issueCodes: ISSUE_CODES,
  issuesKey: 'headingIssues',
  baseImpact: 2,
  effort: 2,
  detail: (i) => ({
    ...(i.issueCode === 'multiple_h1_tags' && Number.isInteger(i.h1Count) ? { h1Count: i.h1Count } : {}),
    ...(i.issueCode === 'heading_hierarchy_skipped' && i.skipped?.length ? { skipped: i.skipped } : {}),
  }),
});

export default diyHeadingsRule;
