import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import puppeteer from 'puppeteer';
import { attachSsrfGuard } from './browserSsrfGuard.js';
import { safeFetch } from '../modules/ai-investigation/net/ssrfGuard.js';
import { discoverBusinessFromUrl } from '../modules/external/service/businessDiscoveryService.js';
import { extractWebsiteBrandAssets } from '../services/brandAssetService.js';
import FastAccessibilityService from '../services/fastAccessibilityService.js';

const listen = (handler) => new Promise((resolve) => { const s = http.createServer(handler); s.listen(0, '127.0.0.1', () => resolve(s)); });
const close = (s) => { s.closeAllConnections(); s.close(); };
const chrome = [await puppeteer.executablePath().catch(() => null), 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'].find((p) => p && fs.existsSync(p));

test('public fetch endpoints never contact an internal address', async () => {
  let hits = 0;
  const server = await listen((req, res) => { hits += 1; res.setHeader('Content-Type', 'text/html'); res.end('<title>Internal admin</title>'); });
  const url = `http://127.0.0.1:${server.address().port}/`;
  try {
    assert.equal((await discoverBusinessFromUrl(url)).data.businessName, '');
    assert.equal((await extractWebsiteBrandAssets(url)).logoUrl, null);
    for (const target of [url, 'http://127.0.0.1/', 'http://localhost/', 'http://169.254.169.254/latest/meta-data/', 'file:///etc/passwd']) {
      const result = await new FastAccessibilityService().runAudit(target);
      assert.deepEqual([result.success, result.error], [false, 'invalid_domain'], target);
    }
    assert.equal(hits, 0);
  } finally { close(server); }
});

test('safeFetch passes caller headers through', async () => {
  let sent;
  await safeFetch('http://93.184.216.34/', { headers: { 'User-Agent': 'X' }, transport: async (_t, o) => { sent = o.headers; return { status: 200, headers: {}, redirectTo: null, body: '' }; } });
  assert.equal(sent['User-Agent'], 'X');
});

describe('browserSsrfGuard in real Chrome', { skip: !chrome }, () => {
  let browser; let site; let internal; let internalHits = 0; let allowedOrigin;
  before(async () => {
    internal = await listen((req, res) => { internalHits += 1; res.setHeader('Access-Control-Allow-Origin', '*'); res.end('secret'); });
    const bad = `http://127.0.0.1:${internal.address().port}`;
    site = await listen((req, res) => {
      if (req.url === '/redirect') { res.writeHead(302, { Location: `${bad}/meta` }); return res.end(); }
      res.setHeader('Content-Type', 'text/html');
      return res.end(`<h1>ok</h1><iframe src="${bad}/frame"></iframe><script src="${bad}/s.js"></script><script>window.ws=typeof WebSocket; window.done=fetch('${bad}/x').then(()=>'leak',()=>'blocked'); window.open('${bad}/popup')</script>`);
    });
    allowedOrigin = `http://127.0.0.1:${site.address().port}`;
    browser = await puppeteer.launch({ headless: true, executablePath: chrome, args: ['--disable-gpu'] });
  });
  after(async () => { await browser?.close(); close(site); close(internal); });
  const guard = async (url) => { if (new URL(url).origin !== allowedOrigin) throw new Error('blocked'); };

  test('page loads, while frames, scripts, fetches and pop-ups to a blocked host do not', async () => {
    const page = await browser.newPage();
    const g = await attachSsrfGuard(page, { guard, isBlockedAddress: () => false });
    await page.goto(`${allowedOrigin}/`, { waitUntil: 'domcontentloaded' });
    assert.equal(await page.evaluate(() => window.done), 'blocked');
    assert.equal(await page.evaluate(() => window.ws), 'undefined');
    assert.equal(await page.evaluate(() => document.querySelector('h1').textContent), 'ok');
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(internalHits, 0); g.assertClean(); await page.close();
  });

  test('a redirect to a blocked host is refused', async () => {
    const page = await browser.newPage();
    await attachSsrfGuard(page, { guard, isBlockedAddress: () => false });
    await assert.rejects(page.goto(`${allowedOrigin}/redirect`));
    assert.equal(internalHits, 0); await page.close();
  });

  test('DNS rebinding: an internal address actually connected to fails assertClean', async () => {
    const page = await browser.newPage();
    const g = await attachSsrfGuard(page, { guard });
    await page.goto(`${allowedOrigin}/`, { waitUntil: 'domcontentloaded' });
    assert.throws(() => g.assertClean(), /non-public/); await page.close();
  });
});
