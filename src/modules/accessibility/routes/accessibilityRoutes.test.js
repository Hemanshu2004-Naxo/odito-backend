import '../../../testing/testDbGuard.js'; // refuses odito_dev / remote MongoDB in tests (must stay first)
import { openDatabase, closeDatabase, addProject, startServer, fakePuppeteer, blockedConnections } from '../../../testing/routeTestKit.js';
import { describe, test, before, after, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';

// Real routes, controllers and database. The page scan itself (Chrome) is replaced.
describe('/api/accessibility', () => {
  let ids; let project; let api; let Scanner;

  before(async () => {
    ids = await openDatabase({ owner: {}, other: {} });
    project = await addProject(ids.owner);
    const db = mongoose.connection.db;
    const row = (page_url, data_path, extra = {}) => ({ projectId: project, category: 'Accessibility', status: 'open', issue_code: 'img_alt', issue_message: 'Image has no alt text', severity: 'high', page_url, data_path, ...extra });
    await db.collection('seo_page_summary').insertMany([1, 2, 3, 4].map((n) => ({ projectId: project, n })));
    await db.collection('seo_page_issues').insertMany([
      row('https://site.test/a', 'img[0]'), row('https://site.test/a', 'img[0]'), row('https://site.test/b', 'img[0]'),
      row('https://site.test/a', 'x', { status: 'resolved' }), row('https://site.test/a', 'y', { category: 'SEO' }),
    ]);
    ({ default: Scanner } = await import('../../../services/fastAccessibilityService.js'));
    api = await startServer({ '/api/accessibility': (await import('./accessibilityRoutes.js')).default });
  });
  after(async () => {
    await api?.close();
    await closeDatabase();
    assert.deepEqual(blockedConnections, [], 'nothing tried to reach the internet');
  });
  afterEach(() => mock.restoreAll());

  const scan = (body) => api.request('POST', '/api/accessibility/fast-audit', { body });

  test('fast-audit: a bare domain gets https:// and the scan result comes back unchanged, without a login', async () => {
    const result = { success: true, data: { accessibility_score: 91, issues: [] } };
    const run = mock.method(Scanner.prototype, 'runAudit', async () => result);
    const res = await scan({ url: 'site.test.com' });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), result);
    assert.deepEqual(run.mock.calls.map((c) => c.arguments[0]), ['https://site.test.com']);
  });

  test('fast-audit: a missing or invalid address is 400 and nothing is scanned', async () => {
    const run = mock.method(Scanner.prototype, 'runAudit', async () => ({ success: true }));
    for (const body of [{}, { url: 'not a url' }, { url: 'ftp://site.test.com' }]) assert.equal((await scan(body)).status, 400, JSON.stringify(body));
    assert.equal(run.mock.callCount(), 0);
  });

  test('fast-audit: each scan error has its own status', async () => {
    for (const [error, status] of [['invalid_domain', 400], ['connection_refused', 502], ['timeout', 408], ['audit_failed', 500], ['something_new', 500]]) {
      mock.method(Scanner.prototype, 'runAudit', async () => ({ success: false, error }));
      const res = await scan({ url: 'https://site.test.com' });
      assert.equal(res.status, status, error);
      assert.equal((await res.json()).error, error);
    }
  });

  test('fast-audit: the real scanner refuses an address on this computer before Chrome starts', async () => {
    const chrome = await fakePuppeteer();
    const res = await scan({ url: 'http://127.0.0.1/' });
    assert.equal(res.status, 500);
    assert.equal((await res.json()).error, 'audit_failed');
    assert.equal(chrome.launches, 0);
  });

  test('issues: signed out is 401; no project id is an error', async () => {
    assert.equal((await api.request('GET', `/api/accessibility/issues?projectId=${project}`)).status, 401);
    assert.equal((await api.request('GET', '/api/accessibility/issues', { as: ids.owner })).status, 500);
  });

  test('issues: open accessibility issues are grouped, repeats counted once per page', async () => {
    const res = await api.request('GET', `/api/accessibility/issues?projectId=${project}`, { as: ids.owner });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.deepEqual([body.success, body.total, body.summary], [true, 1, { total_issue_types: 1, total_issues_found: 2, total_pages_analyzed: 4 }]);
    const { page_urls: pages, ...issue } = body.issues[0];
    assert.deepEqual(pages.sort(), ['https://site.test/a', 'https://site.test/b']);
    assert.deepEqual(issue, { issue_code: 'img_alt', issue_message: 'Image has no alt text', severity: 'high', category: 'Accessibility', pages_affected: 2, total_occurrences: 2, impact_percentage: 50, difficulty: 'hard' });
  });

  // KNOWN GAP: the route checks the login but not who owns the project. Remove `todo` when that is fixed.
  test('issues: another user must not read this project', { todo: 'the route has no project ownership check' }, async () => {
    assert.equal((await api.request('GET', `/api/accessibility/issues?projectId=${project}`, { as: ids.other })).status, 403);
  });
});
