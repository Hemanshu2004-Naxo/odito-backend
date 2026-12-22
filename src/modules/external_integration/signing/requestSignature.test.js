import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { signRequest, parseApiPath, canonicalQuery, sha256Hex } from './requestSignature.js';

const v = JSON.parse(readFileSync(new URL('./signatureVectors.json', import.meta.url), 'utf8'));
const sign = (over = {}) => signRequest({ pluginId: v.pluginId, keyId: v.keyId, key: v.key, method: 'GET', path: '/wp-json/odito/v1/status', timestamp: 1766400000, nonce: 'a'.repeat(32), ...over }).headers['X-Odito-Signature'];

describe('signRequest', () => {
  // The expected signatures were computed outside this code (Python's hmac); the PHP verifier runs the same file.
  for (const c of v.cases) {
    test(`shared example: ${c.name}`, () => {
      const qs = new URLSearchParams(c.query).toString();
      const { route, headers } = signRequest({ pluginId: v.pluginId, keyId: v.keyId, key: v.key, method: c.method, path: `/wp-json${c.route}${qs ? `?${qs}` : ''}`, body: c.body === null ? null : Buffer.from(c.body), timestamp: c.timestamp, nonce: c.nonce });
      assert.equal(route, c.route);
      assert.equal(canonicalQuery(c.query), c.canonicalQuery);
      assert.equal(headers['X-Odito-Signature'], c.signature);
      assert.deepEqual([headers['X-Odito-Plugin-Id'], headers['X-Odito-Key-Id'], headers['X-Odito-Timestamp'], headers['X-Odito-Nonce']], [v.pluginId, v.keyId, String(c.timestamp), c.nonce]);
    });
  }

  test('changing any signed part changes the signature', () => {
    const base = sign();
    const changed = [{ method: 'POST' }, { path: '/wp-json/odito/v1/capabilities' }, { path: '/wp-json/odito/v1/status?a=1' }, { body: '{}' }, { timestamp: 1766400001 }, { nonce: 'b'.repeat(32) }, { key: 'other' }, { keyId: 'k_2' }, { pluginId: 'p2' }];
    assert.equal(new Set([base, ...changed.map(sign)]).size, changed.length + 1);
  });

  test('the headers never contain the key, and every call gets its own nonce', () => {
    const one = signRequest({ pluginId: 'p', keyId: 'k', key: 'SECRET', method: 'GET', path: '/wp-json/odito/v1/status' }).headers;
    const two = signRequest({ pluginId: 'p', keyId: 'k', key: 'SECRET', method: 'GET', path: '/wp-json/odito/v1/status' }).headers;
    assert.doesNotMatch(JSON.stringify(one), /SECRET/);
    assert.match(one['X-Odito-Nonce'], /^[0-9a-f]{32}$/);
    assert.notEqual(one['X-Odito-Nonce'], two['X-Odito-Nonce']);
  });

  test('paths that WordPress could read differently are never signed', () => {
    for (const path of ['/wp-json/odito/v1//status', '/wp-json//odito/v1/status', '/wp-json/odito/v1/../wp/v2/users', '/wp-json/odito/v1/%2e%2e/x', '/wp-json/odito%2Fv1/status', '/wp-json/odito/v1/status/', '/wp-json/', '/wp-json', '/?rest_route=/odito/v1/status', '/wp-admin/admin-ajax.php', 'https://evil.example/wp-json/odito/v1/status', '/wp-json/odito/v1/sta tus', '/wp-json/odito/v1/status\n']) {
      assert.throws(() => parseApiPath(path), { code: 'UNSIGNABLE_REQUEST' }, path);
    }
  });

  test('query parameters PHP would rename, merge or treat as a method override are never signed', () => {
    for (const q of ['a.b=1', 'a[x]=1', 'a[][]=1', 'a=1&a=2', 'a=1&a[]=2', 'a[]=1&a=2', '_method=DELETE', '_method[]=DELETE', 'rest_route[]=/x', 'rest_route=/wp/v2/users']) assert.throws(() => sign({ path: `/wp-json/odito/v1/status?${q}` }), { code: 'UNSIGNABLE_REQUEST' }, q);
  });

  test('unsupported methods and missing keys are refused', () => {
    for (const over of [{ method: 'PATCH' }, { method: 'OPTIONS' }, { method: '' }, { key: '' }, { key: null }, { keyId: '' }]) assert.throws(() => sign(over), { code: 'UNSIGNABLE_REQUEST' });
  });

  test('no body is signed as the hash of nothing', () => {
    assert.equal(sha256Hex(null), 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
  });
});
