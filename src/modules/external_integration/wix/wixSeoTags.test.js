import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  mergeTitleDescription, parseHead, matchHomepage, reconcileDraftAndLive, titleAndDescription, tagKey, explainConflicts, WixTagError,
} from './wixSeoTags.js';

const OG_IMAGE = { type: 'meta', props: { property: 'og:image', content: 'https://static.wixstatic.com/hero.jpg' }, custom: false, disabled: false };
const ROBOTS = { type: 'meta', props: { name: 'robots', content: 'index, follow' } };
const CUSTOM = { type: 'meta', props: { name: 'theme-color', content: '#ff0000' }, custom: true };
const LD = { type: 'script', props: { type: 'application/ld+json' }, children: '{"@type":"Store","name":"Vibrant"}' };

describe('mergeTitleDescription', () => {
  test('keeps every other override exactly (order, custom, disabled, props) and replaces only title + description', () => {
    const existing = [
      OG_IMAGE,
      { type: 'title', children: 'Old title', custom: false },
      CUSTOM,
      { type: 'meta', props: { name: 'description', content: 'Old description', 'data-x': '1' } },
      { ...ROBOTS, disabled: true },
      LD,
    ];
    const out = mergeTitleDescription(existing, { title: 'New title', description: 'New description' });
    assert.equal(out.length, existing.length);
    assert.deepEqual(out[0], OG_IMAGE);
    assert.deepEqual(out[1], { type: 'title', children: 'New title', custom: false });
    assert.deepEqual(out[2], CUSTOM);
    assert.deepEqual(out[3], { type: 'meta', props: { name: 'description', content: 'New description', 'data-x': '1' } });
    assert.deepEqual(out[4], { ...ROBOTS, disabled: true });
    assert.deepEqual(out[5], LD);
    assert.equal(existing[1].children, 'Old title', 'input not mutated');
  });

  test('an inheriting page (no overrides) gets only a title and a description: everything else keeps inheriting', () => {
    assert.deepEqual(mergeTitleDescription([], { title: 'T', description: 'D' }), [
      { type: 'title', children: 'T' },
      { type: 'meta', props: { name: 'description', content: 'D' } },
    ]);
  });

  test('appends only the missing one when the page overrides just one of them', () => {
    const out = mergeTitleDescription([OG_IMAGE, { type: 'title', children: 'x' }], { title: 'T', description: 'D' });
    assert.deepEqual(out.map(tagKey), ['meta:property:og:image', 'title', 'meta:name:description']);
  });

  test('refuses a disabled title / description and duplicates instead of guessing', () => {
    assert.throws(() => mergeTitleDescription([{ type: 'title', children: 'x', disabled: true }], { title: 'T', description: 'D' }), (e) => e instanceof WixTagError && e.code === 'TITLE_TAG_DISABLED');
    assert.throws(() => mergeTitleDescription([{ type: 'meta', props: { name: 'description', content: 'a' }, disabled: true }], { title: 'T', description: 'D' }), (e) => e.code === 'DESCRIPTION_TAG_DISABLED');
    assert.throws(() => mergeTitleDescription([{ type: 'title', children: 'a' }, { type: 'title', children: 'b' }], { title: 'T', description: 'D' }), (e) => e.code === 'DUPLICATE_TITLE_TAG');
  });
});

describe('parseHead / titleAndDescription', () => {
  test('reads title, description, canonical, og tags and structured data (entities decoded, whitespace collapsed)', () => {
    const head = parseHead(`<html><head><title> Vibrant &amp; Co |  Home </title>
      <meta name="description" content="Bright  things">
      <meta property="og:image" content="https://static.wixstatic.com/hero.jpg">
      <link rel="canonical" href="https://www.vibrant.example">
      <script type="application/ld+json">{"name":"Vibrant","@type":"Store"}</script></head><body></body></html>`);
    assert.equal(head.title, 'Vibrant & Co | Home');
    assert.equal(head.description, 'Bright things');
    assert.equal(head.canonical, 'https://www.vibrant.example');
    assert.deepEqual(head.values('script:ld+json'), ['{"@type":"Store","name":"Vibrant"}']);
  });

  test('titleAndDescription ignores disabled tags and unwraps resolvedTags entries', () => {
    assert.deepEqual(titleAndDescription([{ tag: { type: 'title', children: 'A' }, source: 'X' }, { type: 'meta', props: { name: 'description', content: 'B' }, disabled: true }]), { title: 'A', description: null });
  });
});

describe('matchHomepage', () => {
  const HOME = 'https://www.vibrant.example';
  const item = (itemId, canonical) => ({ itemId, tags: [], resolvedTags: [{ tag: { type: 'link', props: { rel: 'canonical', href: canonical } } }] });

  test('matches by the resolved canonical, confirmed by the public HTML', () => {
    const m = matchHomepage({ items: [item('abc12', `${HOME}/about`), item('c1dmp', `${HOME}/`)], homeUrl: HOME, html: '"routes":{"./":{"type":"Static","pageId":"c1dmp"}}' });
    assert.equal(m.itemId, 'c1dmp');
    assert.equal(m.evidence.length, 2);
  });

  test('refuses when the two signals disagree, and when nothing matches', () => {
    assert.throws(() => matchHomepage({ items: [item('a1', HOME), item('b2', `${HOME}/x`)], homeUrl: HOME, html: '"homePageId":"b2"' }), (e) => e.code === 'HOMEPAGE_SIGNALS_DISAGREE');
    assert.throws(() => matchHomepage({ items: [item('a1', `${HOME}/a`)], homeUrl: HOME, html: '' }), (e) => e.code === 'HOMEPAGE_NOT_MATCHED');
    assert.throws(() => matchHomepage({ items: [item('a1', HOME), item('b2', HOME)], homeUrl: HOME, html: '' }), (e) => e.code === 'HOMEPAGE_AMBIGUOUS');
  });

  test('falls back to the HTML signal when Wix gives no canonical', () => {
    assert.equal(matchHomepage({ items: [{ itemId: 'zz9', tags: [] }, { itemId: 'q1', tags: [] }], homeUrl: HOME, html: '"mainPageId":"zz9"' }).itemId, 'zz9');
  });
});

describe('reconcileDraftAndLive', () => {
  const live = (extra = '') => parseHead(`<head><title>Home</title><meta name="description" content="Desc">
    <meta property="og:image" content="https://static.wixstatic.com/hero.jpg"><meta name="robots" content="index, follow">
    <link rel="canonical" href="https://www.vibrant.example">${extra}</head>`);
  const resolved = [
    { tag: { type: 'title', children: 'Home' } },
    { tag: { type: 'meta', props: { name: 'description', content: 'Desc' } } },
    { tag: OG_IMAGE },
    { tag: ROBOTS },
    { tag: { type: 'link', props: { rel: 'canonical', href: 'https://www.vibrant.example/' } } },
  ];

  test('safe when every tag the write would re-publish is already live', () => {
    const r = reconcileDraftAndLive({ tags: [OG_IMAGE], resolvedTags: resolved }, live());
    assert.equal(r.safe, true);
    assert.ok(r.checked >= 3);
  });

  test('a draft-only override (saved, not published) is a conflict', () => {
    const r = reconcileDraftAndLive({ tags: [{ type: 'meta', props: { property: 'og:image', content: 'https://static.wixstatic.com/NEW.jpg' } }], resolvedTags: resolved }, live());
    assert.equal(r.safe, false);
    assert.equal(r.conflicts[0].reason, 'draft_live_differ');
  });

  test('a live-only tag (published, unknown to the draft) is a conflict', () => {
    const r = reconcileDraftAndLive({ tags: [], resolvedTags: resolved }, live('<meta name="twitter:card" content="summary">'));
    assert.deepEqual(r.conflicts.map((c) => [c.key, c.reason]), [['meta:name:twitter:card', 'live_only']]);
    assert.match(explainConflicts(r.conflicts), /twitter:card/);
  });

  test('an inherited tag with a different live value is a conflict; derived og:title is not compared', () => {
    const r = reconcileDraftAndLive({ tags: [], resolvedTags: [...resolved, { tag: { type: 'meta', props: { property: 'og:title', content: 'Other' } } }] }, live('<meta property="og:title" content="Home">'));
    assert.equal(r.safe, true);
    const r2 = reconcileDraftAndLive({ tags: [], resolvedTags: resolved.map((x) => (tagKey(x.tag) === 'meta:name:robots' ? { tag: { ...ROBOTS, props: { name: 'robots', content: 'noindex' } } } : x)) }, live());
    assert.deepEqual(r2.conflicts.map((c) => c.key), ['meta:name:robots']);
  });

  test('without resolved tags the result is flagged limited', () => {
    assert.equal(reconcileDraftAndLive({ tags: [], resolvedTags: null }, live()).limited, true);
  });
});
