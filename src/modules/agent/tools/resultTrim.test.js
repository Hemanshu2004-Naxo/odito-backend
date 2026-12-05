import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { trimToolResult, requestRefs, pathOf, imageKey, capToChars } from './resultTrim.js';

const ok = (obj) => ({ content: JSON.stringify(obj), isError: false, code: 'OK' });
const body = (env) => JSON.parse(env.content);
const refs = requestRefs('Please help me add alt text to these 2 images:\n• hero.webp (on the home page)\n• team-photo.jpg (on /contact-us)');

describe('requestRefs / pathOf / imageKey', () => {
  test('pages and image names come from the request text', () => {
    assert.deepEqual(refs.pages.sort(), ['/', '/contact-us/']);
    assert.deepEqual(refs.images.sort(), ['hero', 'team-photo']);
  });
  test('the same page or image matches at any form or WordPress size', () => {
    assert.equal(pathOf('https://www.shop.example/About?x=1'), '/about/');
    assert.equal(pathOf('https://shop.example'), '/');
    assert.equal(imageKey('https://shop.example/wp-content/uploads/2024/hero-300x200.webp'), 'hero');
    assert.equal(imageKey('team-photo-scaled.jpg'), 'team-photo');
  });
});

describe('read_page_seo', () => {
  const page = {
    pageUrl: 'https://shop.example/contact-us', postId: 7, postType: 'page', seoPlugin: 'yoast', title: 'Contact', metaDescription: 'Call us.', canonical: 'https://shop.example/contact-us',
    faqPairs: [{ question: 'Q?', answer: 'A.' }],
    images: [
      { src: 'https://shop.example/u/team-photo-1024x683.jpg', alt: '', altState: 'empty', attachmentId: 11 },
      { src: 'https://shop.example/u/logo.png', alt: 'Logo', altState: 'present', attachmentId: 12 },
      { src: 'https://shop.example/u/banner.webp', alt: '', altState: 'empty', attachmentId: 13 },
    ],
    imagesSource: 'crawl', imagesCrawledAt: '2026-11-30T00:00:00Z',
  };
  test('alt focus: only the named images, no FAQ / canonical / meta description', () => {
    const r = body(trimToolResult('read_page_seo', ok(page), { focus: 'alt', refs }));
    assert.deepEqual(r.images.map((i) => i.attachmentId), [11]);
    assert.equal(r.otherImages, '2 other images on this page left out');
    for (const k of ['faqPairs', 'canonical', 'metaDescription']) assert.equal(r[k], undefined);
    assert.equal(r.title, 'Contact'); assert.equal(r.postId, 7);
  });
  test('alt focus with no matching image name keeps every image (never an empty list by mistake)', () => {
    const r = body(trimToolResult('read_page_seo', ok(page), { focus: 'alt', refs: { pages: [], images: ['nothing-like-it'] } }));
    assert.equal(r.images.length, 3);
  });
  test('title focus drops images and FAQ pairs', () => {
    const r = body(trimToolResult('read_page_seo', ok(page), { focus: 'title', refs }));
    assert.equal(r.images, undefined); assert.equal(r.faqPairs, undefined); assert.equal(r.title, 'Contact'); assert.equal(r.metaDescription, 'Call us.');
  });
  test('general focus leaves the result as it is', () => {
    const env = ok(page);
    assert.equal(trimToolResult('read_page_seo', env, { focus: 'general', refs }), env);
  });
});

describe('read_issues', () => {
  const issues = ['/', '/contact-us', '/blog', '/blog/a'].map((p, i) => ({ issue_code: 'image_alt_missing', rule_id: 'image_alt_missing', severity: 'low', category: 'images', page_url: `https://shop.example${p}`, issue_message: `m${i}`, detected_value: null, expected_value: null }));
  test('filters to the named pages, slims repeated fields, says how many were left out', () => {
    const r = body(trimToolResult('read_issues', ok({ issues, returned: 4, total: 4 }), { focus: 'alt', refs }));
    assert.deepEqual(r.issues.map((i) => i.page_url), ['https://shop.example/', 'https://shop.example/contact-us']);
    assert.equal(r.issues[0].rule_id, undefined); assert.equal(r.issues[0].category, undefined);
    assert.match(r.filtered, /^2 issues/);
  });
  test('no named page matches: every issue stays', () => {
    const r = body(trimToolResult('read_issues', ok({ issues, returned: 4, total: 4 }), { focus: 'general', refs: { pages: ['/nope/'], images: [] } }));
    assert.equal(r.issues.length, 4); assert.equal(r.filtered, undefined);
  });
});

describe('caps and pass-through', () => {
  test('capToChars cuts the biggest list and says "X more items"', () => {
    const rows = Array.from({ length: 500 }, (_, i) => ({ key: `query number ${i}`, clicks: i, impressions: i * 10 }));
    const r = capToChars({ dimension: 'query', rows }, 4000);
    assert.ok(JSON.stringify(r).length <= 4000);
    assert.equal(r.truncated, `${500 - r.rows.length} more items`);
    assert.ok(r.rows.length > 10);
  });
  test('read_search_console keeps at most 50 rows', () => {
    const rows = Array.from({ length: 80 }, (_, i) => ({ key: `q${i}`, clicks: i }));
    const r = body(trimToolResult('read_search_console', ok({ dimension: 'query', rows }), {}));
    assert.equal(r.rows.length, 50); assert.equal(r.truncated, '30 more items');
  });
  test('error results, propose_* and draft results are never touched', () => {
    const err = { content: '{"error":{"code":"NOT_AVAILABLE"}}', isError: true, code: 'NOT_AVAILABLE' };
    assert.equal(trimToolResult('read_issues', err, { refs }), err);
    const prop = ok({ changeId: 'a'.repeat(24), before: 'x'.repeat(30000) });
    assert.equal(trimToolResult('propose_image_alt', prop, { maxChars: 2000 }), prop);
    const draft = ok({ draftId: 'b'.repeat(24), text: 'Thanks!' });
    assert.equal(trimToolResult('draft_review_reply', draft, {}), draft);
  });
});
