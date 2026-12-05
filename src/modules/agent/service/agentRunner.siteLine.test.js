import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { siteLine } from './agentRunner.js';
import { categoryMatcher } from '../tools/definitions/readTools.js';

describe('siteLine: the project address the agent is given', () => {
  test('names the origin and how to build a full URL from a path', () => {
    assert.equal(siteLine('https://naxonify.com'), 'This website is https://naxonify.com. A page named by its path (like /about) is on this website: use https://naxonify.com/about as its full URL.');
    assert.match(siteLine('https://www.shop.example/some/page?x=1'), /^This website is https:\/\/www\.shop\.example\./);
    assert.match(siteLine('shop.example'), /https:\/\/shop\.example/);
  });
  test('no line for a missing or unusable address', () => {
    for (const v of [null, '', 'localhost', 'ftp://shop.example', 'not a url']) assert.equal(siteLine(v), null, String(v));
  });
});

describe('read_issues category matching', () => {
  test('lower_snake_case matches the stored words, any case', () => {
    const rx = categoryMatcher('internal_pages');
    assert.ok(rx.test('Internal Pages')); assert.ok(rx.test('internal_pages')); assert.equal(rx.test('Internal'), false);
    assert.ok(categoryMatcher('content').test('Content'));
    assert.ok(categoryMatcher('eeat').test('EEAT'));
    assert.equal(categoryMatcher('on_page').test('Content'), false);
  });
});
