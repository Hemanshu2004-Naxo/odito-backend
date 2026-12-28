/**
 * POSTER layouts (SOCIAL_AI_POSTER_LAYOUTS): templates A and B wired into the concept pipeline - the layout swap (posterize), the brief /
 * carousel picture rules, the composer, the image prompt and the quality check. Pure tests: no database, no paid call (the image model and
 * the visual check are scripted).
 */
import { describe, test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { posterize, posterFamilyAt, renderConcept, finalImagePrompt } from './conceptPipeline.js';
import { composeConcept } from './conceptLayouts.js';
import { validateConcepts, briefSystem } from './creativeBrief.js';
import { validateCarousel } from './carousel.js';
import { imageText, deterministicChecks, setQualityProviderOverride } from './conceptQuality.js';
import { promptZoneConflicts } from './textZone.js';
import { posterWords, accentSplit, isPosterLayout } from './posterConfig.js';
import { CONCEPT_SIZES } from '../designConfig.js';

const BRAND = { name: 'Odito', primary: '#0D1F4B', secondary: '#0F9163', accent: '#0F9163', headingFont: 'Poppins', bodyFont: 'Poppins' };
const SIZE = CONCEPT_SIZES.portrait;
const CAPTION = ['Is your website losing clicks?', '', '1. Check your page titles', '2. Fix broken links', '3. Speed up slow pages', '', 'Book a free audit today.'].join('\n');
const INPUT = { caption: CAPTION, website: 'https://www.odito.ai/audit', posterSeed: 'post-123', approved: null };
const picture = (w = 1088, h = 1360) => sharp(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}"><rect width="${w}" height="${h}" fill="#ffffff"/><circle cx="${w / 2}" cy="${h / 2}" r="${w * 0.3}" fill="#f97316"/><rect x="${w * 0.3}" y="${h * 0.4}" width="${w * 0.4}" height="${h * 0.12}" rx="30" fill="#2563eb"/></svg>`)).png().toBuffer();
const cover = (over = {}) => ({ big_idea: 'a glossy search result card with its title bar glowing', hook_headline: 'Check your pages for missing descriptions', subline: '', cta: 'Book a free audit', layout: 'full_bleed_bottom', visual_style: '3d_render', image_prompt: 'A large glossy 3D search-result card floating at a slight angle, its title bar glowing orange, a 3D cursor about to click it, soft studio light.', image_labels: [], ...over });
const QC = (over = {}) => ({ score: 8, readable_at_phone_size: true, spelling_errors: [], word_count: 12, matches_big_idea: true, supports_message: true, message_mismatch: '', ai_artifacts: [], looks_stock_or_template: false, on_brand: true, invented_facts: [], cut_off_text: false, text_over_busy_area: false, sensitive_reading: [], mixed_styles: false, unclear_symbols: [], headline_awkward: false, issues: [], ...over });

let saved;
beforeEach(() => { saved = { on: process.env.SOCIAL_AI_POSTER_LAYOUTS, fam: process.env.SOCIAL_AI_POSTER_FAMILY }; process.env.SOCIAL_AI_POSTER_LAYOUTS = 'true'; delete process.env.SOCIAL_AI_POSTER_FAMILY; });
afterEach(() => {
  if (saved.on === undefined) delete process.env.SOCIAL_AI_POSTER_LAYOUTS; else process.env.SOCIAL_AI_POSTER_LAYOUTS = saved.on;
  if (saved.fam === undefined) delete process.env.SOCIAL_AI_POSTER_FAMILY; else process.env.SOCIAL_AI_POSTER_FAMILY = saved.fam;
});

describe('posterize: the layout swap', () => {
  test('off: the concept is unchanged', () => {
    process.env.SOCIAL_AI_POSTER_LAYOUTS = 'false';
    const c = cover();
    assert.equal(posterize(c, { input: INPUT }), c);
  });

  test('on: cover / point / cta by the concept layout, one family per post, words only from the business', () => {
    const a = posterize(cover(), { input: INPUT });
    const p = posterize(cover({ layout: 'carousel_point', hook_headline: 'Fix broken links' }), { input: INPUT });
    const z = posterize(cover({ layout: 'carousel_cta', hook_headline: 'Book a free audit today' }), { input: INPUT });
    assert.ok(isPosterLayout(a.layout) && a.layout.endsWith('_cover'));
    assert.ok(p.layout.endsWith('_point'));
    assert.ok(z.layout.endsWith('_cta'));
    assert.equal(a.poster.family, p.poster.family);
    assert.equal(a.poster.family, z.poster.family);
    assert.deepEqual(a.poster.callouts, ['Check your page titles', 'Fix broken links', 'Speed up slow pages']);
    assert.equal(a.poster.footer, 'odito.ai');
    assert.equal(a.poster.cta, 'Book a free audit');
    // a point slide carries only its own words
    assert.deepEqual(p.poster.callouts, []);
    assert.equal(p.poster.footer, '');
  });

  test('approved posts: callouts and CTA come from the approval, never invented', () => {
    const w = posterWords({ approved: { slideTexts: ['Titles', 'Links'], ctaText: 'Get your audit' }, caption: CAPTION, website: '' });
    assert.deepEqual(w.callouts, ['Titles', 'Links']);
    assert.equal(w.cta, 'Get your audit');
    assert.equal(w.footer, '');
  });

  test('a stored poster concept that lost its words (a studio revise) gets them back in the same template', () => {
    const p = posterize({ ...cover(), layout: 'poster_b_cover' }, { input: INPUT });
    assert.equal(p.layout, 'poster_b_cover');
    assert.equal(p.poster.family, 'B');
    assert.equal(p.poster.footer, 'odito.ai');
  });

  test('compared options alternate the two families', () => {
    assert.notEqual(posterFamilyAt(INPUT, 0), posterFamilyAt(INPUT, 1));
    assert.equal(posterFamilyAt(INPUT, 0), posterFamilyAt(INPUT, 2));
  });

  test('the accent words are the headline\'s own last content words', () => {
    assert.equal(accentSplit('Check your pages for missing descriptions').accent, 'missing descriptions');
  });
});

describe('poster picture rules in the brief and the carousel planner', () => {
  test('the brief system prompt carries the poster rules only when on', () => {
    assert.match(briefSystem(), /POSTER DESIGNS/);
    process.env.SOCIAL_AI_POSTER_LAYOUTS = 'false';
    assert.doesNotMatch(briefSystem(), /POSTER DESIGNS/);
  });

  test('a flat illustration or a generic notebook is sent back; a poster layout id is accepted', () => {
    const raw = { concepts: [{ ...cover({ visual_style: 'editorial_illustration', image_prompt: `${cover().image_prompt} A notebook lies beside it on the desk, everything rendered in clean shapes.` }), format: 'single_image', headline_candidates: [] }] };
    const { errors } = validateConcepts(raw, { count: 1, caption: CAPTION, lockedHeadline: 'Check your pages for missing descriptions' });
    assert.ok(errors.some((e) => /poster designs use visual_style/.test(e)), errors.join('\n'));
    assert.ok(errors.some((e) => /generic prop/.test(e)), errors.join('\n'));
    const ok = validateConcepts({ concepts: [{ ...cover({ layout: 'poster_a_cover' }), format: 'single_image', headline_candidates: [] }] }, { count: 1, caption: CAPTION, lockedHeadline: 'Check your pages for missing descriptions' });
    assert.ok(!ok.errors.some((e) => /layout must be one of|poster designs|generic prop/.test(e)), ok.errors.join('\n'));
  });

  test('off: no poster rule is applied', () => {
    process.env.SOCIAL_AI_POSTER_LAYOUTS = 'false';
    const raw = { concepts: [{ ...cover({ visual_style: 'editorial_illustration' }), format: 'single_image', headline_candidates: [] }] };
    const { errors } = validateConcepts(raw, { count: 1, caption: CAPTION, lockedHeadline: 'Check your pages for missing descriptions' });
    assert.ok(!errors.some((e) => /poster designs|generic prop/.test(e)));
  });

  test('carousel: a flat series is a whole-carousel problem (the look is repaired)', () => {
    const { errors } = validateCarousel({ big_idea: 'x', visual_style: 'editorial_illustration', world: 'a bright studio', hook: {}, points: [], cta_slide: {} }, { caption: CAPTION, points: [], approved: true });
    assert.ok(errors.includes('carousel: poster designs use visual_style "3d_render" or "photo" (a polished 3D render or a realistic photo), not "editorial_illustration"'), errors.join('\n'));
  });
});

describe('poster image prompt', () => {
  const prompts = () => ['poster_a_cover', 'poster_b_cover'].map((layout) => finalImagePrompt({ ...cover(), layout }, BRAND));
  const common = (p) => {
    assert.match(p, /vivid, saturated/);
    assert.match(p, /#0D1F4B/);
    assert.doesNotMatch(p, /must be calm, EMPTY background/);
    assert.deepEqual(promptZoneConflicts(p, 'poster_a_cover'), []);
  };

  test('both templates ask for a full, detailed scene edge to edge; no text zone, no conflicts', () => {
    for (const p of prompts()) {
      assert.match(p, /a full, detailed scene that fills the whole frame edge to edge/);
      assert.match(p, /out of the top and bottom tenth/);
      assert.doesNotMatch(p, /PURE WHITE/);
      common(p);
    }
  });

  test('previous templates (SOCIAL_AI_POSTER_SKELETON=v1): A asks for the subject on seamless white, B for a full colourful scene', (t) => {
    const before = process.env.SOCIAL_AI_POSTER_SKELETON;
    process.env.SOCIAL_AI_POSTER_SKELETON = 'v1';
    t.after(() => { if (before === undefined) delete process.env.SOCIAL_AI_POSTER_SKELETON; else process.env.SOCIAL_AI_POSTER_SKELETON = before; });
    const [a, b] = prompts();
    assert.match(a, /PURE WHITE background/);
    assert.match(b, /full, colourful scene/);
    for (const p of [a, b]) common(p);
  });
});

describe('poster composer', () => {
  for (const layout of ['poster_a_cover', 'poster_b_cover']) {
    test(`${layout}: headline, callouts, CTA and website drawn inside the canvas`, async () => {
      const brief = posterize({ ...cover(), layout }, { input: INPUT });
      const out = await composeConcept({ brief, image: await picture(), size: SIZE, brand: BRAND });
      const meta = await sharp(out.buffer).metadata();
      assert.equal(meta.width, SIZE.width);
      assert.equal(meta.height, SIZE.height);
      assert.equal(out.report.poster.family, layout === 'poster_a_cover' ? 'A' : 'B');
      assert.ok(out.report.poster.words.includes('odito.ai'));
      assert.ok(out.report.poster.words.includes('Book a free audit'));
      assert.ok(out.report.texts.some((t) => t.label === 'headline'));
      const det = deterministicChecks({ brief, report: out.report, caption: CAPTION, facts: '' });
      assert.deepEqual(det.problems, [], det.problems.join('\n'));
    });
  }

  test('point and CTA slides render with the counter and number badge', async () => {
    for (const layout of ['poster_a_point', 'poster_b_point', 'poster_a_cta', 'poster_b_cta']) {
      const brief = posterize({ ...cover({ hook_headline: 'Fix broken links' }), layout, number: 2 }, { input: INPUT });
      // eslint-disable-next-line no-await-in-loop
      const out = await composeConcept({ brief, image: await picture(), size: SIZE, brand: BRAND, slide: { index: 3, total: 5 } });
      assert.ok(out.report.texts.some((t) => t.label === 'counter'), layout);
      if (layout.endsWith('_point')) assert.ok(out.report.texts.some((t) => t.label === 'number'), layout);
    }
  });

  test('approved words that cannot fit fail with TEXT_DOES_NOT_FIT (never cut)', async () => {
    const long = 'Every single one of your important website pages needs its own clear and helpful search description written today';
    const brief = posterize({ ...cover({ hook_headline: long }), layout: 'poster_a_cover' }, { input: INPUT });
    await assert.rejects(composeConcept({ brief, image: await picture(), size: SIZE, brand: BRAND }), (e) => e.code === 'TEXT_DOES_NOT_FIT');
  });
});

describe('quality check reads the poster words', () => {
  test('imageText is the headline plus exactly the words the template drew', () => {
    const t = imageText({ hook_headline: 'Fix broken links', cta: 'ignored' }, { poster: { words: ['Check titles', 'odito.ai'] }, texts: [] });
    assert.equal(t, 'Fix broken links \n Check titles \n odito.ai');
  });

  test('renderConcept end to end: poster layout, QC told it is a poster, passes', async () => {
    const seen = [];
    setQualityProviderOverride({ async generateStructured(req) { seen.push(req.user[1].text); return { parsed: QC(), model: 'claude-haiku-5-5', usage: { inputTokens: 1, outputTokens: 1 }, durationMs: 1 }; } });
    const prompts = [];
    const provider = { async generateImage({ prompt }) { prompts.push(prompt); return { buffer: await picture(), usage: { textInputTokens: 1, imageInputTokens: 0, imageOutputTokens: 1 }, model: 'gpt-image-test', durationMs: 1 }; } };
    try {
      const out = await renderConcept({ concept: cover(), provider, brand: BRAND, caption: CAPTION, facts: '', posterInput: INPUT, qcRetries: 0 });
      assert.ok(isPosterLayout(out.concept.layout));
      assert.ok(out.report.poster);
      assert.equal(out.qc.passed, true);
      assert.match(seen[0], /designed POSTER/);
      assert.match(prompts[0], /vivid, saturated/);
    } finally { setQualityProviderOverride(null); }
  });
});
