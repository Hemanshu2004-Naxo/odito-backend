import { test } from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import { cleanUrl, inProperty, originOf } from '../service/propertyUrls.js';
import { nextQuotaDay, quotaDay } from '../service/propertyStore.js';
import { parseSearchConsoleExport } from '../service/exportFile.js';
import { collectSitemapUrls, parseSitemap } from '../service/sitemaps.js';
import { createGoogleClient, failureFor, searchWindow, SEARCH_PAGE_SIZE } from '../service/googleClient.js';
import { fixState } from '../service/readService.js';
import { getPageIndexingConfig } from '../config.js';

/** A small ZIP writer, so the reader is tested on real archives. */
export function zip(files, { method = 8 } = {}) {
  const locals = []; const central = []; let at = 0;
  for (const [name, text] of Object.entries(files)) {
    const raw = Buffer.from(text); const data = method === 8 ? zlib.deflateRawSync(raw) : raw; const n = Buffer.from(name);
    const l = Buffer.alloc(30); l.writeUInt32LE(0x04034b50, 0); l.writeUInt16LE(method, 8); l.writeUInt32LE(data.length, 18); l.writeUInt32LE(raw.length, 22); l.writeUInt16LE(n.length, 26);
    const c = Buffer.alloc(46); c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(method, 10); c.writeUInt32LE(data.length, 20); c.writeUInt32LE(raw.length, 24); c.writeUInt16LE(n.length, 28); c.writeUInt32LE(at, 42);
    locals.push(l, n, data); central.push(c, n); at += 30 + n.length + data.length;
  }
  const dir = Buffer.concat(central); const e = Buffer.alloc(22); const count = Object.keys(files).length;
  e.writeUInt32LE(0x06054b50, 0); e.writeUInt16LE(count, 8); e.writeUInt16LE(count, 10); e.writeUInt32LE(dir.length, 12); e.writeUInt32LE(at, 16);
  return Buffer.concat([...locals, dir, e]);
}
const code = (fn) => { try { fn(); } catch (e) { return e.code; } return null; };

test('URLs keep their query and trailing slash; only the fragment goes', () => {
  assert.equal(cleanUrl('https://Example.com/a/?x=1&y=2#top'), 'https://example.com/a/?x=1&y=2');
  assert.notEqual(cleanUrl('https://example.com/a'), cleanUrl('https://example.com/a/'));
  for (const bad of ['', 'mailto:a@b.c', 'javascript:alert(1)', '/relative', 'https://u:p@example.com/', null]) assert.equal(cleanUrl(bad), null);
});

test('only URLs inside the property', () => {
  assert.ok(inProperty('https://example.com/a', 'https://example.com/'));
  assert.ok(!inProperty('http://example.com/a', 'https://example.com/'));
  assert.ok(!inProperty('https://www.example.com/a', 'https://example.com/'));
  assert.ok(!inProperty('https://example.com/shop', 'https://example.com/blog/'));
  assert.ok(inProperty('http://shop.example.com/a', 'sc-domain:example.com'));
  assert.ok(!inProperty('https://notexample.com/', 'sc-domain:example.com'));
  assert.ok(!inProperty('https://example.com.evil.io/', 'sc-domain:example.com'));
  assert.equal(originOf('https://example.com/blog/', null), 'https://example.com');
  assert.equal(originOf('sc-domain:example.com', 'https://www.example.com/x'), 'https://www.example.com');
  assert.equal(originOf('sc-domain:example.com', 'https://other.com'), 'https://example.com');
});

test('the quota day is Pacific time, also when the clocks change', () => {
  assert.equal(quotaDay(new Date('2026-12-30T07:59:00Z')), '2026-12-29');
  assert.equal(quotaDay(new Date('2026-12-30T08:00:00Z')), '2026-12-30');
  assert.equal(nextQuotaDay(new Date('2026-12-30T08:00:00Z')).toISOString(), '2026-12-31T08:00:00.000Z');
  assert.equal(nextQuotaDay(new Date('2026-03-08T09:00:00Z')).toISOString(), '2026-03-09T07:00:00.000Z');
});

test('the daily limit cannot be raised above 1,900', () => {
  process.env.PAGE_INDEXING_DAILY_LIMIT = '5000';
  assert.equal(getPageIndexingConfig().dailyLimit, 1900);
  delete process.env.PAGE_INDEXING_DAILY_LIMIT;
});

test('a Search Console export: ZIP, stored ZIP, CSV, translated headers', () => {
  const files = { 'Chart.csv': 'Date,Affected pages\n2026-12-01,3\n', 'Table.csv': '\uFEFFURL,Last crawled\nhttps://example.com/a?x=1,2026-12-01\n"https://example.com/b,c",2026-12-02\nhttps://example.com/a?x=1,2026-12-01\n', 'Metadata.csv': 'Property,Value\nIssue,Not found (404)\n' };
  const want = { urls: ['https://example.com/a?x=1', 'https://example.com/b,c'], issue: 'Not found (404)' };
  assert.deepEqual(parseSearchConsoleExport(zip(files)), want);
  assert.deepEqual(parseSearchConsoleExport(zip(files, { method: 0 })), want);
  assert.deepEqual(parseSearchConsoleExport(Buffer.from(files['Table.csv'])), { ...want, issue: null });
  assert.deepEqual(parseSearchConsoleExport(Buffer.from('Adresse;Zuletzt gecrawlt\nhttps://example.com/a;1\nhttps://example.com/b;2\n')).urls.length, 2);
});

test('files that are not such an export are refused with a reason', () => {
  assert.equal(code(() => parseSearchConsoleExport(Buffer.alloc(0))), 'EMPTY_FILE');
  assert.equal(code(() => parseSearchConsoleExport(Buffer.from('Reason,Source,Validation,Pages\nNot found (404),Website,Not Started,177\n'))), 'NO_URLS');
  assert.equal(code(() => parseSearchConsoleExport(zip({ 'a.txt': 'hello' }))), 'NO_CSV');
  assert.equal(code(() => parseSearchConsoleExport(Buffer.concat([Buffer.from([0x50, 0x4b, 3, 4]), Buffer.alloc(60)]))), 'BAD_ZIP');
  assert.equal(code(() => parseSearchConsoleExport(Buffer.from([0x89, 0x50, 0, 0, 1, 2]))), 'NOT_CSV');
  assert.equal(code(() => parseSearchConsoleExport(zip({ 'bomb.csv': 'a'.repeat(21 * 1024 * 1024) }))), 'BAD_ZIP');
});

test('sitemaps: entities, CDATA, images left out, index told apart', () => {
  assert.deepEqual(parseSitemap('<urlset><url><loc> https://e.com/?a=1&amp;b=2 </loc><image:image><image:loc>https://e.com/i.jpg</image:loc></image:image></url><url><loc><![CDATA[https://e.com/c]]></loc></url></urlset>'), { index: false, urls: ['https://e.com/?a=1&b=2', 'https://e.com/c'] });
  assert.equal(parseSitemap('<sitemapindex><sitemap><loc>https://e.com/s1.xml</loc></sitemap></sitemapindex>').index, true);
  assert.equal(parseSitemap('<html></html>'), null);
});

test('sitemap indexes are followed once, gzip is read, a broken child is reported', async () => {
  const pages = {
    'https://e.com/robots.txt': 'User-agent: *\nSitemap: https://e.com/index.xml\n',
    'https://e.com/index.xml': '<sitemapindex><sitemap><loc>https://e.com/a.xml.gz</loc></sitemap><sitemap><loc>https://e.com/index.xml</loc></sitemap><sitemap><loc>https://e.com/gone.xml</loc></sitemap></sitemapindex>',
    'https://e.com/a.xml.gz': zlib.gzipSync('<urlset><url><loc>https://e.com/p1</loc></url></urlset>'),
  };
  const asked = [];
  const r = await collectSitemapUrls({ origin: 'https://e.com', maxSitemaps: 50, maxUrls: 100, fetchImpl: async (u) => { asked.push(u); return u in pages ? { status: 200, body: Buffer.from(pages[u]) } : { status: 404, body: '' }; } });
  assert.deepEqual([...r.urls], ['https://e.com/p1']);
  assert.equal(r.read, 2);
  assert.equal(r.failed.length, 1);
  assert.match(r.failed[0], /gone\.xml/);
  assert.equal(asked.filter((u) => u.endsWith('index.xml') && !u.includes('sitemap')).length, 1);
});

test('what a Google error means', () => {
  const err = (reason, status) => ({ error: { message: 'm', status, errors: [{ reason }] } });
  assert.equal(failureFor(401, {}).kind, 'auth');
  assert.equal(failureFor(429, {}).kind, 'rate');
  assert.equal(failureFor(403, err('quotaExceeded')).kind, 'rate');
  assert.equal(failureFor(403, err('insufficientPermissions')).kind, 'auth');
  assert.equal(failureFor(403, err('forbidden')).kind, 'blocked');
  assert.equal(failureFor(503, null).kind, 'transient');
  assert.equal(failureFor(400, err('badRequest')).kind, 'request');
});

test('the inspection request is exactly what Google documents, and a revoked grant asks to reconnect', async () => {
  const sent = [];
  const opts = { load: async () => ({}), getToken: async () => 'secret-token', http: async (c) => { sent.push(c); return { status: 200, data: { inspectionResult: { indexStatusResult: { verdict: 'PASS' } } } }; } };
  await createGoogleClient({ siteUrl: 'sc-domain:e.com' }, opts).inspect('https://e.com/a');
  assert.equal(sent[0].url, 'https://searchconsole.googleapis.com/v1/urlInspection/index:inspect');
  assert.deepEqual(sent[0].data, { inspectionUrl: 'https://e.com/a', siteUrl: 'sc-domain:e.com', languageCode: 'en-US' });
  const kindOf = (getToken) => createGoogleClient({ siteUrl: 'x' }, { ...opts, getToken }).inspect('u').then(() => null, (e) => { assert.ok(!/secret/.test(e.message)); return e.kind; });
  assert.equal(await kindOf(async () => { throw Object.assign(new Error('x'), { cause: new Error('Google token refresh failed: invalid_grant') }); }), 'auth');
  assert.equal(await kindOf(async () => { throw Object.assign(new Error('x'), { cause: new Error('getaddrinfo ENOTFOUND') }); }), 'transient');
});

test('Search Analytics is read page by page for 16 months', async () => {
  const starts = [];
  const full = Array.from({ length: SEARCH_PAGE_SIZE }, (_, i) => ({ keys: [`https://e.com/${i}`] }));
  const google = createGoogleClient({ siteUrl: 'https://e.com/' }, { load: async () => ({}), getToken: async () => 't', http: async (c) => { starts.push(c.data.startRow); return { status: 200, data: { rows: starts.length === 1 ? full : [{ keys: ['https://e.com/last'] }] } }; } });
  let n = 0;
  for await (const rows of google.searchPages()) n += rows.length;
  assert.equal(n, SEARCH_PAGE_SIZE + 1);
  assert.deepEqual(starts, [0, SEARCH_PAGE_SIZE]);
  assert.deepEqual(searchWindow(new Date('2026-12-30T10:00:00Z')), { startDate: '2025-08-28', endDate: '2026-12-30' });
});

test('a fixed page waits until Google crawls it after the fix', () => {
  const fixed = new Date('2026-12-10');
  assert.equal(fixState({ fixed_at: null }), null);
  assert.equal(fixState({ fixed_at: fixed, last_crawl_time: null }), 'waiting');
  assert.equal(fixState({ fixed_at: fixed, last_crawl_time: new Date('2026-12-09') }), 'waiting');
  assert.equal(fixState({ fixed_at: fixed, last_crawl_time: new Date('2026-12-11') }), 'recrawled');
});
