import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { launchUntrustedBrowser } from './launchUntrustedBrowser.js';
import { attachSsrfGuard } from './browserSsrfGuard.js';
import { resolveChromePath } from '../modules/pdf/render/chromePath.js';

const chrome = resolveChromePath();
const servers = [];
const serve = async (handler) => {
  const s = http.createServer(handler); servers.push(s);
  await new Promise((r) => s.listen(0, r));
  return `http://localhost:${s.address().port}`;
};
after(() => servers.forEach((s) => { s.closeAllConnections(); s.close(); }));

test('a page cannot use prefetch/prerender hints to reach a blocked address', { skip: !chrome }, async () => {
  const hits = [];
  const internal = await serve((req, res) => { hits.push(req.url); res.end('secret'); });
  const rules = (p) => JSON.stringify({ prefetch: [{ urls: [`${internal}/${p}`], eagerness: 'immediate' }] });
  const site = await serve((req, res) => {
    if (req.url !== '/' && req.url !== '/favicon.ico' && req.url !== '/rules.json') hits.push(req.url);
    if (req.url === '/rules.json') { res.setHeader('content-type', 'application/speculationrules+json'); return res.end(rules('from-header')); }
    res.setHeader('Speculation-Rules', `"/rules.json", "${internal}/rules-file"`);
    res.setHeader('content-type', 'text/html');
    return res.end(`<head><link rel="icon" href="${internal}/icon"><link rel="prefetch" href="${internal}/link"></head><body>
      <script type="speculationrules">${rules('inline')}</script>
      <script type="speculationrules">{"prerender":[{"urls":["/prerendered"],"eagerness":"immediate"}]}</script>
      <script>const s=document.createElement('script');s.type='speculationrules';s.textContent=${JSON.stringify(rules('from-js'))};document.body.append(s);</script></body>`);
  });

  let profile;
  const { default: puppeteer } = await import('puppeteer');
  const browser = await launchUntrustedBrowser(
    { headless: true, executablePath: chrome, args: ['--disable-gpu'] },
    { launch: (o) => { profile = o.userDataDir; return puppeteer.launch(o); } }
  );
  try {
    const context = await browser.createBrowserContext();
    const page = await context.newPage();
    await attachSsrfGuard(page, {
      guard: async (u) => { if (!u.startsWith(`${site}/`) || u.includes('prerendered')) throw new Error('blocked'); },
      isBlockedAddress: () => false,
    });
    await page.goto(`${site}/`);
    await new Promise((r) => { setTimeout(r, 2500); });
  } finally { await browser.close(); }
  assert.deepEqual(hits, []);

  for (let i = 0; i < 30 && fs.existsSync(profile); i += 1) await new Promise((r) => { setTimeout(r, 200); });
  assert.equal(fs.existsSync(profile), false, 'the temporary profile is removed');
});

test('a failed launch removes the temporary profile and keeps the original error', async () => {
  let profile;
  await assert.rejects(launchUntrustedBrowser({}, { launch: async (o) => { profile = o.userDataDir; throw new Error('no chrome'); } }), /no chrome/);
  assert.equal(fs.existsSync(profile), false);
});
