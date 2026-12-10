/**
 * The calendar's DESIGN PLAN (2026-12-09): concrete scenes, structured design fields, the code checks on them, the approval key, and the
 * "Upgrade creative direction" prompt + validator. Pure: no AI (mocked answers), no database.
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  sceneCheck, applySceneCheck, defaultScene, sceneUnrelated, styleWordsOnly, weakDirection, pictureStyleFor, CREATIVE_DIRECTION_RULE,
} from './creativeDirection.js';
import { validateDesignPlan, printedExtrasOf, inHeadline, DESIGN_PLAN_RULE } from './designPlan.js';
import { printedKeyOf, designInputsOf, approvalProblem, webAddressNote } from './postApproval.js';
import { upgradeToolSchema, upgradeUserPrompt, validateUpgrade, UPGRADE_SYSTEM } from './designPlanUpgrade.js';
import { buildSystemPrompt } from './calendarPromptBuilder.js';

const HEADLINE = 'Search results change over time';
const POST = {
  format: 'static_post', headline: HEADLINE, slideTexts: [], topic: 'Why rankings move', cta: 'Book a free audit',
  caption: 'Search results change over time as Google updates its index. Check your page titles every month. Book a free audit to see where you stand.',
  brief: 'Explain why rankings move and what to check monthly.',
  scene: { object: 'a 3D search result card', action: 'slides down a stack of results as a clock hand sweeps behind it', setting: 'on a glowing brand-blue backdrop' },
  pictureStyle: '3d_render',
};
const run = (entry, post = POST, opts = {}) => {
  const errors = []; const adjusted = [];
  const plan = validateDesignPlan(entry, post, { path: 'items[0]', fail: (p, m) => errors.push(`${p}: ${m}`), adjusted, allowedFactsText: 'Free first audit for new clients.', ...opts });
  return { plan, errors, adjusted };
};

describe('the calendar prompt asks for a concrete scene', () => {
  test('rule 11 (typographic, no imagery) is gone; the scene rule, the cliche ban and 3 good / 3 bad examples are in', () => {
    const sys = buildSystemPrompt();
    assert.doesNotMatch(sys, /typographic design with no imagery|no imagery at all/i);
    assert.match(CREATIVE_DIRECTION_RULE, /magnifying glass/);
    assert.match(CREATIVE_DIRECTION_RULE, /Clean single image, off-white background/);
    assert.match(CREATIVE_DIRECTION_RULE, /handshake/i);
    assert.match(CREATIVE_DIRECTION_RULE, /stock team/i);
    assert.match(CREATIVE_DIRECTION_RULE, /no readable text/i);
    assert.match(sys, /11c\. THE DESIGN PLAN/);
    assert.match(DESIGN_PLAN_RULE, /never a new figure, price, offer/);
  });
});

describe('scene checks', () => {
  test('empty, generic (notebook / blank page / pen / laptop alone) scenes are required problems', () => {
    assert.ok(sceneCheck({ object: '', action: '', setting: '' }).required.length);
    for (const object of ['a notebook', 'a blank page', 'a pen', 'a laptop']) {
      const r = sceneCheck({ object, action: 'sits there', setting: 'on a desk' }, 'scene', { about: HEADLINE });
      assert.ok(r.required.length + r.advice.length > 0, object);
    }
  });

  test('a scene with nothing from the post is flagged as unrelated; a related one is not', () => {
    assert.equal(sceneUnrelated({ object: 'a sailing boat', action: 'drifts past a lighthouse', setting: 'at sunset' }, `${HEADLINE} | ${POST.caption}`), true);
    assert.equal(sceneUnrelated(POST.scene, `${HEADLINE} | ${POST.caption}`), false);
  });

  test('style words only is not a picture', () => {
    assert.equal(styleWordsOnly('Clean, simple, minimal, off-white background'), true);
    assert.equal(styleWordsOnly('A glowing search card under a magnifying glass'), false);
    assert.ok(weakDirection('Clean single image, off-white background'));
  });

  test('retry once, then a safe concrete default that names the headline', () => {
    const fails = []; const adjusted = [];
    const first = applySceneCheck({ object: 'a notebook', action: '', setting: '' }, 'scene', { fail: (p, m) => fails.push(m), adjusted, about: HEADLINE, fallback: { headline: HEADLINE } });
    assert.ok(fails.length, 'the first answer is refused');
    assert.ok(first);
    const fails2 = [];
    const settled = applySceneCheck({ object: 'a notebook', action: '', setting: '' }, 'scene', { lenient: true, fail: (p, m) => fails2.push(m), adjusted, about: HEADLINE, fallback: { headline: HEADLINE } });
    assert.equal(fails2.length, 0);
    assert.match(adjusted.join(' | '), /safe default scene was used/);
    const d = defaultScene({ headline: HEADLINE });
    assert.deepEqual(settled, d);
    assert.ok(d.object && d.action && d.setting);
    assert.equal(sceneCheck(d, 'scene').required.length, 0, 'the default itself passes');
  });

  test('flat illustration only for an illustrated brand', () => {
    assert.equal(pictureStyleFor('flat_illustration').style, '3d_render');
    assert.equal(pictureStyleFor('flat_illustration', { allowFlat: true }).style, 'flat_illustration');
    assert.equal(pictureStyleFor('photo_object').style, 'photo_object');
  });
});

describe('validateDesignPlan', () => {
  test('a good plan is kept: accent word from the headline, callout from the caption', () => {
    const r = run({ template: 'A', accentWords: ['over time'], callouts: ['Check your page titles'], badge: 'Free audit', subline: '', slideScenes: [] });
    assert.deepEqual(r.errors, []);
    assert.equal(r.plan.template, 'A');
    assert.deepEqual(r.plan.accentWords, ['over time']);
    assert.deepEqual(r.plan.callouts, ['Check your page titles']);
    assert.equal(r.plan.badge, 'Free audit');
  });

  test('an accent word not in the headline is invalid (refused first, dropped on the rewrite)', () => {
    assert.match(run({ template: 'B', accentWords: ['rankings'], callouts: [], badge: '', subline: '' }).errors.join(' '), /accentWords/);
    const lenient = run({ template: 'B', accentWords: ['rankings', 'change'], callouts: [], badge: '', subline: '' }, POST, { lenient: true });
    assert.deepEqual(lenient.errors, []);
    assert.deepEqual(lenient.plan.accentWords, ['change']);
    assert.equal(inHeadline('Change', HEADLINE), true);
  });

  test('an invented statistic or offer is invalid; a supplied fact is fine', () => {
    assert.match(run({ template: 'A', accentWords: [], callouts: ['Rank 73% higher'], badge: '', subline: '' }).errors.join(' '), /callouts/);
    assert.match(run({ template: 'A', accentWords: [], callouts: [], badge: '50% off', subline: '' }).errors.join(' '), /badge/);
    assert.match(run({ template: 'A', accentWords: [], callouts: [], badge: '', subline: 'Win a free iPhone with every audit' }).errors.join(' '), /subline/);
    assert.deepEqual(run({ template: 'A', accentWords: [], callouts: ['Free first audit'], badge: '', subline: '' }).errors, []);
  });

  test('defaults: no template -> A with callouts, B without; carousel always A', () => {
    assert.equal(run({ accentWords: [], callouts: [], badge: '', subline: '' }).plan.template, 'B');
    assert.equal(run({ accentWords: [], callouts: ['Check your page titles'], badge: '', subline: '' }).plan.template, 'A');
  });

  test('a carousel needs one scene per slide (cover + points + last), no repeats', () => {
    const post = { ...POST, format: 'carousel', slideTexts: ['Check page titles', 'Fix broken links', 'Speed up slow pages'] };
    const scenes = [
      { object: 'a page title bar', action: 'lights up under a magnifying glass', setting: 'on a 3D browser window' },
      { object: 'a broken chain link', action: 'snaps back together between two page cards', setting: 'over a brand-blue grid' },
      { object: 'a stopwatch', action: 'spins as a loading bar fills in one sweep', setting: 'above a floating web page' },
      { object: 'a calendar card', action: 'flips to next month as a search card rises', setting: 'on a glowing shelf' },
    ];
    const ok = run({ template: 'A', accentWords: [], callouts: [], badge: '', subline: '', slideScenes: scenes }, post);
    assert.deepEqual(ok.errors, []);
    assert.equal(ok.plan.slideScenes.length, 5, 'cover + 3 points + last');
    assert.deepEqual(ok.plan.slideScenes[0], POST.scene);
    assert.match(run({ template: 'A', accentWords: [], callouts: [], badge: '', subline: '', slideScenes: scenes.slice(0, 2) }, post).errors.join(' '), /needs exactly 4 scenes/);
    assert.match(run({ template: 'A', accentWords: [], callouts: [], badge: '', subline: '', slideScenes: [scenes[0], scenes[0], scenes[2], scenes[3]] }, post).errors.join(' '), /repeats/);
  });
});

describe('approval: every printed word goes through approval', () => {
  const base = { format: 'static_post', coverText: HEADLINE, slideTexts: [], ctaText: 'Book a free audit', creativeDirection: 'Scene: x', productId: null, selectedMediaIds: [] };
  test('an older post (no design) keeps its key exactly', () => {
    assert.equal(printedKeyOf(base), printedKeyOf({ ...base }));
    assert.equal(printedKeyOf({ ...base, design: undefined }), printedKeyOf(base));
  });
  test('the printed extras are part of the key; the picture-only parts are not printed words', () => {
    const plan = designInputsOf({ template: 'A', scene: POST.scene, pictureStyle: '3d_render', accentWords: [], callouts: ['Check your page titles'], badge: '', subline: '' });
    const k1 = printedKeyOf({ ...base, design: plan });
    assert.notEqual(k1, printedKeyOf(base));
    assert.notEqual(printedKeyOf({ ...base, design: { ...plan, callouts: ['Fix broken links'] } }), k1);
    assert.deepEqual(printedExtrasOf(plan).callouts, ['Check your page titles']);
  });
});

describe('Upgrade creative direction (one AI call, mocked answer)', () => {
  const words = { format: 'static_post', headline: HEADLINE, slideTexts: [], cta: 'Book a free audit', topic: POST.topic, brief: POST.brief, caption: POST.caption, creativeDirection: 'Clean single image, off-white background' };
  test('the prompt carries the fixed words and marks the old direction as a hint only', () => {
    const user = upgradeUserPrompt({ words, facts: 'Free first audit.' });
    assert.match(user, /image_headline: Search results change over time/);
    assert.match(user, /old_creative_direction: Clean single image/);
    assert.match(UPGRADE_SYSTEM, /never replaces the concrete picture/);
    assert.deepEqual(Object.keys(upgradeToolSchema().properties).sort(), ['accentWords', 'badge', 'callouts', 'pictureStyle', 'scene', 'slideScenes', 'subline', 'template'].sort());
  });
  test('a good answer becomes the plan and a "Scene:" summary', () => {
    const r = validateUpgrade({ scene: POST.scene, pictureStyle: '3d_render', template: 'B', accentWords: ['over time'], callouts: [], badge: '', subline: '', slideScenes: [] }, words, { facts: 'Free first audit.' });
    assert.equal(r.plan.source, 'upgrade');
    assert.deepEqual(r.plan.scene, POST.scene);
    assert.match(r.creativeDirection, /^Scene: a 3D search result card/);
  });
  test('it never fails: an empty scene becomes a safe default, an invented claim is dropped', () => {
    const r = validateUpgrade({ scene: { object: '', action: '', setting: '' }, pictureStyle: 'flat_illustration', template: 'A', accentWords: ['rankings'], callouts: ['Rank 73% higher'], badge: '', subline: '', slideScenes: [] }, words, {});
    assert.ok(r.plan.scene.object);
    assert.equal(r.plan.pictureStyle, '3d_render');
    assert.deepEqual(r.plan.accentWords, []);
    assert.deepEqual(r.plan.callouts, []);
    assert.ok(r.adjusted.length >= 3);
  });
});

describe('a web address in the image text is a note, never a block (2026-12-09)', () => {
  const inputs = (over = {}) => ({
    format: 'carousel', coverText: 'From audit to fix list in three steps', slideTexts: ['Run an audit', 'Review the list', 'Learn more at oditoai.com'], ctaText: 'Visit www.oditoai.com',
    copy: [{ platform: 'instagram', caption: 'Swipe through. Link in bio: https://oditoai.com/', text: 'Swipe through. Link in bio: https://oditoai.com/', hashtags: [] }],
    ...over,
  });
  test('approval goes ahead, with a note naming where the address is', () => {
    assert.equal(approvalProblem(inputs()), null);
    assert.match(webAddressNote(inputs()), /slide 4, the last slide is left off the image/);
    assert.equal(webAddressNote(inputs({ slideTexts: ['Run an audit', 'Review the list', 'Fix the top item'], ctaText: 'Book an audit' })), null);
    assert.match(webAddressNote(inputs({ format: 'static_post', coverText: 'See oditoai.com', slideTexts: [] })), /the image text/);
  });
});
