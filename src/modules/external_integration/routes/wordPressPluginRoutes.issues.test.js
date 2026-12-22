import { describe, test, before, after, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import express from 'express';

import wordPressPluginRoutes from './wordPressPluginRoutes.js';
import WordPressPluginInstallation from '../model/WordPressPluginInstallation.js';
import WordPressPairingToken from '../model/WordPressPairingToken.js';
import WordPressConnection from '../model/WordPressConnection.js';
import SeoProject from '../../app_user/model/SeoProject.js';
import wordPressPluginService from '../service/wordPressPluginService.js';
import { issuesDeps } from '../service/pluginIssuesService.js';
import { LoggerUtil } from '../../../utils/LoggerUtil.js';

/**
 * GET /api/wordpress/plugin/issues (and the pairing 400) through the REAL plugin router on a local Express app: real
 * pluginAuth, real rate limiter, real validator and controller. Mocked: the models pluginAuth/pairing read, the issue data
 * access (issuesDeps: a fake seo_page_issues collection that applies the filter), and recordHeartbeat. No database, no network.
 */

const PROJECT = '64b00000000000000000000a';
const OTHER_PROJECT = '64b00000000000000000000b';
const sha = (v) => crypto.createHash('sha256').update(v).digest('hex');

// Plugin installations by plugin_id; each test uses its own id so the per-plugin rate limiter never carries over.
const installations = new Map();
function addInstallation(pluginId, { status = 'active', projectId = PROJECT } = {}) {
  const secret = `secret-${pluginId}`;
  installations.set(pluginId, { _id: `inst-${pluginId}`, plugin_id: pluginId, project_id: projectId, status, credential_hash: sha(secret) });
  return { 'X-Odito-Plugin-Id': pluginId, 'X-Odito-Plugin-Secret': secret };
}
let nextId = 0;
const freshPlugin = (opts) => addInstallation(`plugin-${++nextId}`, opts);

const PROJECTS = {
  [PROJECT]: { _id: PROJECT, project_name: 'Example Co', main_url: 'https://example.com', last_scraped_at: new Date('2026-12-18T09:30:00Z') },
};

// Stored the way the crawler stored them: trailing slashes, internal fields, mixed statuses.
const ISSUE_DOCS = [
  { projectId: PROJECT, page_url: 'https://example.com/services/', issue_code: 'title_too_long', severity: 'medium', category: 'Meta', status: 'open',
    issue_message: 'Title is too long: <b>Best Services</b> in Town \u202Eevil', data_path: 'title', dedup_key: 'dk1', seo_jobId: 'job1',
    before_snapshot: { type: 'title' }, context: { detected_length: 80 }, detected_value: 'Best Services', expected_value: '< 60' },
  { projectId: PROJECT, page_url: 'https://example.com/services/', issue_code: 'images_missing_alt_text', severity: 'high', category: 'Images', status: 'open',
    issue_message: 'Image missing alt text: https://example.com/a.png', data_path: 'images.https://example.com/a.png.alt', dedup_key: 'dk2' },
  { projectId: PROJECT, page_url: 'https://example.com/services/', issue_code: 'images_missing_alt_text', severity: 'high', category: 'Images', status: 'open',
    issue_message: 'Image missing alt text: https://example.com/b.png', data_path: 'images.https://example.com/b.png.alt', dedup_key: 'dk3' },
  { projectId: PROJECT, page_url: 'https://example.com/services/', issue_code: 'meta_description_missing', severity: 'low', category: 'Meta', status: 'resolved',
    issue_message: 'Meta description missing' },
  { projectId: PROJECT, page_url: 'https://example.com/services/', issue_code: 'h1_missing', severity: 'high', category: 'Content', status: 'excluded',
    issue_message: 'H1 missing' },
  { projectId: PROJECT, page_url: 'https://example.com/services/', issue_code: 'color_contrast', severity: 'high', category: 'Accessibility', status: 'open',
    issue_message: 'Low contrast' },
  { projectId: PROJECT, page_url: 'https://example.com/about', issue_code: 'canonical_missing', severity: 'info', category: 'Technical', status: 'reopened',
    issue_message: 'Canonical missing', recommendation: 'Add a <link rel="canonical"> to the page' },
  { projectId: OTHER_PROJECT, page_url: 'https://example.com/services/', issue_code: 'title_missing', severity: 'high', category: 'Meta', status: 'open',
    issue_message: 'Not this project' },
];

const SITE_SUMMARY = {
  issues: [
    { issue_code: 'title_too_long', data_path: 'title', title: 'Title Too Long', issue_message: 'Title is <i>too</i> long', severity: 'medium',
      category: 'Meta', pages_affected: 25, total_occurrences: 25, impact_percentage: 50, difficulty: 'easy', ai_confidence: 70,
      page_urls: Array.from({ length: 25 }, (_, i) => `https://example.com/p${i}/`) },
    { issue_code: 'images_missing_alt_text', data_path: null, title: 'Images Missing Alt Text', issue_message: 'Image missing alt text: x',
      severity: 'high', category: 'Images', pages_affected: 3, total_occurrences: 9, impact_percentage: 6, difficulty: 'easy', ai_confidence: 90,
      page_urls: ['https://example.com/services/'] },
    { issue_code: 'word_count_low', data_path: null, title: 'Thin content', issue_message: 'Thin', severity: 'info', category: 'Content',
      pages_affected: 7, total_occurrences: 7, difficulty: 'hard', page_urls: [] },
  ],
  summary: { total_issue_types: 3 },
  rulesNotice: null,
};

const INTERNAL_FIELDS = ['dedup_key', 'seo_jobId', 'data_path', 'before_snapshot', 'context', 'detected_value', 'expected_value', 'projectId', 'ai_confidence', 'status', '_id'];

function keysDeep(value, out = new Set()) {
  if (Array.isArray(value)) value.forEach((v) => keysDeep(v, out));
  else if (value && typeof value === 'object') for (const [k, v] of Object.entries(value)) { out.add(k); keysDeep(v, out); }
  return out;
}

function matches(doc, filter) {
  return Object.entries(filter).every(([key, cond]) => {
    const value = doc[key];
    if (cond && typeof cond === 'object' && !(cond instanceof Date) && !cond._bsontype) {
      if (cond.$in) return cond.$in.map(String).includes(String(value));
      if ('$ne' in cond) return value !== cond.$ne;
      return false;
    }
    return String(value) === String(cond);
  });
}

let server; let base; let lastFilter; let heartbeats; let pairTokenClaims;
before(async () => {
  const app = express();
  app.use(express.json());
  app.use('/api/wordpress/plugin', wordPressPluginRoutes);
  await new Promise((r) => { server = app.listen(0, '127.0.0.1', r); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

beforeEach(() => {
  lastFilter = null; heartbeats = []; pairTokenClaims = 0;
  mock.method(WordPressPluginInstallation, 'findOne', async ({ plugin_id: id }) => installations.get(id) || null);
  mock.method(issuesDeps, 'loadProject', async (id) => PROJECTS[String(id)] || null);
  mock.method(issuesDeps, 'loadConnection', async () => null);
  mock.method(issuesDeps, 'fixableCodes', async () => new Set(['images_missing_alt_text', 'title_too_long']));
  mock.method(issuesDeps, 'getOnPageIssues', async () => structuredClone(SITE_SUMMARY));
  mock.method(issuesDeps, 'issuesCollection', () => ({
    find(filter) {
      lastFilter = filter;
      const rows = ISSUE_DOCS.filter((d) => matches(d, filter)).map((d) => ({ ...d }));
      return { limit() { return this; }, toArray: async () => rows };
    },
  }));
  mock.method(wordPressPluginService, 'recordHeartbeat', async (inst) => { heartbeats.push(inst.plugin_id); });
  for (const m of ['security', 'service', 'debug', 'warn', 'info']) mock.method(LoggerUtil, m, () => {});
});
afterEach(() => mock.restoreAll());

async function get(path, headers = {}) {
  const res = await fetch(`${base}/api/wordpress/plugin${path}`, { headers });
  return { status: res.status, body: await res.json().catch(() => null), headers: res.headers };
}

describe('GET /issues: authentication', () => {
  test('401 UNAUTHORIZED_PLUGIN without credentials', async () => {
    const res = await get('/issues');
    assert.equal(res.status, 401);
    assert.match(JSON.stringify(res.body), /UNAUTHORIZED_PLUGIN/);
  });

  test('401 with a wrong secret', async () => {
    const headers = freshPlugin();
    const res = await get('/issues', { ...headers, 'X-Odito-Plugin-Secret': 'wrong' });
    assert.equal(res.status, 401);
  });

  test('401 for a revoked installation', async () => {
    const res = await get('/issues', freshPlugin({ status: 'revoked' }));
    assert.equal(res.status, 401);
    assert.match(JSON.stringify(res.body), /revoked/);
  });
});

describe('GET /issues: site-wide summary', () => {
  test('200 with the stable shape, sorted by severity, at most 20 page_urls per issue', async () => {
    const headers = freshPlugin();
    const res = await get('/issues', headers);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    const b = res.body;
    assert.equal(b.ok, true);
    assert.deepEqual(b.project, { name: 'Example Co', main_url: 'https://example.com' });
    assert.equal(b.last_audit_at, '2026-12-18T09:30:00.000Z');
    assert.deepEqual(b.counts, { high: 1, medium: 1, low: 0, info: 1, total: 3 });
    assert.deepEqual(b.issues.map((i) => i.issue_code), ['images_missing_alt_text', 'title_too_long', 'word_count_low']);
    const title = b.issues[1];
    assert.deepEqual(Object.keys(title).sort(), ['ai_fixable', 'category', 'difficulty', 'issue_code', 'page_count', 'page_urls', 'recommendation', 'severity', 'title']);
    assert.deepEqual(b.issues.map((i) => i.ai_fixable), [true, true, false]);
    assert.equal(title.page_count, 25);
    assert.equal(title.page_urls.length, 20);
    assert.equal(title.recommendation, null);
    assert.equal(b.page, undefined);
    assert.deepEqual(heartbeats, [headers['X-Odito-Plugin-Id']], 'last_seen_at recorded');
  });

  test('?severity filters the list but not the counts', async () => {
    const res = await get('/issues?severity=high', freshPlugin());
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.issues.map((i) => i.issue_code), ['images_missing_alt_text']);
    assert.equal(res.body.counts.total, 3);
  });

  test('the project always comes from the installation', async () => {
    const calls = [];
    mock.method(issuesDeps, 'getOnPageIssues', async (id) => { calls.push(id); return structuredClone(SITE_SUMMARY); });
    await get(`/issues?projectId=${OTHER_PROJECT}`, freshPlugin()); // refused: unknown query key
    const res = await get('/issues', freshPlugin());
    assert.equal(res.status, 200);
    assert.deepEqual(calls, [PROJECT]);
  });
});

describe('GET /issues?url=: one page', () => {
  test('a permalink without the trailing slash, over http and with www, still finds the crawled page', async () => {
    for (const url of ['https://example.com/services', 'http://www.example.com/services', 'https://example.com/services/#x']) {
      const res = await get(`/issues?url=${encodeURIComponent(url)}`, freshPlugin());
      assert.equal(res.status, 200, url);
      assert.deepEqual(res.body.page, { url, audited_url: 'https://example.com/services/' }, url);
      assert.deepEqual(res.body.issues.map((i) => i.issue_code), ['images_missing_alt_text', 'title_too_long'], url);
    }
    assert.equal(String(lastFilter.projectId), PROJECT);
  });

  test('only open/reopened, never resolved, excluded or Accessibility; per-image findings grouped', async () => {
    const res = await get(`/issues?url=${encodeURIComponent('https://example.com/services/')}`, freshPlugin());
    const codes = res.body.issues.map((i) => i.issue_code);
    assert.ok(!codes.includes('meta_description_missing'), 'resolved excluded');
    assert.ok(!codes.includes('h1_missing'), 'excluded excluded');
    assert.ok(!codes.includes('color_contrast'), 'Accessibility excluded');
    assert.deepEqual(lastFilter.status, { $in: ['open', 'reopened'] });
    const images = res.body.issues.find((i) => i.issue_code === 'images_missing_alt_text');
    assert.equal(images.occurrences, 2);
    assert.equal(images.title, 'Images Missing Alt Text');
    assert.deepEqual(res.body.counts, { high: 1, medium: 1, low: 0, info: 0, total: 2 });
  });

  test('a reopened issue is returned, and its recommendation is plain text', async () => {
    const res = await get(`/issues?url=${encodeURIComponent('https://www.example.com/about/')}`, freshPlugin());
    assert.equal(res.status, 200);
    assert.equal(res.body.issues.length, 1);
    assert.equal(res.body.issues[0].issue_code, 'canonical_missing');
    assert.equal(res.body.issues[0].recommendation, 'Add a to the page');
  });

  test('messages are plain text: no tags, no bidi-override characters', async () => {
    const res = await get(`/issues?url=${encodeURIComponent('https://example.com/services')}`, freshPlugin());
    const msg = res.body.issues.find((i) => i.issue_code === 'title_too_long').message;
    assert.equal(msg, 'Title is too long: Best Services in Town evil');
  });

  test('a page with no stored issues gives 200 and an empty list', async () => {
    const res = await get(`/issues?url=${encodeURIComponent('https://example.com/never-crawled')}`, freshPlugin());
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.issues, []);
    assert.equal(res.body.page.audited_url, null);
  });

  test('a URL on another domain (or another sub-domain) is 400 URL_NOT_IN_PROJECT', async () => {
    for (const url of ['https://evil.test/services', 'https://blog.example.com/services']) {
      const res = await get(`/issues?url=${encodeURIComponent(url)}`, freshPlugin());
      assert.equal(res.status, 400, url);
      assert.equal(res.body.code, 'URL_NOT_IN_PROJECT');
      assert.equal(res.body.ok, false);
    }
  });

  test('invalid queries are 400 INVALID_QUERY', async () => {
    for (const q of ['url=not-a-url', 'url=ftp%3A%2F%2Fexample.com%2Fa', 'severity=critical', 'foo=bar', 'url=https%3A%2F%2Fexample.com&url=https%3A%2F%2Fexample.com']) {
      const res = await get(`/issues?${q}`, freshPlugin());
      assert.equal(res.status, 400, q);
      assert.equal(res.body.code, 'INVALID_QUERY', q);
    }
  });
});

describe('GET /issues: output whitelist', () => {
  test('no internal field appears in either mode', async () => {
    for (const path of ['/issues', `/issues?url=${encodeURIComponent('https://example.com/services/')}`]) {
      const res = await get(path, freshPlugin());
      const keys = keysDeep(res.body);
      for (const f of INTERNAL_FIELDS) assert.ok(!keys.has(f), `${path} leaks ${f}`);
    }
  });
});

describe('GET /issues: errors', () => {
  test('a deleted project is 404 PROJECT_NOT_FOUND', async () => {
    const res = await get('/issues', freshPlugin({ projectId: OTHER_PROJECT }));
    assert.equal(res.status, 404);
    assert.equal(res.body.code, 'PROJECT_NOT_FOUND');
  });

  test('an unexpected failure is a generic 500 without internals', async () => {
    mock.method(issuesDeps, 'getOnPageIssues', async () => { throw new Error('connection to 10.0.0.5:27017 lost'); });
    mock.method(console, 'error', () => {});
    const res = await get('/issues', freshPlugin());
    assert.equal(res.status, 500);
    assert.equal(res.body.code, 'INTERNAL_ERROR');
    assert.doesNotMatch(JSON.stringify(res.body), /10\.0\.0\.5/);
  });
});

describe('GET /issues: rate limit', () => {
  test('the 61st request in 10 minutes from one plugin is 429; another plugin is unaffected', async () => {
    const headers = freshPlugin();
    for (let i = 0; i < 60; i++) assert.equal((await get('/issues', headers)).status, 200, `request ${i + 1}`);
    const limited = await get('/issues', headers);
    assert.equal(limited.status, 429);
    assert.equal(limited.body.code, 'RATE_LIMITED');
    assert.equal((await get('/issues', freshPlugin())).status, 200);
  });
});

describe('POST /pair: site mismatch', () => {
  test('400 with code SITE_URL_MISMATCH, token not claimed', async () => {
    const chain = (v) => ({ select() { return this; }, lean: async () => v });
    mock.method(WordPressPairingToken, 'findOne', async () => ({ _id: 't', project_id: PROJECT, user_id: 'u', used_at: null, expires_at: new Date(Date.now() + 60_000) }));
    mock.method(WordPressPairingToken, 'updateOne', async () => ({}));
    mock.method(WordPressPairingToken, 'findOneAndUpdate', async () => { pairTokenClaims += 1; return null; });
    mock.method(SeoProject, 'findById', () => chain(PROJECTS[PROJECT]));
    mock.method(WordPressConnection, 'findOne', () => chain(null));
    const res = await fetch(`${base}/api/wordpress/plugin/pair`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: 't'.repeat(43), siteUrl: 'https://another-site.com' }),
    });
    const body = await res.json();
    assert.equal(res.status, 400);
    assert.equal(body.code, 'SITE_URL_MISMATCH');
    assert.equal(body.success, false);
    assert.equal(pairTokenClaims, 0);
  });
});
