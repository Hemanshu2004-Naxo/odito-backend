import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyIndexStatus, REASONS } from '../classify.js';

const cases = [
  ['1 PASS is indexed', { verdict: 'PASS' }, 'indexed'],
  ['1 PASS wins over every later rule', { verdict: 'PASS', robotsTxtState: 'DISALLOWED', pageFetchState: 'NOT_FOUND', indexingState: 'BLOCKED_BY_META_TAG' }, 'indexed'],
  ['2 robotsTxtState DISALLOWED', { robotsTxtState: 'DISALLOWED' }, 'robots_txt'],
  ['2 pageFetchState BLOCKED_ROBOTS_TXT', { pageFetchState: 'BLOCKED_ROBOTS_TXT' }, 'robots_txt'],
  ['2 robots.txt wins over 404', { robotsTxtState: 'DISALLOWED', pageFetchState: 'NOT_FOUND' }, 'robots_txt'],
  ['3 NOT_FOUND', { pageFetchState: 'NOT_FOUND' }, 'not_found'],
  ['4 SERVER_ERROR', { pageFetchState: 'SERVER_ERROR' }, 'server_error'],
  ['5 ACCESS_FORBIDDEN', { pageFetchState: 'ACCESS_FORBIDDEN' }, 'forbidden'],
  ['6 ACCESS_DENIED', { pageFetchState: 'ACCESS_DENIED' }, 'unauthorized'],
  ['7 BLOCKED_4XX', { pageFetchState: 'BLOCKED_4XX' }, 'other_4xx'],
  ['8 REDIRECT_ERROR', { pageFetchState: 'REDIRECT_ERROR' }, 'redirect_error'],
  ['9 SOFT_404', { pageFetchState: 'SOFT_404' }, 'soft_404'],
  ['9 a fetch problem wins over noindex', { pageFetchState: 'SOFT_404', indexingState: 'BLOCKED_BY_META_TAG' }, 'soft_404'],
  ['10 noindex meta tag', { pageFetchState: 'SUCCESSFUL', indexingState: 'BLOCKED_BY_META_TAG' }, 'noindex'],
  ['10 noindex header', { indexingState: 'BLOCKED_BY_HTTP_HEADER' }, 'noindex'],
  ['10 noindex wins over the coverage text', { indexingState: 'BLOCKED_BY_META_TAG', coverageState: 'Page with redirect' }, 'noindex'],
  ['11 redirect', { coverageState: 'Page with redirect' }, 'redirect'],
  ['11 alternate canonical', { coverageState: 'Alternate page with proper canonical tag' }, 'alternate_canonical'],
  ['11 duplicate, no canonical', { coverageState: 'Duplicate without user-selected canonical' }, 'duplicate'],
  ['11 duplicate, Google chose another', { coverageState: 'Duplicate, Google chose different canonical than user' }, 'duplicate'],
  ['11 crawled', { coverageState: 'Crawled - currently not indexed' }, 'crawled_not_indexed'],
  ['11 crawled, en dash', { coverageState: 'Crawled \u2013 currently not indexed' }, 'crawled_not_indexed'],
  ['11 discovered', { coverageState: 'Discovered - currently not indexed', verdict: 'NEUTRAL', pageFetchState: 'PAGE_FETCH_STATE_UNSPECIFIED' }, 'discovered_not_indexed'],
];
for (const [name, status, reason] of cases) {
  test(`rule ${name}`, () => assert.deepEqual(classifyIndexStatus(status), { reason, label: REASONS[reason] }));
}
test('rule 12 anything else is Other with the raw text', () => {
  assert.deepEqual(classifyIndexStatus({ verdict: 'NEUTRAL', coverageState: 'URL is unknown to Google' }), { reason: 'other', label: 'URL is unknown to Google' });
  assert.deepEqual(classifyIndexStatus({ pageFetchState: 'INTERNAL_CRAWL_ERROR' }), { reason: 'other', label: 'Other' });
  assert.equal(classifyIndexStatus({ pageFetchState: 'constructor' }).reason, 'other');
  assert.equal(classifyIndexStatus(null).reason, 'other');
});
