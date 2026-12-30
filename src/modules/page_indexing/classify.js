/**
 * Turns Google's answer about ONE URL (indexStatusResult of the URL Inspection API, languageCode en-US) into one reason of the
 * "Why pages aren't indexed" table. Pure: no database, no network. The order of the rules matters: the first match wins.
 */
export const REASONS = Object.freeze({
  indexed: 'Indexed',
  robots_txt: 'Blocked by robots.txt',
  not_found: 'Not found (404)',
  server_error: 'Server error (5xx)',
  forbidden: 'Blocked due to access forbidden (403)',
  unauthorized: 'Blocked due to unauthorized request (401)',
  other_4xx: 'Blocked due to other 4xx issue',
  redirect_error: 'Redirect error',
  soft_404: 'Soft 404',
  noindex: "Excluded by 'noindex' tag",
  redirect: 'Page with redirect',
  alternate_canonical: 'Alternate page with proper canonical tag',
  duplicate: 'Duplicate',
  crawled_not_indexed: 'Crawled - currently not indexed',
  discovered_not_indexed: 'Discovered - currently not indexed',
  other: 'Other',
});
export const INDEXED = 'indexed';
export const OTHER = 'other';
/** Every reason a page can have for not being indexed. */
export const ISSUE_REASONS = Object.freeze(Object.keys(REASONS).filter((r) => r !== INDEXED));

const FETCH_STATE = Object.freeze({
  NOT_FOUND: 'not_found',
  SERVER_ERROR: 'server_error',
  ACCESS_FORBIDDEN: 'forbidden',
  ACCESS_DENIED: 'unauthorized',
  BLOCKED_4XX: 'other_4xx',
  REDIRECT_ERROR: 'redirect_error',
  SOFT_404: 'soft_404',
});
const COVERAGE = Object.freeze([
  [/^page with redirect/, 'redirect'],
  [/^alternate page with proper canonical/, 'alternate_canonical'],
  [/^duplicate/, 'duplicate'],
  [/^crawled\s*-\s*currently not indexed/, 'crawled_not_indexed'],
  [/^discovered\s*-\s*currently not indexed/, 'discovered_not_indexed'],
]);

/** @returns {{ reason: string, label: string }} `label` is the raw coverageState for "other", because that text is all we know. */
export function classifyIndexStatus(status) {
  const s = status || {};
  const of = (reason, label = REASONS[reason]) => ({ reason, label });
  if (s.verdict === 'PASS') return of('indexed');
  if (s.robotsTxtState === 'DISALLOWED' || s.pageFetchState === 'BLOCKED_ROBOTS_TXT') return of('robots_txt');
  if (Object.hasOwn(FETCH_STATE, s.pageFetchState ?? '')) return of(FETCH_STATE[s.pageFetchState]);
  if (s.indexingState === 'BLOCKED_BY_META_TAG' || s.indexingState === 'BLOCKED_BY_HTTP_HEADER') return of('noindex');
  const coverage = String(s.coverageState ?? '').trim();
  // Google has used both "-" and the en dash in these texts.
  const text = coverage.replace(/[\u2013\u2014]/g, '-').toLowerCase();
  for (const [pattern, reason] of COVERAGE) if (pattern.test(text)) return of(reason);
  return of(OTHER, coverage || REASONS.other);
}
