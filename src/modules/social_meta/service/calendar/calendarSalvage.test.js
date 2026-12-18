import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import { validateCalendarBatch } from './calendarOutputSchema.js';
import { salvageSlots, templateEntry, scrubText, SALVAGE_NOTES } from './calendarSalvage.js';
import { validRawStrategy, validRawCalendarItem } from '../../testSupport/aiStrategyFixtures.js';

/** Pure tests: a calendar batch is never lost on Odito's own checks (owner rule 2026-12-14). */

const SLOTS = [
  { index: 0, date: '2026-10-05', dayOfWeek: 'monday', pillar: 'Dental tips', platforms: null },
  { index: 1, date: '2026-10-07', dayOfWeek: 'wednesday', pillar: 'Meet the team', platforms: null },
  { index: 2, date: '2026-10-09', dayOfWeek: 'friday', pillar: 'Offers', platforms: ['facebook', 'instagram'] },
];
const asSlot = (s) => ({ index: s.index, fixedPlatforms: s.platforms, choices: s.platforms ? null : ['facebook', 'instagram'] });
const raw = (per = () => ({})) => ({ items: SLOTS.map((s) => validRawCalendarItem(asSlot(s), per(s))) });
const checkCtx = (over = {}) => (slots) => ({
  slots, selectedPlatforms: ['facebook', 'instagram'], strategy: validRawStrategy(),
  catalog: { businessModel: null, services: new Map(), products: new Map() },
  prohibitedPhrases: ['guaranteed results'], allowedFactsText: 'Acme Dental. Free first check-up.', usedTopics: new Set(), lenientScenes: true, ...over,
});

describe('validator: unknown asset types are cleaned, never refused', () => {
  test('S1: the 2026-12-14 failure (one unknown asset type) no longer refuses the post', () => {
    const r = validateCalendarBatch(raw((s) => (s.index === 2 ? { requiredAssets: ['drone_footage', 'logo'] } : {})), checkCtx()(SLOTS));
    assert.equal(r.ok, true, JSON.stringify(r.errors));
    assert.deepEqual(r.items[2].requiredAssets, ['logo']);
    assert.ok(r.adjusted.some((a) => /requiredAssets: unknown asset types removed/.test(a)));
  });
});

describe('salvageSlots', () => {
  test('S2: a post failing many checks is REPAIRED (not replaced) and marked for review', () => {
    const bad = raw((s) => (s.index === 0 ? {
      callouts: ['this callout is far too long to print on a design'], badge: 'way too many words here', subline: 'Zebra parachutes over Mars',
      requiredAssets: ['hologram'], primaryCta: '', topic: '', caption: 'Brush twice a day #smile. We have trending tips. Free first check-up.', hookRef: 99,
    } : {}));
    const { items, report } = salvageSlots(bad, [SLOTS[0]], checkCtx());
    assert.equal(report[0].how, 'repaired');
    const it = items[0];
    assert.equal(it.requiresReview, true);
    assert.equal(it.approvalNotes, SALVAGE_NOTES.repaired);
    assert.ok(it.topic && it.primaryCta);
    assert.doesNotMatch(it.caption, /#|trending/);
    assert.deepEqual(it.requiredAssets, []);
  });

  test('S2b: fuzz - random bad values in every field never stop a batch', () => {
    const BAD = [undefined, null, '', 42, 'x'.repeat(5000), ['hologram'], { $ne: 1 }, 'Buy now', 'This is trending and viral', 'Call 9876543210 for 50% off', 'guaranteed results', '#tag in text', 'bad\u0000char', [], ['#ok', '#ok', 'nohash']];
    const fields = Object.keys(validRawCalendarItem(asSlot(SLOTS[0])));
    let seed = 7;
    const rnd = (n) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };
    for (let run = 0; run < 300; run += 1) {
      const answer = raw(() => Object.fromEntries(Array.from({ length: 1 + rnd(6) }, () => [fields[rnd(fields.length)], BAD[rnd(BAD.length)]])));
      const { items } = salvageSlots(answer, SLOTS, checkCtx());
      assert.equal(items.length, 3, `run ${run}`);
      assert.deepEqual(items.map((i) => i.slot), [0, 1, 2]);
    }
  });

  test('S3: a slot the AI never answered gets a TEMPLATE post from the strategy that passes every check', () => {
    const { items, report } = salvageSlots({ items: [] }, SLOTS, checkCtx());
    assert.deepEqual(report.map((r) => r.how), ['template', 'template', 'template']);
    assert.equal(new Set(items.map((i) => i.topic.toLowerCase())).size, 3, 'every topic is its own');
    for (const it of items) {
      assert.equal(it.requiresReview, true);
      assert.equal(it.approvalNotes, SALVAGE_NOTES.template);
      assert.ok(it.caption.length > 10);
      assert.ok(it.creativeDirection.startsWith('Scene:'));
    }
    assert.equal(items[2].platformContent.length, 2, 'a both-platforms slot gets copy for each platform');
  });

  test('S4: garbage answers (not JSON, wrong shapes) still finish every slot', () => {
    for (const answer of [null, 'not json', { items: 'x' }, { items: [null, 42, { slot: 'zero' }] }]) {
      const { items } = salvageSlots(answer, SLOTS, checkCtx());
      assert.equal(items.length, 3);
    }
  });

  test('S5: topics already planned in earlier batches are never reused', () => {
    const used = new Set(['brushing basics', 'brushing basics: a closer look']);
    const { items } = salvageSlots(raw(() => ({ topic: 'Brushing basics' })), SLOTS, checkCtx({ usedTopics: used }));
    const topics = items.map((i) => i.topic.toLowerCase());
    assert.equal(new Set(topics).size, 3);
    assert.ok(topics.every((t) => !used.has(t)));
  });

  test('S6: a banned phrase or unsupported figure is removed sentence by sentence', () => {
    const honesty = { banned: ['guaranteed results'], facts: 'Acme Dental.' };
    assert.equal(scrubText('Smile more. Get guaranteed results today! Visit us.', honesty), 'Smile more. Visit us.');
    const { items } = salvageSlots(raw(() => ({ caption: 'Smile more. Get guaranteed results today! Book a visit.' })), [SLOTS[0]], checkCtx());
    assert.doesNotMatch(items[0].caption, /guaranteed results/i);
  });

  test('S7: the template uses only strategy text', () => {
    const e = templateEntry(SLOTS[0], checkCtx()([SLOTS[0]]));
    assert.equal(e.format, 'static_post');
    assert.equal(e.serviceId, null);
    assert.equal(e.productId, null);
  });
});
