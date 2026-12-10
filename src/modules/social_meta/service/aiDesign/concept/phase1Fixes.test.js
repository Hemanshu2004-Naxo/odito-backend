/**
 * Carousel design Phase 1 fixes (2026-12-08): one owner for the text zone, crop-measured contrast, text moved before a new picture,
 * the real logo on carousel slides, and the QC reply read strictly. Pure tests: no database, no paid call.
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { stripZoneLanguage, promptZoneConflicts, layoutSide } from './textZone.js';
import { composeConcept, calmerSide } from './conceptLayouts.js';
import { renderConcept, finalImagePrompt, placementOnly } from './conceptPipeline.js';
import { normalizeQcVisual, setQualityProviderOverride } from './conceptQuality.js';
import { validateCarousel, regenerateSlides } from './carousel.js';
import { CONCEPT_SIZES } from '../designConfig.js';

const BRAND = { name: 'Odito', primary: '#0D1F4B', secondary: '#0F9163', accent: '#0F9163', headingFont: 'Poppins', bodyFont: 'Poppins' };
const CAPTION = 'Missing meta descriptions cost you clicks. Here is how to spot it.';
const SIZE = CONCEPT_SIZES.portrait;

/** A picture whose top half is flat and bottom half is noisy stripes (or the other way round). */
async function halves(calm = 'top', w = 1080, h = 1350) {
  const stripes = Array.from({ length: 60 }, (_, i) => `<rect x="${i * 18}" y="0" width="9" height="${h / 2}" fill="${i % 2 ? '#ffffff' : '#111111'}"/>`).join('');
  const busy = `<g>${stripes}</g>`;
  const flat = `<rect width="${w}" height="${h / 2}" fill="#2b3a55"/>`;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}"><g>${calm === 'top' ? flat : busy}</g><g transform="translate(0 ${h / 2})">${calm === 'top' ? busy : flat}</g></svg>`;
  return sharp(Buffer.from(svg)).png().toBuffer();
}
/** A plain (not blank) picture: a dark gradient with one soft shape, like the main suite's photo(). */
const solid = (hex, w = 1088, h = 1360) => sharp(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}"><defs><linearGradient id="g" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${hex}"/><stop offset="1" stop-color="#0f172a"/></linearGradient></defs><rect width="${w}" height="${h}" fill="url(#g)"/><circle cx="${w * 0.6}" cy="${h * 0.3}" r="${w * 0.15}" fill="#f59e0b" opacity="0.6"/></svg>`)).png().toBuffer();

const QC = (over = {}) => ({ score: 8, readable_at_phone_size: true, spelling_errors: [], word_count: 6, matches_big_idea: true, supports_message: true, message_mismatch: '', ai_artifacts: [], looks_stock_or_template: false, on_brand: true, invented_facts: [], cut_off_text: false, text_over_busy_area: false, sensitive_reading: [], mixed_styles: false, unclear_symbols: [], headline_awkward: false, issues: [], ...over });
const scriptedQc = (list) => { let n = 0; return { async generateStructured() { const parsed = list[Math.min(n, list.length - 1)]; n += 1; return { parsed, model: 'claude-haiku-5-5', usage: { inputTokens: 1500, outputTokens: 200 }, durationMs: 1 }; } }; };
const provider = (picture) => ({ log: [], async generateImage({ prompt, referenceImages = [] }) { this.log.push({ prompt, refs: referenceImages.length }); return { buffer: await picture(), usage: { textInputTokens: 400, imageInputTokens: 0, imageOutputTokens: 1300 }, model: 'gpt-image-2.6-flare', modelReturned: null, durationMs: 1 }; } });
const pointConcept = (over = {}) => ({ big_idea: 'a page with no description', hook_headline: 'Missing descriptions lose clicks', subline: '', cta: '', layout: 'carousel_point', visual_style: 'photo', image_prompt: 'A single paper page on a desk with an empty grey box where its summary should be, soft daylight.', image_labels: [], number: 2, ...over });

describe('text zone: only the layout decides where the text goes', () => {
  test('layout sides', () => {
    assert.equal(layoutSide('carousel_point'), 'bottom');
    assert.equal(layoutSide('editorial_cover'), 'top');
    assert.equal(layoutSide('split_image_text'), 'none');
  });

  test('a brief line that reserves the TOP for text is removed; the scene stays', () => {
    const r = stripZoneLanguage('A magnifying glass over a blank page on a wooden desk. The top 40% of the frame is kept plain for the headline.', 'carousel_point');
    assert.equal(r.text, 'A magnifying glass over a blank page on a wooden desk.');
    assert.equal(r.removed.length, 1);
  });

  test('a subject placed in the layout\'s own text zone is removed; one placed on the other side stays', () => {
    const into = stripZoneLanguage('A laptop on a desk. The laptop sits in the lower two-thirds of the frame.', 'carousel_point');
    assert.doesNotMatch(into.text, /lower two-thirds/);
    const away = stripZoneLanguage('A laptop on a desk. The laptop sits in the upper half of the frame.', 'carousel_point');
    assert.match(away.text, /upper half/);
  });

  test('the series world (layout null) loses every placement and zone, keeps its main clause', () => {
    const r = stripZoneLanguage('Clean studio photographs in navy and green. Every scene is a single literal object, placed in the upper half, with the bottom kept empty for text.', null);
    assert.match(r.text, /Every scene is a single literal object\./);
    assert.doesNotMatch(r.text, /upper half|bottom|text/i);
  });

  test('"no text anywhere" rules are not zone language', () => {
    const r = stripZoneLanguage('A desk. No text, letters or logos anywhere in the image.', 'carousel_point');
    assert.match(r.text, /No text, letters or logos anywhere/);
    assert.deepEqual(r.removed, []);
  });

  test('promptZoneConflicts: opposite zone, reserved space on a no-text layout, subject in the text zone', () => {
    assert.equal(promptZoneConflicts('A desk. The top 40% is empty for the headline.', 'carousel_point').length, 1);
    assert.equal(promptZoneConflicts('A desk. Leave room for the headline at the bottom.', 'split_image_text').length, 1);
    assert.equal(promptZoneConflicts('A desk. The lamp sits in the lower half.', 'carousel_point').length, 1);
    assert.deepEqual(promptZoneConflicts('A desk. The bottom 45% of the frame is plain and empty for the text.', 'carousel_point'), []);
  });

  test('finalImagePrompt drops the brief\'s zone line and keeps exactly the layout\'s zone', () => {
    const p = finalImagePrompt(pointConcept({ image_prompt: 'A page on a desk. The upper third is reserved for the title.' }), BRAND);
    assert.doesNotMatch(p, /upper third/);
    assert.deepEqual(promptZoneConflicts(p, 'carousel_point'), []);
  });

  test('the carousel world is stored without zone language', () => {
    const raw = { big_idea: 'x', visual_style: 'photo', world: 'Soft studio photos in navy. The top 35% of every frame is kept clear for the headline.', hook: { headline: 'Is your page invisible?', image_prompt: 'a page', visual_idea: 'a page' }, points: [], cta_slide: {} };
    assert.equal(validateCarousel(raw, { points: [], caption: CAPTION }).carousel.world, 'Soft studio photos in navy.');
  });
});

describe('regionTone / calmer side measure the crop, not the whole picture', () => {
  test('a white-top / black-bottom picture: the text colour differs by zone', async () => {
    const img = await sharp(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="1080" height="1350"><rect width="1080" height="675" fill="#ffffff"/><rect y="675" width="1080" height="675" fill="#000000"/></svg>')).png().toBuffer();
    const brief = { hook_headline: 'Missing descriptions lose clicks', subline: '', cta: '', layout: 'carousel_point', number: 2 };
    const bottom = await composeConcept({ brief, image: img, size: SIZE, brand: BRAND });
    const top = await composeConcept({ brief, image: img, size: SIZE, brand: BRAND, textSide: 'top' });
    assert.equal(bottom.report.legibility.color, '#ffffff', 'white text on the black bottom');
    assert.notEqual(top.report.legibility.color, '#ffffff', 'dark text on the white top');
    assert.equal(top.report.textSide, 'top');
  });

  test('calmerSide finds the flat half', async () => {
    assert.equal((await calmerSide(await halves('top'), SIZE)).side, 'top');
    assert.equal((await calmerSide(await halves('bottom'), SIZE)).side, 'bottom');
  });

  test('textSide is ignored by layouts that cannot move their text', async () => {
    const out = await composeConcept({ brief: { hook_headline: 'Missing descriptions lose clicks', subline: '', cta: '', layout: 'split_image_text' }, image: await halves('top'), size: SIZE, brand: BRAND, textSide: 'top' });
    assert.equal(out.report.textSide, 'bottom');
  });
});

describe('text over the busy part: move the text before paying for a new picture', () => {
  test('placementOnly: busy text alone yes; with artifacts / style mix / cut-off no', () => {
    const q = (c) => ({ checks: QC(c), deterministic: { problems: [] } });
    assert.equal(placementOnly(q({ text_over_busy_area: true })), true);
    assert.equal(placementOnly(q({ text_over_busy_area: true, ai_artifacts: ['hands'] })), false);
    assert.equal(placementOnly(q({ text_over_busy_area: true, mixed_styles: true })), false);
    assert.equal(placementOnly(q({ text_over_busy_area: false })), false);
  });

  test('busy bottom, calm top: ONE picture, the text moves to the top, then passes', async () => {
    setQualityProviderOverride(scriptedQc([QC({ score: 6, text_over_busy_area: true, issues: ['text sits on a busy part'] }), QC({ score: 8 })]));
    const prov = provider(() => halves('top', 1088, 1360));
    try {
      const out = await renderConcept({ concept: pointConcept(), provider: prov, brand: BRAND, caption: CAPTION, facts: '' });
      assert.equal(prov.log.length, 1, 'no second image');
      assert.deepEqual(out.retries, ['recompose']);
      assert.equal(out.attempts[1].textSide, 'top');
      assert.equal(out.attempts[1].newImage, false);
      assert.equal(out.report.textSide, 'top');
      assert.equal(out.qc.passed, true);
    } finally { setQualityProviderOverride(null); }
  });

  test('busy bottom but the bottom is already the calmer side: straight to a picture retry', async () => {
    setQualityProviderOverride(scriptedQc([QC({ score: 6, text_over_busy_area: true, issues: ['text sits on a busy part'] }), QC({ score: 8 })]));
    const prov = provider(() => halves('bottom', 1088, 1360));
    try {
      const out = await renderConcept({ concept: pointConcept(), provider: prov, brand: BRAND, caption: CAPTION, facts: '' });
      assert.equal(prov.log.length, 2);
      assert.deepEqual(out.retries, ['picture']);
    } finally { setQualityProviderOverride(null); }
  });

  test('a picture retry never carries a QC note that names another text zone', async () => {
    setQualityProviderOverride(scriptedQc([QC({ score: 6, ai_artifacts: ['warped hand'], issues: ['warped hand', 'the top half is empty and should hold the text'] }), QC({ score: 8 })]));
    const prov = provider(() => solid('#334155'));
    try {
      await renderConcept({ concept: pointConcept(), provider: prov, brand: BRAND, caption: CAPTION, facts: '' });
      assert.equal(prov.log.length, 2);
      assert.match(prov.log[1].prompt, /warped hand/);
      assert.doesNotMatch(prov.log[1].prompt, /top half/);
    } finally { setQualityProviderOverride(null); }
  });
});

describe('the real logo reaches carousel slides', () => {
  test('regenerateSlides passes the logo to the composer (mark = logo, not the wordmark)', async () => {
    setQualityProviderOverride(scriptedQc([QC()]));
    const logo = await sharp({ create: { width: 400, height: 120, channels: 4, background: '#0D1F4B' } }).png().toBuffer();
    const carousel = { big_idea: 'x', visual_style: 'photo', world: 'Soft studio photos.', hook: { headline: 'Is your page invisible?', image_prompt: 'a page on a desk', visual_idea: 'a page' }, points: [{ number: 1, headline: 'Missing descriptions lose clicks', image_prompt: 'a page with an empty box', visual_idea: 'empty box', from_caption: 'Missing meta descriptions' }], cta: { headline: 'Save this checklist', cta: 'Save', image_prompt: 'a bookmark', visual_idea: 'bookmark' } };
    try {
      const [out] = await regenerateSlides({ carousel, ids: ['p1'], reference: null, provider: provider(() => solid('#334155')), brand: BRAND, logo, input: { caption: CAPTION, facts: '' }, points: [{ number: 1, text: 'Missing meta descriptions' }], qcRetries: 0 });
      assert.ok(!out.error, JSON.stringify(out.error));
      assert.equal(out.report.mark.kind, 'logo');
    } finally { setQualityProviderOverride(null); }
  });
});

describe('QC reply read strictly (no lowering of the pass mark)', () => {
  test('only a real true is a problem', () => {
    const v = normalizeQcVisual(QC({ cut_off_text: 'false', text_over_busy_area: 'no', mixed_styles: 'true', headline_awkward: 1 }));
    assert.equal(v.cut_off_text, false);
    assert.equal(v.text_over_busy_area, null);
    assert.equal(v.mixed_styles, true);
    assert.equal(v.headline_awkward, null);
  });

  test('"none"-like lists are empty; a real string becomes one entry', () => {
    const v = normalizeQcVisual(QC({ spelling_errors: 'none', invented_facts: ['None', ''], ai_artifacts: 'a warped hand', sensitive_reading: 'none' }));
    assert.deepEqual(v.spelling_errors, []);
    assert.deepEqual(v.invented_facts, []);
    assert.deepEqual(v.ai_artifacts, ['a warped hand']);
    assert.deepEqual(v.sensitive_reading, []);
  });

  test('score: integers 0-10, numeric strings accepted, anything else null', () => {
    assert.equal(normalizeQcVisual(QC({ score: '8' })).score, 8);
    assert.equal(normalizeQcVisual(QC({ score: 7.5 })).score, null);
    assert.equal(normalizeQcVisual(QC({ score: 42 })).score, null);
    assert.equal(normalizeQcVisual(null), null);
  });

  test('a design whose QC said cut_off_text: "false" is no longer hard-failed', async () => {
    setQualityProviderOverride(scriptedQc([QC({ score: 8, cut_off_text: 'false', spelling_errors: 'none' })]));
    try {
      const out = await renderConcept({ concept: pointConcept(), provider: provider(() => solid('#334155')), brand: BRAND, caption: CAPTION, facts: '', qcRetries: 0 });
      assert.equal(out.qc.hardFail, false);
      assert.equal(out.qc.score, 8);
      assert.equal(out.qc.passed, true);
    } finally { setQualityProviderOverride(null); }
  });
});
