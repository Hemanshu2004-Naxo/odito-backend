import sharp from 'sharp';
import { CONCEPT_SIZES, MAX_IMAGE_PIXELS } from '../designConfig.js';
import { QC_MAX_RETRIES, BANNED_CLICHES, imageCostUsd, claudeCostUsd } from './conceptConfig.js';
import { generateCreativeBrief } from './creativeBrief.js';
import { checkDesignQuality } from './conceptQuality.js';
import { conceptBrand, conceptInput } from './conceptDesign.js';
import { approvedTextFor } from '../approvedInputs.js';
import { bareDomain } from './webAddress.js';
import { assessRaster } from '../designQuality.js';
import { compositeLogo } from '../designMedia.js';

/**
 * A design built FROM THE PERSON'S REFERENCE IMAGE (Regenerate design -> "Reference image", 2026-12-09).
 *
 * The person uploads a design they like (e.g. an ad they saw) and wants the new post to look like it. Odito's own poster templates
 * (headline box, callout pills, decorative circles) cannot copy an arbitrary layout, so here the IMAGE MODEL draws the WHOLE poster -
 * layout, picture and typography - with the reference attached, and prints only this post's words:
 *   the headline (the APPROVED cover text when there is one, else the creative brief's judged headline), the brief's subline (not for an
 *   approved post), and the business's bare domain.
 * Odito then adds only the REAL logo (bottom-right corner, which the prompt keeps empty) and runs the quality check, which re-reads
 * every word on the image: a misspelling, an extra or an invented word fails the attempt and a new picture is asked for (QC_MAX_RETRIES).
 * The best attempt is kept; below the bar it carries the "needs attention" badge, like every concept design.
 *
 * Returns the SAME shape as produceConceptDesign ({ png, option, run, brand, requestSummary }) so the run stores, prices and attaches it
 * the usual way.
 */

export const REFERENCE_LAYOUT = 'reference_poster';
export const REFERENCE_STYLE = 'reference';
// posters with printed words need the better text rendering; SOCIAL_AI_REFERENCE_QUALITY=medium lowers the cost
const referenceQuality = () => {
  const q = String(process.env.SOCIAL_AI_REFERENCE_QUALITY || '').trim().toLowerCase();
  return ['low', 'medium', 'high'].includes(q) ? q : 'high';
};

const quote = (s) => String(s || '').replace(/["“”]/g, "'").replace(/\s+/g, ' ').trim();

/** The words the poster must carry, in order: [{ role, text }]. Nothing else may be printed. */
export function referenceWords({ headline, subline = '', domain = '', brandName = '', hasLogo = false }) {
  return [
    { role: 'headline', text: quote(headline) },
    ...(subline ? [{ role: 'subline', text: quote(subline) }] : []),
    ...(!hasLogo && brandName ? [{ role: 'brand name (small, like a wordmark)', text: quote(brandName) }] : []),
    ...(domain ? [{ role: 'website (small footer text)', text: domain }] : []),
  ].filter((w) => w.text);
}

/**
 * A FOLLOW-UP change to a design built from a reference: the current design (first image) is edited - kept as it is except what the
 * person asked - and the original reference (second image) only keeps the style. Exported for tests.
 */
export function editPrompt({ words, request = '', hasLogo = false, fixes = [] }) {
  return [
    'EDIT THIS DESIGN. The FIRST attached image is the current social media poster (4:5 portrait). Keep it as it is: the same layout and composition, the same picture, the same typography, colours, spacing and finish, and the same words in the same places.',
    request ? `Change ONLY this, exactly as the person asks: "${quote(request)}"` : 'Make a cleaner, more polished version of it without changing its layout, picture or words.',
    'The SECOND attached image is the reference design the poster was built from: use it only to stay in that style. Do not copy its words, logo, brand name, prices or phone numbers.',
    '',
    'TEXT: these words are already on the poster and must stay exactly as written, spelled exactly:',
    ...words.map((w) => `- ${w.role}: "${w.text}"`),
    'Words the person\'s change explicitly asks to add may be added, spelled exactly as they wrote them. Never invent any other words, names, numbers, prices or claims.',
    'Typography: crisp, perfectly legible, correctly spelled; keep every text at least 6% away from the edges and never cut a word.',
    hasLogo ? 'Keep the bottom-right corner (about 18% of the width, 11% of the height) as plain background: the brand\'s real logo is placed there afterwards. Do not draw any logo.' : 'Do not draw any logo or brand mark.',
    'No watermarks, no placeholder text, no QR codes. Natural anatomy: realistic hands, no extra fingers, no warped objects.',
    ...(fixes.length ? ['', `Fix these problems of the previous attempt: ${fixes.map(quote).join('; ')}.`] : []),
  ].filter((l) => l !== '').join('\n');
}

/** The prompt sent with the reference image. Exported for tests. */
export function referencePrompt({ words, bigIdea = '', request = '', brand = {}, hasLogo = false, fixes = [] }) {
  const palette = [brand.primary, brand.secondary, brand.accent].filter(Boolean).join(', ');
  return [
    'Create a finished, professional social media poster in 4:5 portrait format, ready to post.',
    '',
    'REFERENCE DESIGN: the attached image is the design to follow. Match it closely: the same layout and composition, the same visual style and rendering (photo, 3D, illustration or flat graphic - whatever it uses), the same kind of typography (weight, size hierarchy, alignment and placement of the text), the same background treatment, colour mood, spacing, depth and finish. Make it look like the same designer made it.',
    'Do NOT copy the reference\'s own words, logo, brand name, prices, phone numbers, or any person\'s face: replace them with this post\'s content below. Leave out any reference element that would need other words (badges, buttons, extra labels).',
    ...(request ? ['', `The person's own notes (follow them where they differ from the reference): "${quote(request)}"`] : []),
    ...(bigIdea ? ['', `WHAT THE PICTURE SHOWS: ${quote(bigIdea)}`] : []),
    '',
    'TEXT ON THE POSTER - print exactly these words, spelled exactly as written, each once, and NO other words, letters or numbers anywhere in the image:',
    ...words.map((w) => `- ${w.role}: "${w.text}"`),
    'Typography: crisp, perfectly legible, correctly spelled, strong contrast with what is behind it; the headline is the most prominent text. Keep every text at least 6% away from the edges and never cut a word.',
    hasLogo
      ? 'Keep the bottom-right corner (about 18% of the width, 11% of the height) as plain background with nothing in it: the brand\'s real logo is placed there afterwards. Do not draw any logo or brand mark yourself.'
      : 'Do not draw any logo or brand mark.',
    palette ? `Brand colours: ${palette}. Use them where the reference uses its accent colours, keeping the reference\'s overall mood.` : '',
    'No watermarks, no placeholder or lorem-ipsum text, no fake user-interface text, no QR codes.',
    `Avoid these clichés: ${BANNED_CLICHES.join('; ')}. Avoid any symbol with a political, religious or social-justice reading.`,
    'Natural anatomy: realistic hands and faces, no distortions, no extra fingers, no warped objects.',
    ...(fixes.length ? ['', `Fix these problems of the previous attempt: ${fixes.map(quote).join('; ')}.`] : []),
  ].filter((l) => l !== '').join('\n');
}

const costOf = (call) => (call.kind === 'image' ? imageCostUsd(call.usage) : claudeCostUsd(call.model, call.usage));

/**
 * @param {object} a
 * @param {{ buffer: Buffer, mimeType: string }} a.reference  the person's reference image (prepared: decoded, bounded, re-encoded)
 * @param {Buffer|null} a.logo  the prepared logo PNG (composited afterwards), or null
 * @param {string|null} a.request  the person's own description, if any
 */
export async function produceReferenceDesign({
  pub, snapshotData, liveProfile, recent = [], provider, logo = null, reference, request = null, onStage = null, qcRetries = QC_MAX_RETRIES, writeBrief = generateCreativeBrief,
  current = null, previous = null,
}) {
  if (!reference?.buffer) throw Object.assign(new Error('no reference'), { code: 'GENERATION_FAILED' });
  const stage = async (s) => { if (onStage) { try { await onStage(s); } catch { /* best effort */ } } };
  const started = Date.now();
  const brand = conceptBrand(snapshotData, liveProfile);
  const approved = await approvedTextFor(pub);
  const input = conceptInput(pub, snapshotData, recent, { format: 'single', approved, request });
  // a follow-up change EDITS the current design: its words and idea are kept (no new brief, so the headline cannot drift)
  const editing = !!current?.buffer;

  // 1. the words and the idea: the creative brief (approved posts keep their approved headline exactly)
  await stage('concept');
  const brief = editing && previous?.headline
    ? { version: 'edit', model: null, adjusted: [], repaired: false, durationMs: 0, calls: [], concepts: [{ big_idea: previous.bigIdea || '', hook_headline: previous.headline, subline: previous.subline || '', headline_candidates: [previous.headline] }] }
    : await writeBrief({ ...input, count: 1, brand });
  const briefCalls = brief.calls.map((c) => ({ kind: 'text', ...c, costUsd: claudeCostUsd(c.model, c.usage) }));
  const c0 = brief.concepts[0];
  const headline = approved?.coverText ? approved.coverText.trim() : c0.hook_headline;
  const subline = approved ? '' : (c0.subline || '');
  const domain = bareDomain(snapshotData?.business?.website || '') || '';
  const words = referenceWords({ headline, subline, domain, brandName: brand.name, hasLogo: !!logo });

  const size = CONCEPT_SIZES.portrait;
  const calls = [];
  const attempts = [];
  let best = null;
  let fixes = [];
  const qcBrief = { big_idea: c0.big_idea, hook_headline: headline, visual_style: 'the style of the reference design' };
  const qcReport = { poster: { words: words.slice(1).map((w) => w.text) }, texts: [], width: size.width, height: size.height };

  for (let attempt = 1; attempt <= 1 + Math.max(0, qcRetries); attempt += 1) {
    const prompt = editing
      ? editPrompt({ words, request, hasLogo: !!logo, fixes })
      : referencePrompt({ words, bigIdea: c0.big_idea, request, brand, hasLogo: !!logo, fixes });
    // eslint-disable-next-line no-await-in-loop
    await stage('image');
    let img;
    try {
      // eslint-disable-next-line no-await-in-loop
      img = await provider.generateImage({ prompt, size: size.request, quality: referenceQuality(), referenceImages: editing ? [current, reference] : [reference] });
    } catch (error) { if (error && typeof error === 'object') error.photoStep = true; throw error; }
    const imageCall = { kind: 'image', step: `${editing ? 'reference_edit' : 'reference_image'}${attempt === 1 ? '' : '_retry'}`, model: img.model, modelReturned: img.modelReturned || null, fallbackUsed: !!img.fallbackUsed, usage: img.usage, durationMs: img.durationMs, quality: img.quality || referenceQuality(), size: size.request, references: editing ? 2 : 1 };
    calls.push(imageCall);
    // eslint-disable-next-line no-await-in-loop
    const picture = await sharp(img.buffer, { failOn: 'error', limitInputPixels: MAX_IMAGE_PIXELS }).rotate().resize({ width: size.width, height: size.height, fit: 'cover' }).png().toBuffer();
    // eslint-disable-next-line no-await-in-loop
    if ((await assessRaster(picture)).blank) throw Object.assign(new Error('MEDIA_INVALID'), { code: 'MEDIA_INVALID', reason: 'visual_blank', photoStep: true });
    // eslint-disable-next-line no-await-in-loop
    const marked = logo ? await compositeLogo(picture, logo) : { buffer: picture, applied: false };

    // eslint-disable-next-line no-await-in-loop
    await stage('quality');
    // eslint-disable-next-line no-await-in-loop
    const qc = await checkDesignQuality({
      png: marked.buffer, brief: qcBrief, report: qcReport, caption: pub.content, facts: input.facts, brand, drawnByModel: true,
      context: [
        'Every word on the image must match the expected text exactly, letter for letter. Report any misspelled, changed, missing or extra word in spelling_errors (an extra word is also an issue).',
        ...(editing && request ? [`Exception: words the person explicitly asked to add are allowed (spelled as they wrote them). Their request: "${quote(request)}"`] : []),
      ].join('\n'),
    });
    if (qc.call) calls.push({ kind: 'text', ...qc.call });
    const result = { png: marked.buffer, picture, logoApplied: marked.applied, imagePrompt: prompt, image: imageCall, qc };
    attempts.push({ attempt, retry: attempt === 1 ? 'first' : 'picture', score: qc.score, passed: qc.passed, issues: qc.issues, headline, idea: c0.big_idea, newImage: true });
    const rank = (r) => (r.qc.hardFail ? -1 : (r.qc.score ?? 0));
    if (!best || rank(result) > rank(best)) best = result;
    if (qc.passed) break;
    fixes = qc.issues.filter((i) => !/^possible \(mild\)/.test(i)).slice(0, 4);
  }

  const priced = calls.map((c) => ({ ...c, costUsd: costOf(c) }));
  const briefCost = briefCalls.reduce((s, c) => s + (c.costUsd || 0), 0);
  const optionCost = priced.reduce((s, c) => s + (c.costUsd || 0), 0);
  const reasons = (best.qc.issues || []).filter((i) => !/^possible \(mild\)/.test(i)).slice(0, 3);
  const option = {
    png: best.png,
    picture: best.picture,
    concept: {
      format: 'single_image', big_idea: c0.big_idea, hook_headline: headline, subline, cta: '', kicker: '',
      visual_style: REFERENCE_STYLE, layout: REFERENCE_LAYOUT, image_prompt: best.imagePrompt.slice(0, 4000), headline_candidates: (c0.headline_candidates || []).slice(0, 5), image_labels: [],
    },
    imagePrompt: best.imagePrompt,
    image: best.image,
    report: { mark: { kind: best.logoApplied ? 'logo' : 'none' }, notes: ['built_from_reference'], fonts: {} },
    dropped: null,
    qc: { score: best.qc.score, passed: best.qc.passed, hardFail: best.qc.hardFail, checks: best.qc.checks, issues: best.qc.issues, wordCount: best.qc.deterministic.wordCount },
    needsAttention: best.qc.passed ? null : { score: best.qc.score, failure: 'execution', reasons },
    retries: attempts.slice(1).map((a) => a.retry),
    attempts,
    calls: priced,
    costUsd: Math.round(optionCost * 10_000) / 10_000,
    durationMs: Date.now() - started,
    size: { width: size.width, height: size.height, requested: size.request },
  };
  const run = {
    brief: { version: brief.version, model: brief.model, adjusted: brief.adjusted, repaired: brief.repaired, durationMs: brief.durationMs, calls: briefCalls, costUsd: Math.round(briefCost * 10_000) / 10_000 },
    options: [option],
    costUsd: Math.round((briefCost + optionCost) * 10_000) / 10_000,
    durationMs: Date.now() - started,
  };
  const requestSummary = editing
    ? 'Your change was applied to the current design; its layout, style and words were kept.'
    : `Built from your reference image: its layout, style and colours, with ${approved?.coverText ? 'your approved words' : 'this post\'s headline'}.`;
  return { png: option.png, option, run, brand, requestSummary };
}

export default { produceReferenceDesign, referencePrompt, referenceWords, REFERENCE_LAYOUT, REFERENCE_STYLE };
