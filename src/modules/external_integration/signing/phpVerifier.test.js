import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { signRequest, parseApiPath } from './requestSignature.js';
import { getLeadCaptureSourceDir } from '../service/leadCapturePackage.js';
import { PHP, skipWithoutPhp } from '../../../testing/localPhp.js';

/** Runs the plugin's own PHP (class-odito-signature.php, class-odito-route-policy.php) against Odito's signer. */
const HERE = path.dirname(fileURLToPath(import.meta.url));
const INCLUDES = path.join(getLeadCaptureSourceDir(), 'includes').replaceAll('\\', '/');
const skip = skipWithoutPhp(import.meta.url);
const v = JSON.parse(fs.readFileSync(path.join(HERE, 'signatureVectors.json'), 'utf8'));

function php(code, input) {
  const run = spawnSync(PHP, ['-d', 'display_errors=stderr', '-r', `define('ABSPATH','x'); require '${INCLUDES}/class-odito-signature.php'; require '${INCLUDES}/class-odito-route-policy.php'; $in=json_decode(stream_get_contents(STDIN),true); ${code}`], { input: JSON.stringify(input), encoding: 'utf8' });
  assert.equal(run.stderr, '');
  return JSON.parse(run.stdout);
}
/** The query as PHP would have it in $_GET. */
const asPhpQuery = (pairs) => {
  const out = {};
  for (const [k, value] of pairs) { if (k.endsWith('[]')) (out[k.slice(0, -2)] ||= []).push(value); else out[k] = value; }
  return out;
};

describe('the plugin verifies what Odito signs', { skip }, () => {
  test('every shared example gives the same query, signed text and signature in PHP', () => {
    const got = php(`$o=array(); foreach($in['cases'] as $c){ $q=Odito_Signature::canonical_query($c['q']); $s=Odito_Signature::string_to_sign($in['pluginId'],$in['keyId'],$c['method'],$c['route'],$q,(string)$c['timestamp'],$c['nonce'],(string)$c['body']); $o[]=array($q,$s,Odito_Signature::sign($in['key'],$s)); } echo json_encode($o);`,
      { ...v, cases: v.cases.map((c) => ({ ...c, q: asPhpQuery(c.query) })) });
    v.cases.forEach((c, i) => assert.deepEqual(got[i], [c.canonicalQuery, c.stringToSign, c.signature], c.name));
    assert.ok(v.cases.length >= 9);
  });

  test('query values Odito never signs are refused, not guessed at', () => {
    const got = php('echo json_encode(array_map(array("Odito_Signature","canonical_query"),$in));', [{ a: { x: '1' } }, { a: { 1: '1' } }, { a: [['1']] }, { a: [] }, { 'a b': '1' }, { _method: 'DELETE' }, { a: 1 }, { rest_route: '/x', b: '1' }]);
    assert.deepEqual(got, [null, null, null, null, null, null, null, 'b=1']);
  });
});

const json = 'application/json';
const refusals = (calls) => php('$o=array(); foreach($in as $c){ $o[]=Odito_Route_Policy::refusal($c,array("posts","pages","product")); } echo json_encode($o);', calls.map(([method, p, body = '', type = body ? json : '', disposition = '']) => {
  const at = p.indexOf('?');
  return { method, route: at < 0 ? p : p.slice(0, at), query: asPhpQuery(at < 0 ? [] : [...new URLSearchParams(p.slice(at + 1))]), body, content_type: type, content_disposition: disposition };
}));

describe('the allow-list', { skip }, () => {
  test('every call Odito makes is allowed, and can be signed', () => {
    const calls = [
      ['GET', '/odito/v1/status'], ['GET', '/odito/v1/seo/site'], ['PUT', '/odito/v1/seo/12', '{"field":"title","value":"x"}'],
      ['PUT', '/odito/v1/faq-schema/5', '{"schema":{}}'], ['DELETE', '/odito/v1/faq-schema/5'], ['PUT', '/odito/v1/media/7/alt', '{"alt":"x"}'],
      ['DELETE', '/odito/v1/schema-overrides/5/author_missing?expected_entry_hash=abc&operation_id=op1'], ['PUT', '/odito/v1/person-overrides/5/2', '{}'],
      ['POST', '/odito/v1/content-headings/5/restore', '{"operation_id":"x"}'], ['POST', '/odito/v1/purge-cache/5'], ['POST', '/odito/v1/disconnect'],
      ['GET', '/odito/v1/breadcrumbs/preview?urls[]=https%3A%2F%2Fe.com%2F&urls[]=https%3A%2F%2Fe.com%2Fa'],
      ['GET', '/wp/v2/types'], ['GET', '/wp/v2/settings'], ['GET', '/wp/v2/plugins'], ['GET', '/wp/v2/users/me'],
      ['GET', '/wp/v2/pages/7?context=edit&_fields=id,link,title,slug'], ['GET', '/wp/v2/posts?slug=hello&per_page=20&_fields=id'], ['GET', '/wp/v2/product?slug=x&per_page=20&_fields=id'],
      ['GET', '/wp/v2/media?context=edit&search=a.jpg&per_page=100&page=1&_fields=id'], ['GET', '/wp/v2/media/9?context=edit&_fields=id'],
      ['PUT', '/wp/v2/pages/7', '{"title":"New"}'], ['PUT', '/wp/v2/posts/7', '{"slug":"new"}'], ['POST', '/wp/v2/pages/7', '{"content":"<p>x</p>"}'], ['PUT', '/wp/v2/media/9', '{"alt_text":"x"}', 'application/json; charset=utf-8'],
      ['POST', '/wp/v2/media', 'bytes', 'image/png', 'attachment; filename="logo-1.png"'],
    ];
    assert.deepEqual(refusals(calls), calls.map(() => ''));
    for (const [method, p] of calls) assert.equal(signRequest({ pluginId: 'p', keyId: 'k', key: 'x', method, path: `/wp-json${p}` }).route, parseApiPath(`/wp-json${p}`).route);
  });

  test('anything else is refused even with a valid signature', () => {
    const calls = [
      ['GET', '/wp/v2/users'], ['POST', '/wp/v2/users', '{"username":"x"}'], ['GET', '/wp/v2/users/1'], ['POST', '/wp/v2/users/me', '{"password":"x"}'], ['GET', '/wp/v2/comments'],
      ['POST', '/wp/v2/plugins', '{"slug":"x"}'], ['PUT', '/wp/v2/settings', '{"title":"x"}'], ['POST', '/batch/v1', '{"requests":[]}'], ['GET', '/'], ['GET', '/odito/v1'],
      ['POST', '/wp/v2/pages', '{"title":"x"}'], ['DELETE', '/wp/v2/pages/7'], ['DELETE', '/wp/v2/media/7'], ['PATCH', '/wp/v2/pages/7', '{"title":"x"}'], ['HEAD', '/wp/v2/pages/7'], ['OPTIONS', '/odito/v1/status'],
      ['PUT', '/wp/v2/pages/7/revisions', '{"title":"x"}'], ['PUT', '/wp/v2/product/7', '{"title":"x"}'], ['GET', '/wp/v2/wp_block'], ['GET', '/WP/v2/types'], ['GET', '/odito/v1/status/'], ['GET', '//odito/v1/status'], ['GET', '/odito/v1/status\n'], ['GET', '/odito/v1/../wp/v2/users'], ['GET', '/odito-x/v1/status'],
      ['PUT', '/wp/v2/pages/7', '{"title":"x","status":"publish"}'], ['PUT', '/wp/v2/pages/7', '{"author":2}'], ['PUT', '/wp/v2/pages/7', '{"title":{"raw":"x"}}'], ['PUT', '/wp/v2/pages/7', '{}'], ['PUT', '/wp/v2/pages/7', '["title"]'], ['PUT', '/wp/v2/pages/7', ''],
      ['PUT', '/wp/v2/pages/7?status=publish', '{"title":"x"}'], ['PUT', '/wp/v2/pages/7', 'title=x', 'application/x-www-form-urlencoded'], ['PUT', '/odito/v1/seo/1', 'field=title', 'application/x-www-form-urlencoded'], ['PUT', '/odito/v1/seo/1', '{bad'],
      ['GET', '/wp/v2/pages?status=private'], ['GET', '/wp/v2/pages?_embed=1'], ['GET', '/odito/v1/status?_envelope=1'], ['GET', '/odito/v1/status', '{}'], ['PUT', '/wp/v2/media/9', '{"alt_text":"x","post":3}'],
      ['POST', '/wp/v2/media', 'x', 'application/x-php', 'attachment; filename="a.png"'], ['POST', '/wp/v2/media', 'x', 'image/png', 'attachment; filename="a.php"'], ['POST', '/wp/v2/media', 'x', 'image/png', 'attachment; filename="../a.png"'],
    ];
    const got = refusals(calls);
    calls.forEach((c, i) => assert.notEqual(got[i], '', `${c[0]} ${c[1]} ${c[2] || ''}`));
  });
});
