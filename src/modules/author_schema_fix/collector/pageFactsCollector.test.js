import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { collectPageFacts, mergeFacts, existingPersonIdFor, scopeOf, PageFactsError } from './pageFactsCollector.js';
import { fetchPageStructure, PageStructureError } from './pageStructureClient.js';
import { gravatarExists, resetAvatarCache } from './avatarCheck.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const FIX = path.resolve(here, '../../../../../test-fixtures/author-schema-fix');
const load = (f) => JSON.parse(fs.readFileSync(path.join(FIX, f), 'utf8'));
const wordpress = load('naxonify-technical-seo.page-facts.json');
const rendered = load('naxonify-technical-seo.rendered.json');

const fakeBridge = (over = {}) => ({
  getBridgeStatus: async () => ({ installed: true, pageFactsSupported: true, ...over }),
  readPageFacts: async () => wordpress,
});

test('naxonify: author Person id is the Article author reference, never the site node', () => {
  const id = existingPersonIdFor(wordpress.authors[0], rendered.graph, 1);
  assert.equal(id, 'https://naxonify.com/author/admin/');
  assert.notEqual(id, 'https://naxonify.com/#person');
});

test('collectPageFacts merges WordPress facts, live signals, archive check and gravatar', async () => {
  const calls = [];
  const facts = await collectPageFacts({ connection: {}, postId: 335 }, {
    bridge: fakeBridge(),
    pageStructure: async (req) => { calls.push(req); return rendered; },
    avatar: async () => true,
  });
  assert.deepEqual(calls, [{ url: 'https://naxonify.com/technical-seo/', checkUrls: ['https://naxonify.com/author/admin/'], bypassCache: true }]);
  assert.equal(facts.scope.supported, true);
  assert.equal(facts.authors[0].archive.indexable, false);
  assert.equal(facts.authors[0].avatar.gravatar_exists, true);
  assert.equal(facts.authors[0].existing_person_id, 'https://naxonify.com/author/admin/');
  assert.equal(facts.post.date_gmt, '2026-12-09 06:10:22');
  assert.equal(facts.post.gmt_offset, -5);
  assert.match(facts.post.meta_description_rendered, /^Technical SEO made simple/);
  assert.deepEqual(facts.rendered.signals.schema.page_level_types, ['BlogPosting', 'Organization', 'WebPage', 'WebSite']);
  // No author email anywhere in the document.
  assert.doesNotMatch(JSON.stringify(facts), /"email"|@naxonify\.com/);
});

test('old or missing Bridge is a clear error, not a guess', async () => {
  await assert.rejects(collectPageFacts({ connection: {}, postId: 1 }, { bridge: fakeBridge({ installed: false }) }),
    (e) => e instanceof PageFactsError && e.code === 'BRIDGE_NOT_INSTALLED');
  await assert.rejects(collectPageFacts({ connection: {}, postId: 1 }, { bridge: fakeBridge({ pageFactsSupported: false }) }),
    (e) => e.code === 'BRIDGE_TOO_OLD');
});

test('unpublished posts are refused before any page fetch', async () => {
  const bridge = { ...fakeBridge(), readPageFacts: async () => ({ ...wordpress, page: { ...wordpress.page, post_status: 'draft' } }) };
  await assert.rejects(collectPageFacts({ connection: {}, postId: 1 }, { bridge, pageStructure: async () => assert.fail('fetched') }),
    (e) => e.code === 'NOT_PUBLISHED');
});

test('v1 scope: AIOSEO / Elementor are out of scope with reasons', () => {
  assert.deepEqual(scopeOf({ seo_plugin: 'aioseo', builder: 'elementor' }), { supported: false, reasons: ['seo_plugin:aioseo', 'builder:elementor'] });
  assert.deepEqual(scopeOf({ seo_plugin: 'none', builder: 'divi' }), { supported: true, reasons: [] });
});

test('mergeFacts: no archive check -> archive null; non-gravatar avatar -> exists null', () => {
  const wp = { ...wordpress, authors: [{ ...wordpress.authors[0], avatar: { source: 'local', url: 'https://x/a.jpg', width: 400, height: 400, gravatar_hash: null } }] };
  const f = mergeFacts({ wordpress: wp, rendered: { ...rendered, checks: [] } });
  assert.equal(f.authors[0].archive, null);
  assert.equal(f.authors[0].avatar.gravatar_exists, null);
});

test('pageStructureClient: refuses private URLs and reports worker errors', async () => {
  await assert.rejects(fetchPageStructure({ url: 'http://127.0.0.1/p' }, { workerUrl: 'http://w', post: async () => assert.fail() }),
    (e) => e instanceof PageStructureError && e.code === 'URL_NOT_PUBLIC');
  await assert.rejects(fetchPageStructure({ url: 'https://example.com/p' }, { workerUrl: 'http://w', post: async () => ({ data: { success: false, error: 'http_error', message: 'HTTP 404' } }) }),
    (e) => e.code === 'http_error');
  const sent = [];
  await fetchPageStructure({ url: 'https://example.com/p', checkUrls: ['https://example.com/a', 'http://10.0.0.1/x'] },
    { workerUrl: 'http://w', post: async (u, body) => { sent.push(body); return { data: { success: true, data: {} } }; } });
  assert.deepEqual(sent[0].check_urls, ['https://example.com/a']);
});

test('avatarCheck: 200 / 404 / error, cached; bad hash never requested', async () => {
  resetAvatarCache();
  let n = 0;
  const head = async (url) => { n++; return { status: url.includes('aaaaaaaa') ? 200 : 404 }; };
  assert.equal(await gravatarExists('a'.repeat(32), { head }), true);
  assert.equal(await gravatarExists('a'.repeat(32), { head }), true);
  assert.equal(n, 1);
  assert.equal(await gravatarExists('b'.repeat(64), { head }), false);
  assert.equal(await gravatarExists('not-a-hash', { head }), null);
  assert.equal(await gravatarExists('c'.repeat(32), { head: async () => { throw new Error('down'); } }), null);
  assert.equal(n, 2);
});

test('no edit rights (403) or a revoked login (401) asks the user to reconnect', async () => {
  const denied = Object.assign(new Error('You do not have permission to edit this post.'), { code: 'PERMISSION_DENIED' });
  const bridge = { ...fakeBridge(), readPageFacts: async () => { throw denied; } };
  await assert.rejects(collectPageFacts({ connection: {}, postId: 1 }, { bridge }), (e) => e instanceof PageFactsError
    && e.code === 'RECONNECT_REQUIRED' && e.action === 'reconnect' && /Reconnect WordPress in Odito with an Administrator or Editor/.test(e.message));
  const revoked = Object.assign(new Error('bad'), { code: 'INVALID_CREDENTIALS' });
  await assert.rejects(collectPageFacts({ connection: {}, postId: 1 }, { bridge: { getBridgeStatus: async () => { throw revoked; } } }),
    (e) => e.code === 'RECONNECT_REQUIRED' && /Reconnect WordPress in Odito/.test(e.message));
  const other = Object.assign(new Error('x'), { code: 'UNKNOWN_ERROR' });
  await assert.rejects(collectPageFacts({ connection: {}, postId: 1 }, { bridge: { ...fakeBridge(), readPageFacts: async () => { throw other; } } }),
    (e) => e === other);
});

test('a reading without microdata/RDFa detection (outdated Python worker) is refused, never planned with a gap', () => {
  const old = { ...rendered, signals: { ...rendered.signals } };
  delete old.signals.inline_schema;
  assert.throws(() => mergeFacts({ wordpress, rendered: old }), (e) => e instanceof PageFactsError && e.code === 'ANALYZER_OUTDATED');
});
