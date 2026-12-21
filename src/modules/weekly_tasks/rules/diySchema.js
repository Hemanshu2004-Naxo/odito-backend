/**
 * DIY-SCHEMA. Pure: (context) -> { candidates, notes }.
 *
 * Fires for open structured-data findings of the latest fresh crawl that every business site should fix:
 *   schema_markup          the page has no structured data at all
 *   organization_schema    the business (Organization / LocalBusiness) markup is missing recommended fields
 *   breadcrumblist_schema  the page shows breadcrumbs but has no BreadcrumbList markup
 *   logo_url_returns_200   the logo in the business markup does not open as an image
 * Deliberately NOT included: faq_schema and aggregate_rating_schema. Google shows FAQ and review-star results only for
 * narrow cases (and self-served review stars break its rules), so suggesting them as a weekly task could mislead.
 * WordPress sites can apply Organization / Breadcrumb fixes from the audit pages; this task says what to change.
 */
import { makePageIssueRule } from './pageIssueRule.js';

export const CATALOG_ID = 'DIY-SCHEMA';
export const ISSUE_CODES = Object.freeze(['schema_markup', 'organization_schema', 'breadcrumblist_schema', 'logo_url_returns_200']);

export const diySchemaRule = makePageIssueRule({
  catalogId: CATALOG_ID,
  issueCodes: ISSUE_CODES,
  issuesKey: 'schemaIssues',
  baseImpact: 3,
  effort: 3,
  detail: (i) => ({
    ...(i.issueCode === 'organization_schema' && i.missingFields?.length ? { missingFields: i.missingFields } : {}),
    ...(i.issueCode === 'logo_url_returns_200' && i.logoUrl ? { logoUrl: i.logoUrl } : {}),
  }),
});

export default diySchemaRule;
