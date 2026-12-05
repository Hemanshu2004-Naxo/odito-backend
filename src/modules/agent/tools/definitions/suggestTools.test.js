import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createSuggestTools, canPropose } from './suggestTools.js';

const [tool] = createSuggestTools();
const NO_WP = { connections: { wordpress: { connected: false, bridgeInstalled: false, bridgeVersion: null } } };
const call = { urls: { pageUrl: 'https://krishna.example/age-limit-for-lasik-surgery' } };
const input = (over = {}) => ({ pageUrl: 'https://krishna.example/age-limit-for-lasik-surgery', field: 'meta_description', value: '  Wondering if you are too old for LASIK?   Learn what age limits apply. ', currentValue: 'Is there an age limit for LASIK surgery? '.repeat(10), reason: 'The current one is 166 characters and gets cut off.', ...over });

describe('suggest_change (no WordPress: a card with Copy + Connect WordPress)', () => {
  test('needs no connection, changes nothing, returns one ready-to-paste value (whitespace tidied, sizes capped)', async () => {
    assert.deepEqual(tool.requires, []); assert.equal(tool.kind, 'draft');
    const r = await tool.handler(NO_WP, input(), call);
    assert.equal(r.value, 'Wondering if you are too old for LASIK? Learn what age limits apply.');
    assert.equal(r.chars, r.value.length); assert.equal(r.fieldLabel, 'Meta description'); assert.equal(r.apply, 'manual');
    assert.ok(r.currentValue.length <= 200, 'kept short so the result fits the step preview the chat reads');
    assert.ok(JSON.stringify(r).length < 1000);
  });
  test('with WordPress + Bridge 1.5.0+: titles/meta/alt are still suggested first (like -> change log); canonical refuses', async () => {
    const wp = { connections: { wordpress: { connected: true, bridgeInstalled: true, bridgeVersion: '1.7.0' } } };
    assert.equal(canPropose(wp), true);
    const r = await tool.handler(wp, input(), call);
    assert.equal(r.apply, 'like_to_propose');
    assert.equal(r.suggestionId, null, 'outside a run nothing is stored');
    await assert.rejects(tool.handler(wp, input({ field: 'canonical', value: 'https://krishna.example/a' }), call), (e) => e.code === 'NOT_AVAILABLE');
    assert.equal(canPropose({ connections: { wordpress: { connected: true, bridgeInstalled: true, bridgeVersion: '1.4.0' } } }), false);
  });
  test('inside a run the suggestion is stored for the chat card and its id returned', async () => {
    const saved = [];
    const [t2] = createSuggestTools({ createSuggestion: async (args) => { saved.push(args); return { _id: 'a'.repeat(24) }; } });
    const ctx = { ...NO_WP, projectId: 'p'.repeat(24), runId: 'b'.repeat(24) };
    const r = await t2.handler(ctx, input(), call);
    assert.equal(r.suggestionId, 'a'.repeat(24));
    assert.equal(saved[0].runId, 'b'.repeat(24));
    assert.equal(saved[0].value, r.value);
    assert.equal(saved[0].field, 'meta_description');
  });
  test('per-field limits and checks', async () => {
    await assert.rejects(tool.handler(NO_WP, input({ value: 'x'.repeat(171) }), call), (e) => e.code === 'INVALID_INPUT');
    await assert.rejects(tool.handler(NO_WP, input({ field: 'meta_title', value: 'y'.repeat(71) }), call), (e) => e.code === 'INVALID_INPUT');
    await assert.rejects(tool.handler(NO_WP, input({ field: 'image_alt', value: 'A doctor' }), call), (e) => e.code === 'INVALID_INPUT');
    await assert.rejects(tool.handler(NO_WP, input({ field: 'canonical', value: '/relative' }), call), (e) => e.code === 'INVALID_INPUT');
    const alt = await tool.handler(NO_WP, input({ field: 'image_alt', value: 'A doctor checks a patient\'s eyes', imageUrl: 'https://krishna.example/a.webp' }), call);
    assert.equal(alt.imageUrl, 'https://krishna.example/a.webp');
  });
});

test('apply route: WordPress plugin, the Wix homepage title/description, otherwise manual', async () => {
  const { applyRoute, samePage } = await import('./suggestTools.js');
  const HOME = 'https://samir.wixsite.com/vibrant-online-store';
  const wix = { connections: { wordpress: { connected: false }, wix: { connected: true, homepageUrl: HOME, siteUrl: HOME } } };
  assert.equal(applyRoute(wix, 'meta_description', `${HOME}/`), 'wix');
  assert.equal(applyRoute(wix, 'meta_title', 'https://SAMIR.wixsite.com/vibrant-online-store#top'), 'wix');
  assert.equal(applyRoute(wix, 'meta_title', `${HOME}/blog`), 'wix', 'any page on the Wix site');
  assert.equal(applyRoute(wix, 'meta_title', `${HOME}/product-page/baseball-cap`), 'wix');
  assert.equal(applyRoute(wix, 'meta_title', 'https://samir.wixsite.com/vibrant-online-store-2/blog'), 'manual', 'another free Wix site on the same host');
  assert.equal(applyRoute(wix, 'meta_title', 'https://other.example/blog'), 'manual');
  assert.equal(applyRoute(wix, 'image_alt', HOME), 'manual');
  assert.equal(applyRoute({ connections: { wix: { connected: false, homepageUrl: null } } }, 'meta_title', HOME), 'manual');
  assert.equal(applyRoute({ connections: { wordpress: { connected: true, bridgeInstalled: true, bridgeVersion: '1.7.0' } } }, 'image_alt', 'https://a.example/'), 'wordpress');
  assert.equal(samePage('https://a.example/x?y=1', 'https://a.example/x'), false);
});
