import { describe, test, before, after, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { signedRequest, signedClientDeps, resetSignedCallLimits, MAX_CALLS_PER_MINUTE } from './signedClient.js';
import { outcomeOfError, outcomeOfResponse } from './pushOutcome.js';
import { stringToSign, canonicalQuery, hmacHex, sha256Hex } from './requestSignature.js';
import { SafeFetchError, SSRF_ERROR } from '../net/wordPressHttp.js';
import { LoggerUtil } from '../../../utils/LoggerUtil.js';

/** Real HTTP to a fake site on this machine; the database is replaced by recorders. */
let server; let base; let seen; let answer; let calls; let pushes; let actions; let keys;
const saved = { ...signedClientDeps };
const site = () => ({ _id: 'i1', project_id: 'p1', plugin_id: 'plug-1', site_url: base });
const MARK = { 'X-Odito-Plugin': '2.0.0' };

before(async () => {
  process.env.WORDPRESS_ALLOW_PRIVATE_HOSTS = 'true';
  server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      seen.push({ method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks) });
      const a = answer(req, seen.length);
      if (a === 'hang') return;
      if (a === 'drop') { req.socket.destroy(); return; }
      res.writeHead(a.status ?? 200, { 'Content-Type': a.html ? 'text/html' : 'application/json', ...(a.headers || {}) });
      res.end(a.html ?? JSON.stringify(a.body ?? {}));
    });
  });
  await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => { delete process.env.WORDPRESS_ALLOW_PRIVATE_HOSTS; server.closeAllConnections(); server.close(); });

beforeEach(() => {
  seen = []; calls = []; pushes = []; actions = []; answer = () => ({ headers: MARK, body: { ok: 1 } });
  keys = [{ keyId: 'k_now', key: 'current-key', pending: false }];
  resetSignedCallLimits();
  mock.method(LoggerUtil, 'warn', () => {});
  Object.assign(signedClientDeps, {
    loadKeys: async () => keys,
    confirmPendingKey: async (_i, k) => { actions.push(['confirm', k]); },
    discardLostPendingKey: async (_i, k) => { actions.push(['discard', k]); },
    requestRotation: async () => { actions.push(['rotate']); },
    saveCall: async (row) => { calls.push(row); },
    saveLastPush: async (_id, p) => { pushes.push(p); },
  });
});
afterEach(() => { Object.assign(signedClientDeps, saved); mock.restoreAll(); });

/** What the plugin will do: rebuild the text from the request it received and compare. */
function verifies(req, key) {
  const url = new URL(req.url, base);
  const h = req.headers;
  const text = stringToSign({ pluginId: h['x-odito-plugin-id'], keyId: h['x-odito-key-id'], method: req.method, route: url.pathname.replace('/wp-json', ''), query: canonicalQuery([...url.searchParams]), timestamp: h['x-odito-timestamp'], nonce: h['x-odito-nonce'], bodySha256: sha256Hex(req.body) });
  return h['x-odito-signature'] === hmacHex(key, text);
}

describe('signedRequest', () => {
  test('sends exactly the bytes and address it signed: JSON, Unicode, query and raw image bytes', async () => {
    await signedRequest(site(), { method: 'PUT', path: '/wp-json/odito/v1/seo/12', data: { field: 'title', value: ' Café 東京 "x" ' } });
    await signedRequest(site(), { path: `/wp-json/wp/v2/media?context=edit&search=${encodeURIComponent("it's 100% & new")}` });
    const bytes = Buffer.from([0xff, 0xd8, 0, 10, 13, 200]);
    await signedRequest(site(), { method: 'POST', path: '/wp-json/wp/v2/media', data: bytes, contentType: 'image/jpeg', headers: { 'Content-Disposition': 'attachment; filename="a.jpg"' } });
    assert.equal(seen.length, 3);
    for (const r of seen) { assert.ok(verifies(r, 'current-key'), r.url); assert.ok(!verifies(r, 'another-key')); assert.equal(r.headers.authorization, undefined); }
    assert.deepEqual(JSON.parse(seen[0].body), { field: 'title', value: ' Café 東京 "x" ' });
    assert.deepEqual(seen[2].body, bytes);
    assert.equal(seen[2].headers['content-type'], 'image/jpeg');
  });

  test('no key: nothing is sent', async () => {
    keys = [];
    assert.equal(await signedRequest(site(), { path: '/wp-json/odito/v1/status' }), null);
    assert.equal(seen.length, 0);
  });

  test('logs route, result and time, and never the key, signature, query, body or answer', async () => {
    answer = () => ({ status: 409, headers: MARK, body: { code: 'odito_conflict', message: 'ANSWER-TEXT' } });
    const r = await signedRequest(site(), { method: 'DELETE', path: '/wp-json/odito/v1/schema-overrides/5/x?expected_entry_hash=QUERYVALUE', data: { v: 'BODYVALUE' } });
    assert.deepEqual([r.status, r.outcome.reason, r.outcome.reachedPlugin], [409, 'plugin_error', true]);
    const { durationMs, at, ...row } = calls[0];
    assert.deepEqual(row, { projectId: 'p1', installationId: 'i1', method: 'DELETE', route: '/odito/v1/schema-overrides/5/x', keyId: 'k_now', ok: false, reason: 'plugin_error', reachedPlugin: true, httpStatus: 409, code: 'odito_conflict', skewSeconds: null });
    assert.ok(durationMs >= 0 && at instanceof Date);
    assert.deepEqual([pushes[0].ok, pushes[0].reason, pushes[0].httpStatus], [false, 'plugin_error', 409]);
    assert.doesNotMatch(JSON.stringify([calls, pushes]), /current-key|QUERYVALUE|BODYVALUE|ANSWER-TEXT/);
  });

  test('a log that cannot be saved does not change the result', async () => {
    signedClientDeps.saveCall = async () => { throw new Error('db down'); };
    assert.equal((await signedRequest(site(), { path: '/wp-json/odito/v1/status' })).outcome.ok, true);
  });

  test('a write that times out or is cut off is sent once and its result is unknown', async () => {
    for (const [mode, reason] of [['hang', 'timeout'], ['drop', 'connection_failed']]) {
      seen = []; answer = () => mode;
      const r = await signedRequest(site(), { method: 'PUT', path: '/wp-json/odito/v1/seo/1', data: { a: 1 }, timeout: 300 });
      assert.deepEqual([seen.length, r.outcome.reason, r.outcome.reachedPlugin], [1, reason, null], mode);
      assert.ok(r.error);
    }
  });

  test('connection refused is certain not to have arrived', async () => {
    const r = await signedRequest({ ...site(), site_url: 'http://127.0.0.1:1' }, { path: '/wp-json/odito/v1/status' });
    assert.deepEqual([r.outcome.reason, r.outcome.reachedPlugin], ['connection_refused', false]);
  });

  test('a redirect is not followed', async () => {
    answer = () => ({ status: 301, headers: { Location: 'https://evil.example/' } });
    const r = await signedRequest(site(), { path: '/wp-json/odito/v1/status' });
    assert.deepEqual([r.outcome.reason, seen.length], ['redirected', 1]);
  });

  test('rate limit: over the limit nothing is sent, and it is logged', async () => {
    signedClientDeps.http = async () => ({ status: 200, headers: { 'x-odito-plugin': '2' }, data: {} });
    for (let i = 0; i < MAX_CALLS_PER_MINUTE; i += 1) assert.equal((await signedRequest(site(), { path: '/wp-json/odito/v1/status' })).outcome.ok, true);
    let sent = 0; signedClientDeps.http = async () => { sent += 1; };
    assert.equal((await signedRequest(site(), { path: '/wp-json/odito/v1/status' })).outcome.reason, 'rate_limited');
    assert.equal(sent, 0);
    signedClientDeps.http = async () => ({ status: 200, headers: { 'x-odito-plugin': '2' }, data: {} });
    assert.equal((await signedRequest({ ...site(), _id: 'i2' }, { path: '/wp-json/odito/v1/status' })).outcome.ok, true, 'other sites are not affected');
    signedClientDeps.http = saved.http;
  });
});

describe('key rotation', () => {
  const both = () => { keys = [{ keyId: 'k_new', key: 'new-key', pending: true }, { keyId: 'k_old', key: 'old-key', pending: false }]; };
  const unknown = { status: 401, headers: MARK, body: { code: 'odito_unknown_key' } };

  test('the new key is tried first and confirmed by its first success', async () => {
    both();
    await signedRequest(site(), { path: '/wp-json/odito/v1/status' });
    assert.equal(seen.length, 1);
    assert.ok(verifies(seen[0], 'new-key'));
    assert.deepEqual(actions, [['confirm', 'k_new']]);
  });

  test('the site still has the old key: it is used, with a new nonce, and the lost one is dropped', async () => {
    both();
    answer = (req) => (req.headers['x-odito-key-id'] === 'k_new' ? unknown : { headers: MARK });
    const r = await signedRequest(site(), { method: 'PUT', path: '/wp-json/odito/v1/seo/1', data: { a: 1 } });
    assert.equal(r.outcome.ok, true);
    assert.equal(seen.length, 2);
    assert.ok(verifies(seen[1], 'old-key'));
    assert.notEqual(seen[0].headers['x-odito-nonce'], seen[1].headers['x-odito-nonce']);
    assert.deepEqual(actions, [['discard', 'k_new']]);
  });

  test('no key is known to the site: a new one is requested', async () => {
    both(); answer = () => unknown;
    assert.equal((await signedRequest(site(), { path: '/wp-json/odito/v1/status' })).outcome.reason, 'unknown_key');
    assert.deepEqual(actions, [['rotate']]);
  });

  test('a refusal never confirms the new key, and is not retried with the old one', async () => {
    both(); answer = () => ({ status: 401, headers: MARK, body: { code: 'odito_signature_invalid' } });
    await signedRequest(site(), { path: '/wp-json/odito/v1/status' });
    assert.deepEqual([seen.length, actions], [1, []]);
  });

  test('an unknown key claimed by something that is not the plugin is not believed', async () => {
    both(); answer = () => ({ status: 401, body: { code: 'odito_unknown_key' } });
    assert.equal((await signedRequest(site(), { path: '/wp-json/odito/v1/status' })).outcome.reason, 'blocked');
    assert.equal(seen.length, 1);
  });
});

describe('why a push failed', () => {
  const of = (status, { code, marker, data } = {}) => { const o = outcomeOfResponse({ status, headers: marker ? { 'x-odito-plugin': '2.0.0' } : {}, data: data ?? (code ? { code } : '<html>') }, { now: 1_000_000_000_000 }); return [o.reason, o.reachedPlugin]; };

  test('the same status means different things with and without the plugin\'s marker', () => {
    assert.deepEqual(of(403, { marker: true, code: 'odito_permission_denied' }), ['plugin_error', true]);
    assert.deepEqual(of(403), ['blocked', false]);
    assert.deepEqual(of(200, { marker: true, code: 'x' }), ['ok', true]);
    assert.deepEqual(of(200), ['unexpected_response', null], 'a challenge page is not a success');
  });

  test('blocked, REST disabled, plugin missing, server error', () => {
    for (const s of [401, 403, 406, 429, 451]) assert.deepEqual(of(s), ['blocked', false], String(s));
    assert.deepEqual(of(404), ['rest_disabled', false]);
    assert.deepEqual(of(401, { code: 'rest_not_logged_in' }), ['rest_disabled', false]);
    assert.deepEqual(of(403, { code: 'rest_disabled' }), ['rest_disabled', false]);
    assert.deepEqual(of(404, { code: 'rest_no_route' }), ['plugin_missing', false]);
    assert.deepEqual(of(502), ['server_error', null]);
  });

  test('clock skew: seconds the site is ahead (or behind)', () => {
    const skew = (t) => outcomeOfResponse({ status: 401, headers: { 'x-odito-plugin': '2' }, data: { code: 'odito_timestamp_invalid', data: { server_time: t } } }, { now: 1_000_000_000_000 });
    assert.deepEqual([skew(1_000_000_900).reason, skew(1_000_000_900).skewSeconds], ['clock_skew', 900]);
    assert.equal(skew(999_999_400).skewSeconds, -600);
    assert.equal(skew('soon').skewSeconds, null);
  });

  test('reconnect required, and network errors', () => {
    assert.deepEqual(of(403, { marker: true, code: 'odito_reconnect_required' }), ['reconnect_required', true]);
    const e = (code, message = '') => { const o = outcomeOfError(Object.assign(new Error(message), { code })); return [o.reason, o.reachedPlugin]; };
    assert.deepEqual(e('ECONNABORTED'), ['timeout', null]);
    assert.deepEqual(e('ETIMEDOUT'), ['timeout', null]);
    assert.deepEqual(e('ECONNRESET'), ['connection_failed', null]);
    assert.deepEqual(e('ENOTFOUND'), ['connection_failed', false]);
    assert.deepEqual(e('CERT_HAS_EXPIRED'), ['ssl_error', false]);
    assert.equal(outcomeOfError(new SafeFetchError(SSRF_ERROR.DNS_FAILED, 'x')).reason, 'connection_failed');
    assert.equal(outcomeOfError(new SafeFetchError(SSRF_ERROR.INVALID_URL, 'x')).reason, 'url_blocked');
  });
});
