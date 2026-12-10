/**
 * Reference-image designs (Regenerate design -> "Reference image", 2026-12-09): the image model draws the whole poster from the person's
 * reference, prints only this post's words, Odito adds the real logo, and the quality check re-reads every word.
 * Run from the backend root: node --test src/modules/social_meta/service/aiDesign/concept/referenceDesign.test.js
 */
import { describe, test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { referenceWords, referencePrompt, produceReferenceDesign, REFERENCE_LAYOUT } from './referenceDesign.js';
import { setQualityProviderOverride } from './conceptQuality.js';
import { referenceImageOf, MAX_REFERENCE_BYTES } from '../socialDesignGenerationService.js';
import { honestSummary, validateDesignRequest, NO_IMAGE_SUMMARY } from './designRequest.js';

// a photograph-like raster (gradient + shapes): a flat fixture is refused as blank
async function makeImage(w = 1088, h = 1360) {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#1d3fd8"/><stop offset="1" stop-color="#f4c542"/></linearGradient></defs><rect width="100%" height="100%" fill="url(#g)"/><circle cx="${w / 2}" cy="${h / 2}" r="${w / 4}" fill="#ffffff" opacity="0.6"/><rect x="60" y="80" width="${w / 3}" height="90" fill="#111"/></svg>`;
  return sharp(Buffer.from(svg)).jpeg().toBuffer();
}

const BRIEF = (headline = 'Make every page count') => async () => ({
  version: 'test', model: 'm', adjusted: [], repaired: false, durationMs: 1,
  calls: [{ step: 'brief', model: 'claude-haiku-5-5', usage: { inputTokens: 10, outputTokens: 10 }, durationMs: 1 }],
  concepts: [{ big_idea: 'A clear website page under a spotlight', hook_headline: headline, subline: 'Small fixes, more enquiries', headline_candidates: [headline], visual_style: '3d_render', layout: 'full_bleed_bottom', image_prompt: 'x' }],
});

const qcAnswer = (over = {}) => ({
  score: 9, readable_at_phone_size: true, spelling_errors: [], word_count: 8, matches_big_idea: true, supports_message: true, message_mismatch: '',
  ai_artifacts: [], looks_stock_or_template: false, on_brand: true, invented_facts: [], cut_off_text: false, text_over_busy_area: false,
  sensitive_reading: [], mixed_styles: false, unclear_symbols: [], headline_awkward: false, issues: [], ...over,
});

const PUB = { _id: '6a0000000000000000000001', project_id: '6a0000000000000000000002', content: 'Make every page count. Small fixes, more enquiries for your business.', platform: 'instagram' };
const SNAP = { business: { name: 'Odito AI', website: 'https://www.oditoai.com/' }, brand: { primaryColor: '#1d3fd8', accentColor: '#f4c542' } };

afterEach(() => setQualityProviderOverride(null));

describe('reference words and prompt', () => {
  test('R1: only the post words; brand name only without a logo; bare domain', () => {
    const w = referenceWords({ headline: 'Grow "faster"', subline: 'Sub', domain: 'oditoai.com', brandName: 'Odito AI', hasLogo: false });
    assert.deepEqual(w.map((x) => x.text), ["Grow 'faster'", 'Sub', 'Odito AI', 'oditoai.com']);
    const withLogo = referenceWords({ headline: 'H', domain: 'oditoai.com', brandName: 'Odito AI', hasLogo: true });
    assert.deepEqual(withLogo.map((x) => x.text), ['H', 'oditoai.com']);
  });
  test('R2: the prompt follows the reference, lists the exact words, keeps the logo corner empty, carries the fixes', () => {
    const p = referencePrompt({ words: referenceWords({ headline: 'Make every page count', domain: 'oditoai.com' }), bigIdea: 'idea', request: 'warmer light', brand: { primary: '#111111' }, hasLogo: true, fixes: ['misspelled "pgae"'] });
    assert.match(p, /REFERENCE DESIGN/);
    assert.match(p, /- headline: "Make every page count"/);
    assert.match(p, /NO other words/);
    assert.match(p, /bottom-right corner/);
    assert.match(p, /warmer light/);
    assert.match(p, /Fix these problems/);
  });
});

describe('produceReferenceDesign', () => {
  test('R3: one passing attempt: reference sent to the provider, 1080x1350, same record shape as a concept design', async () => {
    const seen = [];
    const provider = { async generateImage(req) { seen.push(req); return { buffer: await makeImage(), model: 'gpt-image-2', usage: { inputTokens: 100, outputTokens: 100 }, durationMs: 5 }; } };
    setQualityProviderOverride({ async generateStructured() { return { parsed: qcAnswer(), model: 'm', usage: { inputTokens: 1, outputTokens: 1 }, durationMs: 1 }; } });
    const ref = { buffer: await makeImage(800, 1000), mimeType: 'image/jpeg' };
    const made = await produceReferenceDesign({ pub: PUB, snapshotData: SNAP, liveProfile: null, provider, reference: ref, writeBrief: BRIEF() });
    assert.equal(seen.length, 1);
    assert.equal(seen[0].referenceImages.length, 1);
    assert.equal(seen[0].referenceImages[0].buffer, ref.buffer);
    assert.equal(seen[0].size, '1088x1360');
    assert.match(seen[0].prompt, /"Make every page count"/);
    assert.match(seen[0].prompt, /"oditoai\.com"/);
    const meta = await sharp(made.png).metadata();
    assert.deepEqual([meta.width, meta.height], [1080, 1350]);
    assert.equal(made.option.concept.layout, REFERENCE_LAYOUT);
    assert.equal(made.option.qc.passed, true);
    assert.equal(made.option.needsAttention, null);
    assert.ok(made.run.costUsd >= 0);
    assert.match(made.requestSummary, /reference image/);
  });
  test('R4: a misspelling fails the attempt: a new picture is asked with the fix; the better one is kept', async () => {
    let n = 0;
    const prompts = [];
    const provider = { async generateImage(req) { prompts.push(req.prompt); return { buffer: await makeImage(), model: 'gpt-image-2', usage: { inputTokens: 1, outputTokens: 1 }, durationMs: 1 }; } };
    setQualityProviderOverride({ async generateStructured() { n += 1; return { parsed: n === 1 ? qcAnswer({ spelling_errors: ['pgae'], issues: ['misspelled "pgae"'] }) : qcAnswer(), model: 'm', usage: {}, durationMs: 1 }; } });
    const made = await produceReferenceDesign({ pub: PUB, snapshotData: SNAP, liveProfile: null, provider, reference: { buffer: await makeImage(), mimeType: 'image/jpeg' }, writeBrief: BRIEF(), qcRetries: 1 });
    assert.equal(prompts.length, 2);
    assert.match(prompts[1], /Fix these problems.*pgae/s);
    assert.equal(made.option.qc.passed, true);
    assert.deepEqual(made.option.retries, ['picture']);
  });
  test('R5: still failing after the retries -> kept with "needs attention" (never silently below the bar)', async () => {
    const provider = { async generateImage() { return { buffer: await makeImage(), model: 'gpt-image-2', usage: {}, durationMs: 1 }; } };
    setQualityProviderOverride({ async generateStructured() { return { parsed: qcAnswer({ spelling_errors: ['pgae'], issues: ['misspelled "pgae"'] }), model: 'm', usage: {}, durationMs: 1 }; } });
    const made = await produceReferenceDesign({ pub: PUB, snapshotData: SNAP, liveProfile: null, provider, reference: { buffer: await makeImage(), mimeType: 'image/jpeg' }, writeBrief: BRIEF(), qcRetries: 1 });
    assert.equal(made.option.qc.passed, false);
    assert.ok(made.option.needsAttention);
  });
  test('R6: a provider failure is marked as the image step (user message says the image failed)', async () => {
    const provider = { async generateImage() { throw Object.assign(new Error('x'), { code: 'AI_PROVIDER_FAILED' }); } };
    await assert.rejects(
      produceReferenceDesign({ pub: PUB, snapshotData: SNAP, liveProfile: null, provider, reference: { buffer: await makeImage(), mimeType: 'image/jpeg' }, writeBrief: BRIEF() }),
      (e) => e.photoStep === true,
    );
  });
});

describe('follow-up change edits the current design', () => {
  test('R9: current design first + reference second, edit prompt, NO new brief, the previous headline kept', async () => {
    const seen = [];
    let briefCalls = 0;
    const provider = { async generateImage(req) { seen.push(req); return { buffer: await makeImage(), model: 'gpt-image-2', usage: {}, durationMs: 1 }; } };
    setQualityProviderOverride({ async generateStructured(req) { seen.push({ qc: req.user[1].text }); return { parsed: qcAnswer(), model: 'm', usage: {}, durationMs: 1 }; } });
    const current = { buffer: await makeImage(900, 1100), mimeType: 'image/jpeg' };
    const reference = { buffer: await makeImage(800, 1000), mimeType: 'image/jpeg' };
    const made = await produceReferenceDesign({
      pub: PUB, snapshotData: SNAP, liveProfile: null, provider, reference, current, request: 'add oditoai.com below the laptop',
      previous: { headline: 'AI answers on Google: what to check', subline: '', bigIdea: 'a laptop held up' },
      writeBrief: async () => { briefCalls += 1; return BRIEF()(); },
    });
    assert.equal(briefCalls, 0, 'the words are not rewritten');
    const img = seen[0];
    assert.equal(img.referenceImages.length, 2);
    assert.equal(img.referenceImages[0], current, 'the current design is the image being edited');
    assert.equal(img.referenceImages[1], reference);
    assert.match(img.prompt, /^EDIT THIS DESIGN/);
    assert.match(img.prompt, /Change ONLY this.*add oditoai\.com below the laptop/);
    assert.match(img.prompt, /"AI answers on Google: what to check"/);
    assert.match(seen[1].qc, /words the person explicitly asked to add are allowed/);
    assert.equal(made.option.concept.hook_headline, 'AI answers on Google: what to check');
    assert.match(made.requestSummary, /current design/);
  });
});

describe('text-only summary never claims an image', () => {
  test('R8: the two real summaries from 2026-12-09 are replaced; ordinary summaries are kept', () => {
    assert.equal(honestSummary("I'll make the picture follow your uploaded reference image as closely as possible, keeping the existing headline."), NO_IMAGE_SUMMARY);
    assert.equal(honestSummary('The picture will be swapped to match your uploaded image as closely as possible.'), NO_IMAGE_SUMMARY);
    assert.equal(honestSummary('Black background behind your picture, headline as white text.'), 'Black background behind your picture, headline as white text.');
    const v = validateDesignRequest({ style: {}, picture: 'a laptop held up by two hands', summary: 'Follows the attached design closely.' });
    assert.equal(v.summary, NO_IMAGE_SUMMARY);
  });
});

describe('referenceImageOf (the upload)', () => {
  test('R7: none -> null; a real image is re-encoded as JPEG; junk, wrong type and oversize are refused', async () => {
    assert.deepEqual(await referenceImageOf(undefined), { ok: true, reference: null });
    const png = await sharp(await makeImage(400, 500)).png().toBuffer();
    const ok = await referenceImageOf(`data:image/png;base64,${png.toString('base64')}`);
    assert.equal(ok.ok, true);
    assert.equal((await sharp(ok.reference.buffer).metadata()).format, 'jpeg');
    assert.equal((await referenceImageOf('data:image/png;base64,bm90IGFuIGltYWdl')).ok, false);
    assert.equal((await referenceImageOf('data:image/svg+xml;base64,PHN2Zy8+')).ok, false);
    assert.equal((await referenceImageOf(42)).ok, false);
    assert.equal((await referenceImageOf(`data:image/png;base64,${'A'.repeat(Math.ceil(MAX_REFERENCE_BYTES * 1.4) + 10)}`)).ok, false);
  });
});
