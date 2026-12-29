/**
 * The security list of the page reader (REPORT.md section 8), one test per line. Real sockets and, for the browser fallback, a real Chrome.
 * "Public" sites are local servers: only the name lookup is scripted, the address rules are the real ones unless a test says otherwise.
 */
import { describe, test, after } from 'node:test';
import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import http from 'node:http';
import zlib from 'node:zlib';
import { readSite, renderWithBrowser } from '../siteReader.js';
import { safeFetch, isBlockedIp, resolveSafeTarget, __transportForTests as realTransport } from '../../../../utils/ssrfGuard.js';
import { createPinnedProxy } from '../../../../utils/pinnedProxy.js';
import { createPdfBrowserService } from '../../../pdf/render/pdfBrowserService.js';
import { resolveChromePath } from '../../../pdf/render/chromePath.js';

const PUBLIC = '93.184.216.34';
const TEXT = 'We are a dental clinic in Houston and we help families every day. '.repeat(8);
const LIMITS = { maxPages: 6, pageTimeoutMs: 700, siteTimeoutMs: 2_000, maxBytes: 100_000 };
const servers = [];
const serve = (handler) => new Promise((resolve) => {
  const s = http.createServer(handler); const seen = { connections: 0, hits: [] };
  s.on('connection', () => { seen.connections += 1; }); s.on('request', (q) => seen.hits.push(q.url)); s.on('upgrade', (q, k) => { seen.hits.push(`WS ${q.url}`); k.destroy(); });
  s.listen(0, '127.0.0.1', () => { servers.push(s); resolve({ port: s.address().port, seen, s }); });
});
after(() => servers.forEach((s) => { s.closeAllConnections(); s.close(); }));
const html = (res, body) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end(`<html><body>${body}</body></html>`); };
const names = (map) => async (host) => { const a = typeof map[host] === 'function' ? map[host]() : map[host]; if (!a) throw Object.assign(new Error('x'), { code: 'ENOTFOUND' }); return [a].flat().map((address) => ({ address, family: address.includes(':') ? 6 : 4 })); };
/** The checked public address leads to a local server; anything else would really be dialled. */
const via = (port, dialled = []) => (target, o) => { dialled.push(target.address); const url = new URL(target.url); url.port = String(port); return realTransport({ url, address: target.address === PUBLIC ? '127.0.0.1' : target.address, family: 4 }, o).then((r) => r); };
const read = (url, { resolver, transport, limits = LIMITS }) => readSite(url, { limits, fetchPage: (u, o) => safeFetch(u, { ...o, resolver, transport }) });

describe('addresses', () => {
  test('private, local and reserved IPv4', () => {
    for (const ip of ['0.0.0.0', '10.0.0.1', '100.64.0.1', '127.0.0.1', '127.255.255.254', '172.16.0.1', '172.31.255.255', '192.168.1.1', '198.18.0.1', '224.0.0.1', '255.255.255.255']) assert.equal(isBlockedIp(ip), true, ip);
    for (const ip of [PUBLIC, '8.8.8.8', '172.32.0.1', '100.128.0.1', '168.63.129.17']) assert.equal(isBlockedIp(ip), false, ip);
  });
  test('cloud metadata: AWS, Google and Azure, Alibaba, AWS over IPv6, Azure platform', () => {
    for (const ip of ['169.254.169.254', '169.254.170.2', '100.100.100.200', 'fd00:ec2::254', '168.63.129.16', '::ffff:169.254.169.254']) assert.equal(isBlockedIp(ip), true, ip);
  });
  test('IPv6: local, private, link-local, multicast, and every form that hides an IPv4 address', () => {
    for (const ip of ['::', '::1', 'fc00::1', 'fd12::1', 'fe80::1', 'fec0::1', 'ff02::1', '::127.0.0.1', '::ffff:10.0.0.1', '::ffff:7f00:1', '::ffff:0:127.0.0.1', '64:ff9b::10.0.0.1', '64:ff9b:1::8.8.8.8', '64:ff9b:1::10.0.0.1', '2002:7f00:1::', '2001:0:1::1', '2001:db8::1', '2001:20::1', '3fff::1', '100::1', '5f00::1', '4000::1']) assert.equal(isBlockedIp(ip), true, ip);
    for (const ip of ['2606:4700:4700::1111', '2001:4860:4860::8888', '2a00:1450:4001:81b::200e', '64:ff9b::8.8.8.8', '::ffff:8.8.8.8', '3ffe::1']) assert.equal(isBlockedIp(ip), false, ip);
  });
  test('the reader refuses them as an address or behind a name, and sends nothing', async () => {
    let sent = 0; const transport = async () => { sent += 1; return { status: 200, headers: {}, body: TEXT }; };
    const resolver = names({ 'v4.example': '10.0.0.5', 'v6.example': 'fd00::5', 'meta.example': '169.254.169.254', 'meta6.example': 'fd00:ec2::254', 'both.example': [PUBLIC, '::1'] });
    for (const u of ['http://127.0.0.1/', 'http://[::1]/', 'http://[fd00:ec2::254]/', 'http://[::ffff:0:7f00:1]/', 'http://169.254.169.254/', 'http://localhost./', 'http://v4.example/', 'http://v6.example/', 'http://meta.example/', 'http://meta6.example/', 'http://both.example/']) assert.equal((await read(u, { resolver, transport })).status, 'not_allowed', u); // eslint-disable-line no-await-in-loop
    assert.equal(sent, 0);
  });
});

describe('a real server that misbehaves', () => {
  test('redirects to private, metadata and IPv6 addresses are refused: the inner server gets no connection', async () => {
    const inner = await serve((_q, r) => html(r, 'secret'));
    for (const to of [`http://127.0.0.1:${inner.port}/`, 'http://127.0.0.1/', 'http://169.254.169.254/latest/meta-data/', 'http://[::1]/', 'http://inside.example/', '//10.0.0.1/', 'file:///etc/passwd']) {
      const site = await serve((_q, r) => { r.writeHead(302, { location: to }); r.end(); }); // eslint-disable-line no-await-in-loop
      const dialled = [];
      const r = await read('http://ok.example/', { resolver: names({ 'ok.example': PUBLIC, 'inside.example': '192.168.0.1' }), transport: via(site.port, dialled) }); // eslint-disable-line no-await-in-loop
      assert.deepEqual([r.status, dialled], ['not_allowed', [PUBLIC]], to);
    }
    assert.equal(inner.seen.connections, 0);
  });
  test('a private address after several good redirects is refused too, and a redirect loop ends', async () => {
    const site = await serve((q, r) => { const n = Number(q.url.slice(1)) || 0; r.writeHead(302, { location: n < 3 ? `/${n + 1}` : 'http://10.0.0.1/' }); r.end(); });
    assert.equal((await read('http://ok.example/', { resolver: names({ 'ok.example': PUBLIC }), transport: via(site.port) })).status, 'not_allowed');
    const loop = await serve((_q, r) => { r.writeHead(302, { location: '/' }); r.end(); });
    assert.equal((await read('http://ok.example/', { resolver: names({ 'ok.example': PUBLIC }), transport: via(loop.port) })).code, 'TOO_MANY_REDIRECTS');
    assert.ok(loop.seen.hits.length <= 5);
  });
  test('a name that changes its address: the connection goes to the checked one, and the next page is checked again', async () => {
    const site = await serve((_q, r) => html(r, `<p>${TEXT}</p><a href="/about">About</a>`));
    let asked = 0; const dialled = [];
    const r = await read('http://flip.example/', { resolver: names({ 'flip.example': () => { asked += 1; return asked === 1 ? PUBLIC : '127.0.0.1'; } }), transport: via(site.port, dialled) });
    assert.deepEqual([r.status, r.pages.length, dialled], ['ok', 1, [PUBLIC]], 'only the first page: the second answer was private');
  });
  test('an endless response ends at the page limit: slow drops, endless headers, no answer, and a name server that never answers', async () => {
    const drip = await serve((_q, r) => { r.writeHead(200, { 'content-type': 'text/html' }); const t = setInterval(() => r.write('x'), 20); r.on('close', () => clearInterval(t)); });
    const headers = await serve((q) => { const t = setInterval(() => q.socket.write('x'), 20); q.socket.on('close', () => clearInterval(t)); });
    const silent = await serve(() => {});
    const resolver = names({ 'ok.example': PUBLIC });
    for (const s of [drip, headers, silent]) {
      const t0 = Date.now(); const r = await read('http://ok.example/', { resolver, transport: via(s.port) }); // eslint-disable-line no-await-in-loop
      assert.equal(r.status, 'unreachable'); assert.ok(Date.now() - t0 < 1_500, `${Date.now() - t0} ms`);
    }
    const t0 = Date.now(); const r = await read('http://ok.example/', { resolver: () => new Promise(() => {}), transport: via(1) });
    assert.deepEqual([r.status, r.code], ['unreachable', 'TIMEOUT']); assert.ok(Date.now() - t0 < 1_500);
  });
  test('an oversized page is cut off, also when it arrives as a tiny compressed file', async () => {
    let sent = 0;
    const big = await serve((_q, r) => { r.writeHead(200, { 'content-type': 'text/html' }); const more = () => { while (!r.destroyed && r.write('x'.repeat(50_000))) sent += 1; }; r.on('drain', more); more(); });
    const bomb = zlib.gzipSync(Buffer.alloc(30_000_000, 'a'));
    const zip = await serve((_q, r) => { r.writeHead(200, { 'content-type': 'text/html', 'content-encoding': 'gzip' }); r.end(bomb); });
    for (const s of [big, zip]) assert.equal((await read('http://ok.example/', { resolver: names({ 'ok.example': PUBLIC }), transport: via(s.port) })).code, 'TOO_LARGE'); // eslint-disable-line no-await-in-loop
    assert.ok(sent < 400, 'the endless page was stopped');
  });
});

const chrome = (() => { try { return resolveChromePath({ managedPath: null }); } catch { return null; } })();
describe('the browser fallback', { skip: !chrome && 'no Chrome installed' }, () => {
  const service = createPdfBrowserService({ env: { ...process.env, RENDER_MAX_CONCURRENCY: '2', RENDER_MAX_QUEUE: '10' } });
  after(() => service.closeBrowser());
  // Names ending in .example stand for public sites on this machine. Everything else goes through the real rules.
  const guard = (over = {}) => async (raw) => { const u = new URL(raw); const h = u.hostname; if (over[h]) return over[h](u); if (h === 'site.example') return { url: u, address: '127.0.0.1', family: 4 }; u.port = ''; return resolveSafeTarget(u.href, { resolver: async () => { throw new Error('no name'); } }); };
  const open = (port, g = guard()) => renderWithBrowser(`http://site.example:${port}/`, { service, guard: g, signal: AbortSignal.timeout(15_000) });

  test('it works for an ordinary JavaScript page', async () => {
    const site = await serve((_q, r) => html(r, `<div id="root"></div><script>document.getElementById('root').textContent = 'Made by script';</script>`));
    assert.match((await open(site.port)).html, /Made by script<\/div>/);
  });
  test('a page cannot reach an internal server by any route: fetch, frame, WebSocket, preconnect, prefetch, worker, pop-up, beacon, WebRTC', async () => {
    const inner = await serve((_q, r) => { r.setHeader('access-control-allow-origin', '*'); r.end('secret'); });
    const t = (h) => `http://${h}:${inner.port}`;
    const site = await serve((q, r) => (q.url === '/w.js' ? (r.setHeader('content-type', 'application/javascript'), r.end(`fetch('${t('127.0.0.1')}/worker').catch(()=>{}); try { new WebSocket('ws://127.0.0.1:${inner.port}/workerws') } catch {}`)) : html(r, `<p>ok</p>
      ${['127.0.0.1', 'localhost', '[::ffff:127.0.0.1]'].map((h) => `<link rel="preconnect" href="${t(h)}"><link rel="dns-prefetch" href="${t(h)}"><link rel="prefetch" href="${t(h)}/prefetch"><iframe src="${t(h)}/frame"></iframe><img src="${t(h)}/img">
      <script>fetch('${t(h)}/fetch',{mode:'no-cors'}).catch(()=>{}); try { new WebSocket('ws://${h}:${inner.port}/ws') } catch {} navigator.sendBeacon('${t(h)}/beacon','x'); window.open('${t(h)}/popup');</script>`).join('')}
      <script>new Worker('/w.js'); new Worker(URL.createObjectURL(new Blob(["fetch('${t('127.0.0.1')}/blob').catch(()=>{});new WebSocket('ws://127.0.0.1:${inner.port}/blobws')"],{type:'text/javascript'})));
      try { const p = new RTCPeerConnection({iceServers:[{urls:'turn:127.0.0.1:${inner.port}?transport=tcp',username:'a',credential:'b'}]}); p.createDataChannel('x'); p.createOffer().then((o)=>p.setLocalDescription(o)); } catch {}</script>`)));
    assert.match((await open(site.port)).html, /<p>ok<\/p>/);
    assert.deepEqual([inner.seen.connections, inner.seen.hits], [0, []]);
  });
  test('WebRTC cannot send UDP packets to an internal address', async () => {
    const udp = dgram.createSocket('udp4'); let packets = 0; udp.on('message', () => { packets += 1; });
    await new Promise((r) => { udp.bind(0, '127.0.0.1', r); });
    const site = await serve((_q, r) => html(r, `<p id="o"></p><script>const p = new RTCPeerConnection({iceServers:[{urls:'stun:127.0.0.1:${udp.address().port}'}]}); p.createDataChannel('x'); p.createOffer().then((o)=>p.setLocalDescription(o)).then(()=>{document.getElementById('o').textContent='started'});</script>`));
    assert.match((await open(site.port)).html, />started</);
    await new Promise((r) => { setTimeout(r, 500); });
    udp.close(); assert.equal(packets, 0);
  });
  test('a server redirect or a script that leaves for an internal address ends the render', async () => {
    const inner = await serve((_q, r) => html(r, 'secret'));
    const byServer = await serve((_q, r) => { r.writeHead(302, { location: `http://127.0.0.1:${inner.port}/` }); r.end(); });
    const byScript = await serve((_q, r) => html(r, `<script>location.href='http://127.0.0.1:${inner.port}/'</script>`));
    for (const s of [byServer, byScript]) await assert.rejects(open(s.port), { code: 'RENDER_NAVIGATION_BLOCKED' }); // eslint-disable-line no-await-in-loop
    assert.equal(inner.seen.connections, 0);
  });
  test('a name that turns private after the first check is refused when Chrome connects', async () => {
    const inner = await serve((_q, r) => { r.setHeader('access-control-allow-origin', '*'); r.end('secret'); });
    let asked = 0;
    const flip = (u) => { asked += 1; if (asked === 1) return { url: u, address: PUBLIC, family: 4 }; return resolveSafeTarget('http://flip.example/', { resolver: async () => [{ address: '127.0.0.1', family: 4 }] }); };
    const site = await serve((_q, r) => html(r, `<p id="o">waiting</p><script>fetch('http://flip.example:${inner.port}/').then((x)=>x.text()).then((x)=>{document.getElementById('o').textContent=x}).catch(()=>{document.getElementById('o').textContent='refused'})</script>`));
    const out = await open(site.port, guard({ 'flip.example': flip }));
    assert.ok(asked >= 2, 'checked again for the connection');
    assert.equal(inner.seen.connections, 0); assert.doesNotMatch(out.html, />secret</);
  });
  test('an endless page and an endless file end, and the proxy stops at its size limit', async () => {
    const drip = await serve((_q, r) => { r.writeHead(200, { 'content-type': 'text/html' }); const t = setInterval(() => r.write('<i>x</i>'), 20); r.on('close', () => clearInterval(t)); });
    const t0 = Date.now(); await open(drip.port).catch(() => {}); assert.ok(Date.now() - t0 < 16_000, `${Date.now() - t0} ms`);
    let sent = 0;
    const flood = await serve((_q, r) => { r.writeHead(200, { 'content-type': 'text/plain' }); const more = () => { while (!r.destroyed && r.write('x'.repeat(50_000))) sent += 1; }; r.on('drain', more); more(); });
    const proxy = await createPinnedProxy({ guard: async () => ({ address: '127.0.0.1', family: 4 }), maxBytes: 1_000_000 });
    await new Promise((resolve) => { http.get({ host: '127.0.0.1', port: new URL(proxy.url).port, path: `http://site.example:${flood.port}/` }, (r) => { r.resume(); r.on('close', resolve); r.on('error', resolve); }).on('error', resolve); });
    assert.equal(proxy.stats().stopped, true); assert.ok(proxy.stats().bytes < 1_200_000);
    await proxy.close();
    assert.equal(service._inspectState().inspecting, 0, 'nothing left open');
  });
});
