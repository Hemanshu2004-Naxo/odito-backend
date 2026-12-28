/**
 * "Regenerate design" with a description that asks for LAYOUT changes (2026-12-09, real report: "remove the blue background on the
 * text and I want the overall image to have a black background" only changed the picture). The request is interpreted by one AI call
 * (mocked here) into style changes the poster layout applies itself + the picture part for the image model.
 */
import { describe, test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { validateDesignRequest, interpretDesignRequest, resetDesignRequestMemo, DESIGN_REQUEST_TOOL } from './designRequest.js';
import { setBriefProviderOverride } from './creativeBrief.js';
import { posterize, finalImagePrompt } from './conceptPipeline.js';
import { composeConcept } from './conceptLayouts.js';
import { posterImageRules } from './posterConfig.js';
import { withDesignRequest } from './conceptDesign.js';
import { CONCEPT_SIZES } from '../designConfig.js';

const BRAND = { name: 'Odito', primary: '#0D1F4B', secondary: '#0F9163', accent: '#4F46E5', headingFont: 'Poppins', bodyFont: 'Poppins' };
const SIZE = CONCEPT_SIZES.portrait;
const CAPTION = ['AI answers on Google: what to check', '', '1. Make each page purpose clear', '2. Check your main pages first', '3. Keep answers short', '', 'Book a free audit today.'].join('\n');
const BLACK_ANSWER = {
  style: { canvasBackground: '#0A0A0A', textColor: '#FFFFFF', headlineBox: 'none', headlineBoxText: '', accentColor: '', chipFill: '#1F1F1F', chipText: '#FFFFFF', footerTextColor: '#A3A3A3', decorativeShapes: 'remove' },
  picture: 'A glossy 3D search results card with a glowing blue speech bubble above it, on a seamless solid #0A0A0A background.',
  summary: 'Black background across the whole post, headline as white text without the blue box, picture on matching black.',
};
const cover = (over = {}) => ({ big_idea: 'a glossy search result card', hook_headline: 'AI answers on Google: what to check', subline: '', cta: 'Book a free audit', layout: 'full_bleed_bottom', visual_style: '3d_render', image_prompt: 'A glossy 3D search result card on a seamless background.', ...over });
const picture = (fill = '#0a0a0a') => sharp(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="1088" height="1360"><rect width="1088" height="1360" fill="${fill}"/><circle cx="544" cy="680" r="300" fill="#4f46e5"/></svg>`)).png().toBuffer();

let savedFlag;
beforeEach(() => { savedFlag = process.env.SOCIAL_AI_POSTER_LAYOUTS; process.env.SOCIAL_AI_POSTER_LAYOUTS = 'true'; resetDesignRequestMemo(); });
afterEach(() => { setBriefProviderOverride(null); if (savedFlag === undefined) delete process.env.SOCIAL_AI_POSTER_LAYOUTS; else process.env.SOCIAL_AI_POSTER_LAYOUTS = savedFlag; });

describe('validateDesignRequest', () => {
  test('keeps valid hex colours and known values; drops anything else', () => {
    const v = validateDesignRequest(BLACK_ANSWER);
    assert.deepEqual(v.style, { background: '#0a0a0a', textColor: '#ffffff', headlineBox: 'none', chipFill: '#1f1f1f', chipText: '#ffffff', footerText: '#a3a3a3', decor: 'remove' });
    assert.match(v.summary, /Black background/);
    const bad = validateDesignRequest({ style: { canvasBackground: 'black', textColor: 'url(javascript:x)', headlineBox: 'purple', decorativeShapes: 'explode' }, picture: '', summary: 'x' });
    assert.equal(bad, null, 'nothing usable');
    assert.equal(validateDesignRequest({ style: {}, picture: 'a red <script> apple', summary: '' }).picture, 'a red script apple');
  });

  test('one AI call per request text; a failed call returns no changes (the request still goes through as written)', async () => {
    let n = 0;
    setBriefProviderOverride({ async generateStructured(req) { n += 1; assert.equal(req.tool.name, DESIGN_REQUEST_TOOL); assert.match(req.user, /<request>\nmake it black\n<\/request>/); return { parsed: BLACK_ANSWER, model: 'm', usage: {} }; } });
    const a = await interpretDesignRequest({ request: 'make it black', brand: BRAND });
    const b = await interpretDesignRequest({ request: 'make it black', brand: BRAND });
    assert.equal(n, 1);
    assert.deepEqual(a.changes, b.changes);
    setBriefProviderOverride({ async generateStructured() { throw new Error('down'); } });
    assert.deepEqual((await interpretDesignRequest({ request: 'other', brand: BRAND })).changes, null);
  });
});

describe('the poster applies the requested style', () => {
  test('black page, no headline box, no decorative circles; the picture prompt asks for the same background', async () => {
    setBriefProviderOverride({ async generateStructured() { return { parsed: BLACK_ANSWER, model: 'm', usage: {} }; } });
    const input = await withDesignRequest({ caption: CAPTION, website: 'https://www.oditoai.com', posterSeed: 'x', approved: null, userRequest: 'remove the blue background on the text and make the whole image black' }, BRAND);
    assert.ok(input.userChanges?.style);
    const brief = posterize({ ...cover(), layout: 'poster_a_cover' }, { input });
    assert.equal(brief.poster.style.background, '#0a0a0a');
    const prompt = finalImagePrompt(brief, BRAND, { request: input.userChanges.picture });
    assert.match(prompt, /solid #0a0a0a background/);
    assert.doesNotMatch(prompt, /PURE WHITE/);
    assert.match(prompt, /The person asked for this picture: "A glossy 3D search results card/);
    assert.doesNotMatch(prompt, /remove the blue background on the text/, 'the layout part never reaches the image model');

    const out = await composeConcept({ brief, image: await picture(), size: SIZE, brand: BRAND });
    const { data, info } = await sharp(out.buffer).raw().toBuffer({ resolveWithObject: true });
    const px = (x, y) => { const i = (y * info.width + x) * info.channels; return [data[i], data[i + 1], data[i + 2]]; };
    for (const [x, y] of [[5, 5], [info.width - 6, 5], [5, info.height - 6], [info.width - 6, info.height - 6], [Math.round(info.width * 0.9), Math.round(info.height * 0.2)]]) {
      assert.ok(px(x, y).every((c) => c < 30), `page is black at ${x},${y}: ${px(x, y)}`);
    }
    assert.equal(out.report.legibility?.color ?? '#ffffff', '#ffffff');
  });

  test('no style -> the picture prompt asks for a full scene, with no page colour of its own', () => {
    const rules = posterImageRules('A', '').join(' ');
    assert.match(rules, /fills the whole frame edge to edge/);
    assert.match(rules, /no seamless studio backdrop/);
    assert.doesNotMatch(rules, /PURE WHITE|solid #/);
  });

  test('no style, previous templates (SOCIAL_AI_POSTER_SKELETON=v1) -> the template is unchanged (white page)', async (t) => {
    const saved = process.env.SOCIAL_AI_POSTER_SKELETON;
    process.env.SOCIAL_AI_POSTER_SKELETON = 'v1';
    t.after(() => { if (saved === undefined) delete process.env.SOCIAL_AI_POSTER_SKELETON; else process.env.SOCIAL_AI_POSTER_SKELETON = saved; });
    const brief = posterize({ ...cover(), layout: 'poster_a_cover' }, { input: { caption: CAPTION, website: 'https://www.oditoai.com', posterSeed: 'x' } });
    assert.equal(brief.poster.style, undefined);
    const out = await composeConcept({ brief, image: await picture('#ffffff'), size: SIZE, brand: BRAND });
    const { data } = await sharp(out.buffer).raw().toBuffer({ resolveWithObject: true });
    assert.ok([data[0], data[1], data[2]].every((c) => c > 230));
    assert.match(posterImageRules('A', '').join(' '), /PURE WHITE/);
  });
});
