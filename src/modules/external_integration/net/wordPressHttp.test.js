import { describe, test, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import axios from 'axios';

import { wordPressHttp, resolveWordPressTarget, privateHostsAllowed, pinnedLookup, __setResolverForTests, PRIVATE_HOSTS_ENV, SafeFetchError, SSRF_ERROR } from './wordPressHttp.js';
import wordPressService, { WordPressConnectionError } from '../service/wordPressService.js';

// No real DNS and no real outbound connection anywhere in this file: DNS is a stub map, axios is mocked except in the
// one rebinding test, which talks to a local server through the dev escape hatch.
const PUBLIC = '93.184.216.34';
let dnsMap = {};
let dnsCalls = [];
const restoreResolver = __setResolverForTests(async (host) => {
  dnsCalls.push(host);
  const answer = typeof dnsMap[host] === 'function' ? dnsMap[host]() : dnsMap[host];
  if (!answer) throw Object.assign(new Error('not found'), { code: 'ENOTFOUND' });
  return (Array.isArray(answer) ? answer : [answer]).map((address) => ({ address, family: address.includes(':') ? 6 : 4 }));
});
process.on('exit', restoreResolver);

beforeEach(() => { dnsMap = {}; dnsCalls = []; delete process.env[PRIVATE_HOSTS_ENV]; });
afterEach(() => { mock.restoreAll(); delete process.env[PRIVATE_HOSTS_ENV]; });

const conn = (site_url) => ({ site_url, username: 'admin', application_password: 'test-only-not-a-secret' });

describe('refused targets: nothing is sent, credentials included', () => {
  const cases = [
    ['a name resolving to 127.0.0.1 (loopback)', 'https://loop.example', '127.0.0.1'],
    ['a name resolving to 10.x (private)', 'https://intranet.example', '10.1.2.3'],
    ['a name resolving to 169.254.169.254 (cloud metadata)', 'https://meta.example', '169.254.169.254'],
    ['a name resolving to ::1 (IPv6 loopback)', 'https://v6loop.example', '::1'],
    ['a name resolving to ::ffff:127.0.0.1 (IPv4-mapped IPv6)', 'https://mapped.example', '::ffff:127.0.0.1'],
    ['a name resolving to ::ffff:a9fe:a9fe (mapped metadata, hex form)', 'https://mappedhex.example', '::ffff:a9fe:a9fe'],
    ['a name resolving to fd00::1 (unique local)', 'https://ula.example', 'fd00::1'],
    ['a name with one public and one private answer', 'https://split.example', [PUBLIC, '192.168.1.10']],
  ];
  for (const [name, site, answer] of cases) {
    test(name, async () => {
      dnsMap[new URL(site).hostname] = answer;
      const sent = mock.method(axios, 'request', async () => ({ status: 200, data: {} }));
      await assert.rejects(
        wordPressService.wpRequest(conn(site), { path: '/wp-json/wp/v2/users/me' }),
        (e) => e instanceof WordPressConnectionError && e.code === 'SITE_URL_BLOCKED',
      );
      assert.equal(sent.mock.callCount(), 0, 'no request was made, so the Application Password never left');
    });
  }

  for (const site of ['http://127.0.0.1', 'http://[::1]', 'http://169.254.169.254', 'http://[::ffff:127.0.0.1]', 'https://localhost', 'https://wp.internal']) {
    test(`a literal/known-internal target is refused without any DNS lookup: ${site}`, async () => {
      const sent = mock.method(axios, 'request', async () => ({ status: 200, data: {} }));
      await assert.rejects(wordPressService.wpRequest(conn(site), { path: '/wp-json/' }), (e) => e.code === 'SITE_URL_BLOCKED');
      assert.equal(sent.mock.callCount(), 0);
      assert.equal(dnsCalls.length, 0);
    });
  }

  test('a non-standard port is refused', async () => {
    dnsMap['shop.example'] = PUBLIC;
    const sent = mock.method(axios, 'request', async () => ({ status: 200, data: {} }));
    await assert.rejects(wordPressService.wpRequest(conn('https://shop.example:8443'), { path: '/wp-json/' }), (e) => e.code === 'SITE_URL_BLOCKED');
    assert.equal(sent.mock.callCount(), 0);
  });

  test('a public site goes through, pinned to the address that was checked', async () => {
    dnsMap['shop.example'] = PUBLIC;
    let config = null;
    mock.method(axios, 'request', async (cfg) => { config = cfg; return { status: 200, data: { id: 1 } }; });
    const r = await wordPressService.wpRequest(conn('https://shop.example'), { path: '/wp-json/wp/v2/users/me' });
    assert.equal(r.status, 200);
    assert.equal(config.maxRedirects, 0);
    assert.equal(config.proxy, false);
    assert.match(config.headers.Authorization, /^Basic /);
    const answer = await new Promise((resolve) => config.httpsAgent.options.lookup('anything.example', {}, (err, address) => resolve(address)));
    assert.equal(answer, PUBLIC);
  });
});

describe('redirects', () => {
  test('a public URL that redirects to an internal address is refused before the second request', async () => {
    dnsMap['shop.example'] = PUBLIC;
    const get = mock.method(axios, 'get', async () => ({ status: 302, headers: { location: 'http://169.254.169.254/latest/meta-data/' }, data: '' }));
    await assert.rejects(wordPressHttp('GET', 'https://shop.example/', { validateStatus: () => true }, { maxRedirects: 3 }),
      (e) => e instanceof SafeFetchError && e.code === SSRF_ERROR.BLOCKED_ADDRESS);
    assert.equal(get.mock.callCount(), 1, 'the internal address is never contacted');
  });

  test('a redirect to a host NAME that resolves internally is refused too', async () => {
    dnsMap['shop.example'] = PUBLIC;
    dnsMap['admin.shop.example'] = '10.0.0.5';
    const get = mock.method(axios, 'get', async () => ({ status: 301, headers: { location: 'https://admin.shop.example/' }, data: '' }));
    await assert.rejects(wordPressHttp('GET', 'https://shop.example/', {}, { maxRedirects: 3 }), (e) => e.code === SSRF_ERROR.BLOCKED_ADDRESS);
    assert.equal(get.mock.callCount(), 1);
  });

  test('by default a redirect is not followed at all (the 3xx is returned to the caller)', async () => {
    dnsMap['shop.example'] = PUBLIC;
    const get = mock.method(axios, 'get', async () => ({ status: 301, headers: { location: 'https://elsewhere.example/' }, data: '' }));
    const r = await wordPressHttp('GET', 'https://shop.example/', { validateStatus: () => true });
    assert.equal(r.status, 301);
    assert.equal(get.mock.callCount(), 1);
  });

  test('a followed redirect to another origin never carries the Authorization header', async () => {
    dnsMap['shop.example'] = PUBLIC;
    dnsMap['cdn.example'] = PUBLIC;
    const seen = [];
    mock.method(axios, 'get', async (url, cfg) => {
      seen.push({ url, auth: cfg.headers?.Authorization });
      return seen.length === 1 ? { status: 302, headers: { location: 'https://cdn.example/x' }, data: '' } : { status: 200, headers: {}, data: 'ok' };
    });
    await wordPressHttp('GET', 'https://shop.example/', { headers: { Authorization: 'Basic dGVzdA==' } }, { maxRedirects: 2 });
    assert.equal(seen[0].auth, 'Basic dGVzdA==');
    assert.equal(seen[1].auth, undefined);
  });

  test('allowRedirect can refuse a hop (same-site policy)', async () => {
    dnsMap['shop.example'] = PUBLIC;
    mock.method(axios, 'get', async () => ({ status: 302, headers: { location: 'https://other.example/' }, data: '' }));
    await assert.rejects(wordPressHttp('GET', 'https://shop.example/', {}, { maxRedirects: 3, allowRedirect: (to) => to.hostname === 'shop.example' }),
      (e) => e.code === SSRF_ERROR.CROSS_HOST);
  });
});

describe('DNS rebinding: the socket only ever uses the first, validated answer', () => {
  test('pinnedLookup answers with the pinned address whatever it is asked (single and all forms)', async () => {
    const lookup = pinnedLookup(PUBLIC, 4);
    const one = await new Promise((r) => lookup('evil.example', {}, (e, a, f) => r([a, f])));
    const all = await new Promise((r) => lookup('evil.example', { all: true }, (e, list) => r(list)));
    assert.deepEqual(one, [PUBLIC, 4]);
    assert.deepEqual(all, [{ address: PUBLIC, family: 4 }]);
  });

  test('a host whose second DNS answer changes is connected to the FIRST answer, and resolved once per request', async () => {
    // Real socket, local server: needs the dev escape hatch to allow 127.0.0.1 at all.
    process.env[PRIVATE_HOSTS_ENV] = 'true';
    const hits = [];
    const server = http.createServer((req, res) => { hits.push(req.headers.host); res.writeHead(200, { 'Content-Type': 'text/plain' }); res.end('pinned'); });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const port = server.address().port;
    let answers = 0;
    // 1st answer: the local server. Any later answer: an unroutable address that would hang or fail if it were used.
    dnsMap['rebind.example'] = () => (answers++ === 0 ? '127.0.0.1' : '10.255.255.1');
    try {
      const r = await wordPressHttp('GET', `http://rebind.example:${port}/`, { timeout: 3000, responseType: 'text' });
      assert.equal(r.status, 200);
      assert.equal(r.data, 'pinned');
      assert.deepEqual(hits, [`rebind.example:${port}`], 'the Host header keeps the original name; the socket went to the pinned IP');
      assert.equal(dnsCalls.filter((h) => h === 'rebind.example').length, 1, 'resolved exactly once');
    } finally {
      server.close();
    }
  });
});

describe('dev escape hatch', () => {
  test('ignored whenever NODE_ENV is production', () => {
    assert.equal(privateHostsAllowed({ NODE_ENV: 'production', [PRIVATE_HOSTS_ENV]: 'true' }), false);
    assert.equal(privateHostsAllowed({ NODE_ENV: 'development', [PRIVATE_HOSTS_ENV]: 'true' }), true);
    assert.equal(privateHostsAllowed({ NODE_ENV: 'development' }), false, 'default OFF');
    assert.equal(privateHostsAllowed({ [PRIVATE_HOSTS_ENV]: 'yes' }), false, 'only the exact value "true"');
  });

  test('when on (outside production) a local WordPress on a custom port is allowed', async () => {
    process.env[PRIVATE_HOSTS_ENV] = 'true';
    dnsMap.localhost = '127.0.0.1';
    const t = await resolveWordPressTarget('http://localhost:8080');
    assert.equal(t.url.port, '8080');
    assert.equal(t.address, '127.0.0.1');
  });

  test('when off, the same local WordPress is refused', async () => {
    await assert.rejects(resolveWordPressTarget('http://localhost:8080'), (e) => e instanceof SafeFetchError);
  });
});
