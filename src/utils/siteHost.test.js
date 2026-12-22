import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { normalizeSiteHost, isSameSiteHost, pageUrlKey, pageUrlVariants } from './siteHost.js';

describe('normalizeSiteHost', () => {
  test('www and non-www are the same host', () => {
    assert.equal(normalizeSiteHost('https://www.example.com'), 'example.com');
    assert.equal(normalizeSiteHost('https://example.com'), 'example.com');
    assert.ok(isSameSiteHost('https://www.example.com/', 'http://example.com'));
  });

  test('protocol, port, path, query and trailing slash are ignored', () => {
    assert.equal(normalizeSiteHost('http://example.com:8080/blog/post/?a=1#top'), 'example.com');
    assert.ok(isSameSiteHost('http://example.com/', 'https://example.com:443/some/page'));
  });

  test('a bare host name without a scheme is accepted', () => {
    assert.equal(normalizeSiteHost('Example.com'), 'example.com');
    assert.equal(normalizeSiteHost('www.example.com/path'), 'example.com');
  });

  test('uppercase and a trailing dot are normalised', () => {
    assert.equal(normalizeSiteHost('HTTPS://WWW.EXAMPLE.COM./'), 'example.com');
  });

  test('IDN names compare equal to their punycode form', () => {
    assert.equal(normalizeSiteHost('https://www.Bücher.de/'), 'xn--bcher-kva.de');
    assert.ok(isSameSiteHost('https://bücher.de', 'http://xn--bcher-kva.de/'));
  });

  test('a different sub-domain is a different site', () => {
    assert.equal(isSameSiteHost('https://blog.example.com', 'https://example.com'), false);
    assert.equal(isSameSiteHost('https://www.blog.example.com', 'https://blog.example.com'), true);
    assert.equal(isSameSiteHost('https://example.com.evil.test', 'https://example.com'), false);
    assert.equal(isSameSiteHost('https://wwwexample.com', 'https://example.com'), false);
  });

  test('unparseable or non-http input gives null, and null never equals null', () => {
    for (const bad of [null, undefined, '', '   ', 42, 'ftp://example.com', 'javascript:alert(1)', 'https://']) {
      assert.equal(normalizeSiteHost(bad), null, String(bad));
    }
    assert.equal(isSameSiteHost(null, null), false);
    assert.equal(isSameSiteHost('', ''), false);
  });
});

describe('pageUrlKey', () => {
  test('/page and /page/ are the same page', () => {
    assert.equal(pageUrlKey('https://example.com/page/'), pageUrlKey('https://example.com/page'));
  });

  test('http and https, www and non-www are the same page', () => {
    const k = pageUrlKey('https://example.com/about');
    assert.equal(pageUrlKey('http://example.com/about'), k);
    assert.equal(pageUrlKey('http://www.example.com/about/'), k);
    assert.equal(k, 'example.com/about');
  });

  test('the homepage with and without a slash', () => {
    assert.equal(pageUrlKey('https://example.com/'), 'example.com');
    assert.equal(pageUrlKey('http://www.example.com'), 'example.com');
  });

  test('the fragment is dropped, the query is kept, the trailing slash before a query is removed', () => {
    assert.equal(pageUrlKey('https://example.com/a/?x=1#frag'), 'example.com/a?x=1');
    assert.notEqual(pageUrlKey('https://example.com/a?x=1'), pageUrlKey('https://example.com/a?x=2'));
  });

  test('different paths and different hosts stay different', () => {
    assert.notEqual(pageUrlKey('https://example.com/a'), pageUrlKey('https://example.com/b'));
    assert.notEqual(pageUrlKey('https://blog.example.com/a'), pageUrlKey('https://example.com/a'));
  });

  test('invalid input gives null', () => {
    assert.equal(pageUrlKey(''), null);
    assert.equal(pageUrlKey(null), null);
    assert.equal(pageUrlKey('https://user:pw@example.com/a'), null);
  });
});

describe('pageUrlVariants', () => {
  test('covers every stored spelling and all of them share one key', () => {
    const v = pageUrlVariants('https://www.example.com/page/');
    for (const s of ['https://example.com/page', 'https://example.com/page/', 'http://www.example.com/page', 'http://example.com/page/']) {
      assert.ok(v.includes(s), s);
    }
    assert.equal(v.length, 8);
    assert.ok(v.every((s) => pageUrlKey(s) === 'example.com/page'));
  });

  test('the homepage variants include the bare origin and the slash form', () => {
    const v = pageUrlVariants('http://example.com');
    assert.ok(v.includes('https://example.com'));
    assert.ok(v.includes('https://example.com/'));
  });

  test('invalid input gives no variants', () => {
    assert.deepEqual(pageUrlVariants('not a url at all'), []);
  });
});
