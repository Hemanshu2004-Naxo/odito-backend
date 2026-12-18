import { test } from 'node:test';
import assert from 'node:assert/strict';
import { body, validationResult } from 'express-validator';
import { withDefaultScheme } from './normalizeUrl.js';

test('withDefaultScheme adds https:// only when no scheme was typed', () => {
  assert.equal(withDefaultScheme('naxonify.in'), 'https://naxonify.in');
  assert.equal(withDefaultScheme('  www.naxonify.in/about  '), 'https://www.naxonify.in/about');
  assert.equal(withDefaultScheme('localhost:3000'), 'https://localhost:3000');
  assert.equal(withDefaultScheme('example.com:8080/x'), 'https://example.com:8080/x');
  assert.equal(withDefaultScheme('//naxonify.in'), 'https://naxonify.in');
  assert.equal(withDefaultScheme('http://naxonify.in'), 'http://naxonify.in');
  assert.equal(withDefaultScheme('HTTPS://naxonify.in'), 'HTTPS://naxonify.in');
  assert.equal(withDefaultScheme('ftp://naxonify.in'), 'ftp://naxonify.in');
  assert.equal(withDefaultScheme('javascript:alert(1)'), 'javascript:alert(1)');
  assert.equal(withDefaultScheme(''), '');
  assert.equal(withDefaultScheme(undefined), undefined);
});

// Same chain as the public Quick Audit routes (externalRoutes.js, accessibilityRoutes.js).
const quickAuditUrlChain = () => body('url')
  .customSanitizer(withDefaultScheme)
  .isURL({ protocols: ['http', 'https'], require_protocol: true })
  .withMessage('Valid HTTP or HTTPS URL is required')
  .trim()
  .notEmpty()
  .withMessage('URL cannot be empty');

async function check(url) {
  const req = { body: { url } };
  await quickAuditUrlChain().run(req);
  return { url: req.body.url, errors: validationResult(req).array().map((e) => e.msg) };
}

test('Quick Audit URL chain accepts a bare domain and hands the controller a full URL', async () => {
  assert.deepEqual(await check('naxonify.in'), { url: 'https://naxonify.in', errors: [] });
  assert.deepEqual(await check('https://naxonify.in'), { url: 'https://naxonify.in', errors: [] });
});

test('Quick Audit URL chain still rejects non-web schemes and junk', async () => {
  assert.ok((await check('ftp://naxonify.in')).errors.includes('Valid HTTP or HTTPS URL is required'));
  assert.ok((await check('javascript:alert(1)')).errors.includes('Valid HTTP or HTTPS URL is required'));
  assert.ok((await check('not a url')).errors.includes('Valid HTTP or HTTPS URL is required'));
  assert.ok((await check('')).errors.length > 0);
});
