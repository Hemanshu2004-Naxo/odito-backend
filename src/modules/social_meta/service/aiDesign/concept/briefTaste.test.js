/**
 * A design brief never dead-ends on TASTE (2026-12-08). The real failure: an approved post whose planned picture is "a magnifying glass
 * slides over a browser tab" was refused three times as "mixes photographic elements (lens) into a 3d_render", and the post got no design.
 * Pure: scripted provider, no database, no images.
 */
import { describe, test, afterEach, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { visualProblems, generateCreativeBrief, setBriefProviderOverride, isTasteError, settleTaste } from './creativeBrief.js';

const CAPTION = 'A page title tells Google what the page is about. It also shows up as the blue headline in search results.';
const COVER = 'What a page title does for your website';
const PROMPT = 'A glossy 3D browser tab floating above a clean white studio floor, its title strip glowing in brand blue while a large magnifying glass lens slides over it from left to right, '
  + 'soft studio light, reflections and a soft contact shadow, vivid saturated colour, the bottom 40% of the frame calm and empty.';
const concept = (over = {}) => ({
  format: 'single_image', big_idea: 'A magnifying glass reads a browser tab title the way Google does.', hook_headline: COVER, subline: '', cta: '', slides: [],
  visual_style: '3d_render', layout: 'full_bleed_bottom', image_labels: [], symbols: [], headline_candidates: [COVER], image_prompt: PROMPT, why_it_works: 'Literal.', ...over,
});
const input = (over = {}) => ({ caption: `${CAPTION}\n${COVER}`, facts: '', platform: 'instagram', pillar: '', audience: '', recent: [], count: 1, format: 'single_image', brand: { name: 'Oditoai' }, approved: { coverText: COVER, slideTexts: [], ctaText: '' }, ...over });

function provider(answer) {
  const calls = [];
  return { calls, async generateStructured(req) { calls.push(req); return { parsed: answer(req, calls.length), model: 'm', usage: { inputTokens: 1, outputTokens: 1 }, durationMs: 1 }; } };
}

let savedFlag;
beforeEach(() => { savedFlag = process.env.SOCIAL_AI_POSTER_LAYOUTS; process.env.SOCIAL_AI_POSTER_LAYOUTS = 'false'; });
afterEach(() => { setBriefProviderOverride(null); if (savedFlag === undefined) delete process.env.SOCIAL_AI_POSTER_LAYOUTS; else process.env.SOCIAL_AI_POSTER_LAYOUTS = savedFlag; });

describe('the style-mixing rule reads words in their real sense', () => {
  test('a magnifying-glass lens, depth of field and "photoreal" are fine in a 3D render', () => {
    assert.deepEqual(visualProblems({ text: PROMPT, visualStyle: '3d_render', p: 'concept 1' }), []);
    assert.deepEqual(visualProblems({ text: 'glossy photoreal 3D render, shallow depth of field', visualStyle: '3d_render', p: 'concept 1' }), []);
  });
  test('a real camera / photograph in a render, or a blurred photo in an illustration, is still caught', () => {
    assert.match(visualProblems({ text: 'a 3D tab, shot on a 50mm lens', visualStyle: '3d_render', p: 'c' }).join(' '), /mixes photographic elements/);
    assert.match(visualProblems({ text: 'a flat illustration over a blurred photo background', visualStyle: 'editorial_illustration', p: 'c' }).join(' '), /mixes photographic elements/);
  });
  test('a chain link (the everyday picture of "links") is not read as slavery; shackles still are', () => {
    assert.deepEqual(visualProblems({ text: 'a glossy 3D chain, one link snaps open', visualStyle: '3d_render', p: 'c' }), []);
    assert.match(visualProblems({ text: 'a man in shackles', visualStyle: 'photo', p: 'c' }).join(' '), /social\/political reading/);
  });
});

describe('the brief never dead-ends on taste', () => {
  test('the replayed failure: taste errors on EVERY answer -> accepted on the last attempt, fixed in code, noted', async () => {
    const p = provider(() => ({ concepts: [concept({ image_prompt: `${PROMPT} Shot on a 50mm lens.` })] }));
    setBriefProviderOverride(p);
    const brief = await generateCreativeBrief(input());
    assert.equal(p.calls.length, 3, 'an approved post gets two repairs first');
    assert.match(brief.adjusted.join(' | '), /mixes photographic elements.*accepted on the last attempt/);
    assert.doesNotMatch(brief.concepts[0].image_prompt, /50mm/);
    assert.equal(brief.concepts[0].hook_headline, COVER);
  });

  test('a REAL error (image prompt too short) still refuses', async () => {
    setBriefProviderOverride(provider(() => ({ concepts: [concept({ image_prompt: 'a tab' })] })));
    await assert.rejects(generateCreativeBrief(input()), (e) => e.code === 'BRIEF_INVALID' && /too short/.test(e.errors.join(' ')));
  });

  test('a new post: when the judge rejects every headline on the last answer, the first code-checked candidate is kept', async () => {
    const heads = ['Is your page title clear?', 'Google reads this first.', 'Your title, your first impression.', 'Make every title count.', 'Titles Google can read.'];
    const p = provider((req) => (req.tool.name === 'judge_headlines'
      ? { sets: [{ id: '1', scores: heads.map((h) => ({ headline: h, natural: 1, clear: 1, fits: 1, issue: 'awkward' })) }] }
      : { concepts: [concept({ hook_headline: heads[0], headline_candidates: heads })] }));
    setBriefProviderOverride(p);
    const brief = await generateCreativeBrief(input({ approved: null, caption: CAPTION }));
    assert.equal(brief.concepts[0].hook_headline, heads[0]);
    assert.match(brief.adjusted.join(' | '), /no candidate passed the judge/);
  });

  test('taste vs real errors, and what settleTaste fixes', () => {
    assert.ok(isTasteError('concept 1: mixes photographic elements (lens) into a 3d_render - ...'));
    assert.ok(isTasteError('carousel: poster designs use visual_style "3d_render" or "photo" ..., not "editorial_illustration"'));
    assert.ok(!isTasteError('concept 1: image_prompt is too short - describe ...'));
    assert.ok(!isTasteError('concept 1: these are not stated in the caption or the business facts, so they may not appear: 50%'));
    const s = settleTaste({ visual_style: 'watercolour', layout: 'nope', image_prompt: 'a tab, shot on a 50mm lens, bright' }, { poster: true });
    assert.equal(s.visual_style, '3d_render');
    assert.equal(s.layout, 'full_bleed_bottom');
    assert.doesNotMatch(s.image_prompt, /50mm|shot on/);
  });
});
