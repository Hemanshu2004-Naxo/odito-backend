/**
 * The creative direction of a calendar post (2026-12-08): the AI plans ONE concrete picture (scene + style) and the code writes the
 * direction from it; weak ideas are sent back with their reason. Pure tests: no database, no AI.
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { sceneProblems, weakDirection, directionFromScene, CREATIVE_DIRECTION_RULE } from './creativeDirection.js';
import { buildCalendarToolSchema, validateCalendarBatch } from './calendarOutputSchema.js';
import { buildSystemPrompt } from './calendarPromptBuilder.js';
import { buildPostDetailSystemPrompt } from './v5/postDetailPrompt.js';
import { approvedDirection } from '../aiDesign/approvedInputs.js';
import { validRawStrategy, validRawCalendarItem } from '../../testSupport/aiStrategyFixtures.js';

const GOOD = { object: 'a glossy 3D search-result card', action: 'its description line is an empty grey bar while a cursor hovers over it', setting: 'floating above a bright desk' };

describe('sceneProblems: a strong picture idea passes, weak ones are named', () => {
  test('the good examples pass', () => {
    assert.deepEqual(sceneProblems(GOOD), []);
    assert.deepEqual(sceneProblems({ object: 'a phone', action: 'shows a spinning loading ring as a stopwatch beside it ticks', setting: 'on a white table' }), []);
    assert.deepEqual(sceneProblems({ object: 'a 3D chain', action: 'one link snaps open, the two ends pulling apart', setting: 'on a clean studio floor' }), []);
  });

  const cases = [
    ['the off-white "clean single image"', { object: 'a clean single image', action: 'off-white background with a navy headline', setting: 'simple sans-serif type' }, /type or layout/],
    ['a generic notebook', { object: 'a notebook and pen', action: 'lying open on the desk with nothing on it', setting: 'a desk' }, /explains nothing/],
    ['people at a laptop', { object: 'a hand on a mouse', action: 'people looking at a laptop together in a row', setting: 'an office' }, /stock cliché/],
    ['writing in the picture', { object: 'a shop window', action: 'a sign saying open late tonight hangs inside', setting: 'a street' }, /writing inside the picture/],
    ['a mood instead of an action', { object: 'a desk lamp', action: 'calm and modern', setting: 'an office' }, /a mood|VISIBLY/],
    ['a fake dashboard', { object: 'a laptop', action: 'showing a dashboard with rising charts', setting: 'a desk' }, /stock cliché/],
  ];
  for (const [name, scene, pattern] of cases) {
    test(name, () => assert.match(sceneProblems(scene, 'items[0].scene').join(' | '), pattern));
  }

  test('normal SEO pictures are not flagged (the 2026-12-08 run stopped on words like these)', () => {
    for (const scene of [
      { object: 'a glossy 3D map-pin icon', action: 'drops onto a small isometric city as a route lights up to it', setting: 'on a bright studio surface' },
      { object: 'a 3D browser tab', action: 'its page title bar glows in the brand colour while the other tabs stay grey', setting: 'floating over a desk' },
      { object: 'a shop front with the business logo', action: 'its door swings open as a phone beside it shows a map route arriving', setting: 'on a sunny street' },
      { object: 'a stack of 3D heading blocks', action: 'H1 block clicks into place on top of the smaller ones', setting: 'on a clean studio floor' },
    ]) assert.deepEqual(sceneProblems(scene), [], JSON.stringify(scene));
  });

  test('a negated mention is not held against the scene', () => {
    assert.deepEqual(sceneProblems({ ...GOOD, setting: 'floating above a bright desk, no people at laptops' }), []);
  });
});

describe('the direction text is written by code', () => {
  test('scene first, then the style and the colour rule; fits 360', () => {
    const d = directionFromScene(GOOD, '3d_render');
    assert.equal(d, 'Scene: a glossy 3D search-result card - its description line is an empty grey bar while a cursor hovers over it - floating above a bright desk. Style: 3D render, vivid colour with the brand colours as accents.');
    assert.ok(directionFromScene({ object: 'o'.repeat(80), action: 'a '.repeat(50), setting: 's'.repeat(80) }, 'photo').length <= 360);
  });

  test('weakDirection catches the type-only free text, keeps a real picture', () => {
    assert.match(weakDirection('Clean single image. Off-white background, dark navy headline, simple sans-serif type.'), /style words|type or an empty background/);
    assert.equal(weakDirection('Clean, bright photo of the clinic'), null);
  });
});

describe('v4 calendar: the scene becomes the creative direction', () => {
  const SLOT = { index: 0, date: '2026-10-05', dayOfWeek: 'monday', pillar: 'Dental tips', platforms: null };
  const ctx = () => ({
    slots: [SLOT], selectedPlatforms: ['facebook', 'instagram'], strategy: validRawStrategy(),
    catalog: { businessModel: null, services: new Map(), products: new Map() }, prohibitedPhrases: [], allowedFactsText: 'Acme Dental.', usedTopics: new Set(),
  });
  const raw = (over) => {
    const it = validRawCalendarItem({ index: 0, fixedPlatforms: null, choices: ['facebook', 'instagram'] }, over);
    // a free-text direction (the older answer shape) only counts when there is no scene
    if (!('scene' in over)) delete it.scene;
    return { items: [it] };
  };

  test('the tool asks for scene + pictureStyle, not a free creativeDirection', () => {
    const item = buildCalendarToolSchema().properties.items.items;
    assert.ok(item.required.includes('scene') && item.required.includes('pictureStyle'));
    assert.ok(!item.required.includes('creativeDirection'));
    assert.deepEqual(item.properties.pictureStyle.enum, ['3d_render', 'photo', 'photo_object', 'flat_illustration']);
  });

  test('a good scene is saved as the direction', () => {
    const r = validateCalendarBatch(raw({ scene: GOOD, pictureStyle: 'photo' }), ctx());
    assert.equal(r.ok, true, JSON.stringify(r.errors));
    assert.match(r.items[0].creativeDirection, /^Scene: a glossy 3D search-result card - .* Style: photo, vivid colour/);
  });

  test('an unknown style becomes 3D render (adjusted, not refused)', () => {
    const r = validateCalendarBatch(raw({ scene: GOOD, pictureStyle: 'flat_graphic' }), ctx());
    assert.equal(r.ok, true);
    assert.match(r.items[0].creativeDirection, /Style: 3D render/);
    assert.ok(r.adjusted.some((a) => /pictureStyle/.test(a)));
  });

  test('a weak scene is refused with its reason (that post is written again)', () => {
    const r = validateCalendarBatch(raw({ scene: { object: 'a notebook', action: 'open on a plain background', setting: 'a desk' }, pictureStyle: '3d_render' }), ctx());
    assert.equal(r.ok, false);
    assert.match(r.errors.join(' | '), /items\[0\]\.scene.*explains nothing/);
  });

  test('the old "off-white, sans-serif" free text is refused; a real free-text picture is still kept', () => {
    const bad = validateCalendarBatch(raw({ creativeDirection: 'Clean single image. Off-white background, dark navy headline, simple sans-serif type.' }), ctx());
    assert.equal(bad.ok, false);
    assert.match(bad.errors.join(' | '), /items\[0\]\.scene: .*(not a picture|only style words)/);
    const ok = validateCalendarBatch(raw({ creativeDirection: 'Clean, bright photo of the clinic' }), ctx());
    assert.equal(ok.ok, true);
  });

  test('a rewrite (lenientScenes) ACCEPTS a weaker idea with a note - taste never stops a calendar; a missing action still fails', () => {
    const weak = { scene: { object: 'a notebook', action: 'open on a desk with a sign saying SEO', setting: 'a desk' }, pictureStyle: '3d_render' };
    const r = validateCalendarBatch(raw(weak), { ...ctx(), lenientScenes: true });
    assert.equal(r.ok, true, JSON.stringify(r.errors));
    assert.match(r.adjusted.join(' | '), /accepted after a rewrite/);
    assert.match(r.items[0].creativeDirection, /^Scene: a notebook/);
    const missing = validateCalendarBatch(raw({ scene: { object: 'a phone', action: 'glows', setting: '' }, pictureStyle: 'photo' }), { ...ctx(), lenientScenes: true });
    // retry once, then a safe concrete default (2026-12-09): an unusable scene after the rewrite never stops the calendar
    assert.equal(missing.ok, true, JSON.stringify(missing.errors));
    assert.match(missing.adjusted.join(' | '), /safe default scene was used/);
    assert.match(missing.items[0].creativeDirection, /^Scene: /);
    const first = validateCalendarBatch(raw({ scene: { object: 'a phone', action: 'glows', setting: '' }, pictureStyle: 'photo' }), ctx());
    assert.equal(first.ok, false, 'the first answer is still refused, so the model is asked once more');
    assert.match(first.errors.join(' | '), /scene\.action|scene\.setting/);
  });

  test('a rewrite clears a made-up service link instead of failing', () => {
    const r = validateCalendarBatch(raw({ scene: GOOD, serviceId: '0123456789abcdef01234567' }), { ...ctx(), lenientScenes: true });
    assert.equal(r.ok, true, JSON.stringify(r.errors));
    assert.equal(r.items[0].serviceId ?? null, null);
    assert.match(r.adjusted.join(' | '), /serviceId: is not one of the supplied services; cleared/);
  });

  test('neither a scene nor a direction: refused', () => {
    const r = validateCalendarBatch(raw({ creativeDirection: '' }), ctx());
    assert.equal(r.ok, false);
    assert.match(r.errors.join(' | '), /scene: must be an object/);
  });
});

describe('the prompts carry the picture rule', () => {
  test('v4 no longer asks for a typographic treatment', () => {
    const s = buildSystemPrompt();
    assert.doesNotMatch(s, /typographic \/ editorial treatment/);
    assert.ok(s.includes(CREATIVE_DIRECTION_RULE));
  });
  test('v5 uses the same rule', () => assert.ok(buildPostDetailSystemPrompt().includes(CREATIVE_DIRECTION_RULE)));
});

describe('the design step builds the planned scene', () => {
  test('a "Scene:" direction is the picture to make; an old one is only a hint', () => {
    const planned = approvedDirection({ coverText: 'Check your descriptions', creativeDirection: directionFromScene(GOOD, '3d_render') });
    assert.match(planned, /PLANNED PICTURE .* build this scene/);
    const old = approvedDirection({ coverText: 'Check your descriptions', creativeDirection: 'Off-white background, simple type' });
    assert.match(old, /hint for colours and mood only/);
  });
});
