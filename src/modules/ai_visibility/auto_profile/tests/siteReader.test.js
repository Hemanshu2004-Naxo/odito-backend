import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readSite, choosePages } from '../siteReader.js';
import { readPage } from '../pageText.js';
import { splitSpam } from '../spamCheck.js';
import { safeFetch } from '../../../../utils/ssrfGuard.js';

const long = 'We are a dental clinic in Houston and we help families every day. '.repeat(8);
const html = (body, head = '') => `<html lang="en"><head><title>Smile Clinic</title>${head}</head><body>${body}</body></html>`;
const HOME = html(`<p>${long}</p><a href="/about-us">About us</a><a href="/contact">Contact</a><a href="/services">Services</a><a href="/pricing">Pricing</a><a href="/locations">Locations</a><a href="/services/implants">Implants</a><a href="/blog/x">Post</a><a href="https://other.example/about">Other</a><a href="/cart">Cart</a><a href="/file.pdf">PDF about</a>`);
const LIMITS = { maxPages: 6, pageTimeoutMs: 300, siteTimeoutMs: 700, maxBytes: 100_000 };
const web = (map) => { const asked = []; return { asked, fetchPage: async (url, { signal }) => { asked.push(url); const r = map[new URL(url).pathname]; if (r === 'hang') return new Promise((_, rej) => { signal.addEventListener('abort', () => rej(new Error('aborted'))); }); if (!r) return { status: 404, body: '', finalUrl: url }; return { status: 200, body: r, finalUrl: url, ...(typeof r === 'object' ? r : {}) }; } }; };
const URL0 = 'https://smile.example/';

describe('reading a site', () => {
  test('home plus one page of each kind, at most six, same host only', async () => {
    const page = html(`<p>${long}</p>`);
    const w = web({ '/': HOME, '/about-us': page, '/contact': page, '/services': page, '/pricing': page, '/locations': page, '/services/implants': page });
    const r = await readSite(URL0, { fetchPage: w.fetchPage, limits: LIMITS });
    assert.equal(r.status, 'ok');
    assert.equal(w.asked.length, 6);
    assert.ok(w.asked.every((u) => u.startsWith(URL0)));
    assert.ok(!w.asked.some((u) => /blog|cart|pdf/.test(u)));
    assert.ok(choosePages(readPage(HOME, URL0), 5).includes('https://smile.example/contact'));
  });

  test('a page that hangs costs its own time limit, and the site limit ends everything', async () => {
    const w = web({ '/': HOME, '/about-us': 'hang', '/contact': html(`<p>${long}</p>`) });
    const t = Date.now();
    const r = await readSite(URL0, { fetchPage: w.fetchPage, limits: LIMITS });
    assert.equal(r.status, 'ok');
    assert.equal(r.pages.length, 2);
    assert.ok(Date.now() - t < 700);
  });

  test('a site that refuses us is "blocked" after ONE request and no browser attempt', async () => {
    for (const reply of [{ status: 403, body: 'Forbidden' }, { status: 429, body: '' }, { status: 200, body: html('<h1>Just a moment...</h1> Checking your browser') }]) {
      let asked = 0; let rendered = 0;
      const r = await readSite(URL0, { limits: LIMITS, fetchPage: async (u) => { asked += 1; return { finalUrl: u, ...reply }; }, render: async () => { rendered += 1; } }); // eslint-disable-line no-await-in-loop
      assert.deepEqual([r.status, asked, rendered], ['blocked', 1, 0]);
    }
  });

  test('an empty JavaScript page gets one browser attempt; without one it is "empty"', async () => {
    const shell = html('<div id="root"></div>');
    let rendered = 0;
    const r = await readSite(URL0, { limits: LIMITS, fetchPage: web({ '/': shell }).fetchPage, render: async (u) => { rendered += 1; return { html: HOME, finalUrl: u }; } });
    assert.deepEqual([r.status, r.rendered, rendered], ['ok', true, 1]);
    assert.equal((await readSite(URL0, { limits: LIMITS, fetchPage: web({ '/': shell }).fetchPage })).status, 'empty');
  });
});

describe('only public addresses', () => {
  const dns = (map) => async (host) => { if (!map[host]) throw Object.assign(new Error('x'), { code: 'ENOTFOUND' }); return map[host].map((address) => ({ address, family: address.includes(':') ? 6 : 4 })); };
  const read = (url, resolver, transport) => readSite(url, { limits: LIMITS, fetchPage: (u, o) => safeFetch(u, { ...o, resolver, transport }) });
  test('private, local, metadata and mixed DNS answers are refused before anything is sent', async () => {
    let sent = 0;
    const transport = async () => { sent += 1; return { status: 200, headers: {}, body: HOME }; };
    const names = { 'a.example': ['10.0.0.5'], 'b.example': ['169.254.169.254'], 'c.example': ['93.184.216.34', '127.0.0.1'], 'd.example': ['::ffff:192.168.1.1'], 'e.example': ['100.100.100.200'] };
    for (const url of ['http://127.0.0.1/', 'http://localhost/', 'http://169.254.169.254/latest/meta-data/', 'http://[::1]/', 'http://2130706433/', 'http://0x7f.1/', 'http://metadata.google.internal/', 'http://intra.local/', 'ftp://a.example/', 'file:///etc/passwd', 'http://user:pw@ok.example/', 'http://ok.example:8080/', ...Object.keys(names).map((h) => `https://${h}/`)]) {
      const r = await read(url, dns(names), transport); // eslint-disable-line no-await-in-loop
      assert.equal(r.status, 'not_allowed', url);
    }
    assert.equal(sent, 0);
  });

  test('a redirect to a private address is refused', async () => {
    const seen = [];
    const transport = async (t) => { seen.push(t.address); return { status: 302, headers: {}, redirectTo: 'http://inside.example/admin', body: '' }; };
    const r = await read('https://ok.example/', dns({ 'ok.example': ['93.184.216.34'], 'inside.example': ['192.168.0.1'] }), transport);
    assert.equal(r.status, 'not_allowed');
    assert.deepEqual(seen, ['93.184.216.34']);
  });

  test('the socket goes to the checked address even when DNS changes its answer, and a huge page is cut off', async (t) => {
    const server = http.createServer((_q, res) => { res.setHeader('content-type', 'text/html'); res.write('x'.repeat(200_000)); res.end(); });
    await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
    t.after(() => server.close());
    let asked = 0;
    const flip = async () => { asked += 1; return [{ address: asked === 1 ? '93.184.216.34' : '127.0.0.1', family: 4 }]; };
    let used = null;
    await read('http://flip.example/', flip, async (target) => { used = target.address; return { status: 200, headers: {}, body: html('x') }; });
    assert.equal(used, '93.184.216.34');
    assert.equal(asked, 1, 'resolved once per hop');
    const { __transportForTests: send } = await import('../../../../utils/ssrfGuard.js');
    await assert.rejects(send({ url: new URL(`http://127.0.0.1:${server.address().port}/`), address: '127.0.0.1', family: 4 }, { timeoutMs: 2_000, maxBytes: 100_000, headers: {}, method: 'GET' }), { code: 'TOO_LARGE' });
  });
});

describe('spam pages', () => {
  const page = (url, title, text) => ({ url, title, description: '', text });
  const spam = 'slot gacor judi online maxwin scatter togel slot gacor judi slot jackpot rtp slot gacor '.repeat(4);
  test('hacked treatment pages are left out, the rest stays', () => {
    const r = splitSpam([page('h', 'Eye Centre', long), page('lasik', 'Situs SLOT Gacor', spam), page('about', 'About', long)]);
    assert.deepEqual([r.clean.map((p) => p.url), r.spam, r.homeSpam], [['h', 'about'], ['lasik'], false]);
  });
  test('a real casino is not spam; a dentist whose home page is stuffed is', () => {
    assert.equal(splitSpam([page('h', 'Grand Casino Berlin', spam), page('p', 'Poker', spam)]).clean.length, 2);
    assert.equal(splitSpam([page('h', 'Smile Dental', long + spam)]).homeSpam, true);
  });
});
