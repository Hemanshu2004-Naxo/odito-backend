import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  MAX_SEARCH_LENGTH, escapeRegex, literalSearchPattern, literalSearchCondition, literalSearchRegExp,
} from './regexSearch.js';

test('escapeRegex escapes every metacharacter', () => {
  assert.equal(escapeRegex('a.b'), 'a\\.b');
  assert.equal(escapeRegex('('), '\\(');
  assert.equal(escapeRegex('.*+?^${}()|[]\\'), '\\.\\*\\+\\?\\^\\$\\{\\}\\(\\)\\|\\[\\]\\\\');
});

test('a.b matches only the literal text a.b', () => {
  const re = literalSearchRegExp('a.b');
  assert.equal(re.test('https://x.com/a.b/page'), true);
  assert.equal(re.test('https://x.com/axb/page'), false);
});

test('( and a+b no longer throw and match literally', () => {
  assert.doesNotThrow(() => literalSearchRegExp('('));
  assert.equal(literalSearchRegExp('(').test('price (usd)'), true);
  assert.equal(literalSearchRegExp('(').test('price usd'), false);
  assert.equal(literalSearchRegExp('a+b').test('a+b'), true);
  assert.equal(literalSearchRegExp('a+b').test('aab'), false);
});

test('plain text keeps its case-insensitive substring behaviour', () => {
  assert.deepEqual(literalSearchCondition('Blog'), { $regex: 'Blog', $options: 'i' });
  assert.equal(literalSearchRegExp('Blog').test('https://x.com/blog/post'), true);
});

test('empty input means no filter; non-strings are stringified', () => {
  assert.equal(literalSearchCondition(undefined), null);
  assert.equal(literalSearchCondition(null), null);
  assert.equal(literalSearchCondition(''), null);
  assert.deepEqual(literalSearchCondition(42), { $regex: '42', $options: 'i' });
});

test('search length is capped', () => {
  const long = 'a'.repeat(MAX_SEARCH_LENGTH + 500);
  assert.equal(literalSearchPattern(long).length, MAX_SEARCH_LENGTH);
  // A catastrophic-backtracking shape is inert once escaped and capped.
  const evil = '(a+)+$'.repeat(100);
  const re = literalSearchRegExp(evil);
  const started = Date.now();
  re.test('a'.repeat(5000) + '!');
  assert.ok(Date.now() - started < 200);
});
