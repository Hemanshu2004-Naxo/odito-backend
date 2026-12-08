import { makeImage } from './designFixtures.js';

/**
 * Test / local-walkthrough only: scripted stand-ins for the two paid design services (Claude for the creative brief, headline judge,
 * carousel slides and the visual quality check; the image model for the picture). Nothing here calls a network: every answer is
 * built from the request. The answers deliberately carry headlines that DIFFER from any approved text, so a test can prove the
 * approved words (not these) are what gets printed.
 */

const PROMPT = 'A real photograph of one bright, calm eye clinic reception desk in soft morning daylight, pale blue walls, a pair of glasses and a small appointment card as the one clear subject on the desk, natural colours with teal and warm wood accents, the bottom 45% of the frame a plain darker desk front with no objects for the text.';
const heads = (h) => [h, `${h} now`, `So, ${h}`, `${h} today`, `${h} again`];
const slide = (h, extra = {}) => ({ headline_candidates: heads(h), headline: h, image_prompt: PROMPT, image_labels: [], symbols: [], ...extra });
const concept = (i) => ({
  format: 'single_image', big_idea: ['A tidy reception desk with a checklist card.', 'A calendar with one circled appointment day.', 'A pair of glasses beside a small notepad.'][i % 3],
  headline_candidates: heads(['AI headline one', 'AI headline two', 'AI headline three'][i % 3]), hook_headline: ['AI headline one', 'AI headline two', 'AI headline three'][i % 3],
  subline: 'An AI subline that must not be printed', cta: '', slides: [], visual_style: ['photo', '3d_render', 'photo'][i % 3], layout: ['full_bleed_bottom', 'editorial_cover', 'split_image_text'][i % 3],
  image_prompt: i % 3 === 1 ? 'A 3D render of a desk calendar with one circled day on a solid soft-blue rendered background, soft studio light, warm accents, the top 35% of the frame empty, plain and calm for the headline text.' : PROMPT,
  image_labels: [], symbols: [], why_it_works: 'Literal and specific.',
});
const QC = () => ({ score: 8, readable_at_phone_size: true, spelling_errors: [], word_count: 9, matches_big_idea: true, ai_artifacts: [], looks_stock_or_template: false, on_brand: true, invented_facts: [], cut_off_text: false, text_over_busy_area: false, sensitive_reading: [], mixed_styles: false, unclear_symbols: [], headline_awkward: false, issues: [] });

/** { brief, qc, log }: pass `brief` to setBriefProviderOverride and `qc` to setQualityProviderOverride. */
export function scriptedClaude() {
  const log = [];
  let single = 0;
  const done = (parsed) => ({ parsed, model: 'claude-haiku-5-5', usage: { inputTokens: 1000, outputTokens: 300 }, durationMs: 1 });
  const brief = {
    log,
    isAvailable: () => true,
    async generateStructured(req) {
      log.push({ tool: req.tool.name, user: typeof req.user === 'string' ? req.user : '' });
      const name = req.tool.name;
      if (name === 'emit_design_concepts') {
        const n = req.tool.schema.properties.concepts.minItems;
        if (n === 1) { single += 1; return done({ concepts: [concept(single - 1)] }); }
        return done({ concepts: Array.from({ length: n }, (_, i) => concept(i)) });
      }
      if (name === 'emit_carousel_look') return done({ big_idea: 'A calm clinic where an eye visit is easy.', visual_style: 'photo', world: 'One bright clinic in daylight, soft blue walls.', hook: slide('AI hook headline', { subline: '', cta: 'Swipe' }) });
      if (name === 'emit_carousel_slide') {
        const m = String(req.user).match(/Write ONLY point slide (\d+)/);
        const from = String(req.user).match(/point slide \d+[^"]*"([^"]+)"/);
        const IDEAS = ['Spectacles resting beside folded tissue', 'Handwritten pharmacy notes under lamplight', 'Laminated membership wallet near keys', 'Waiting room armchair facing window', 'Bright ophthalmic chart across hallway', 'Ceramic teacup holding pencils', 'Calendar pinned above radiator', 'Umbrella leaning against doorway'];
        return done({ slide: m ? slide(`AI point ${m[1]}`, { number: Number(m[1]), from_caption: from ? from[1] : `point ${m[1]}`, visual_idea: IDEAS[(Number(m[1]) - 1) % IDEAS.length] }) : slide('AI closing line', { subline: '', cta: 'AI button' }) });
      }
      if (name === 'emit_carousel_points') return done({ points: [{ text: 'First point', source: 'first' }, { text: 'Second point', source: 'second' }, { text: 'Third point', source: 'third' }] });
      if (name === 'judge_headlines') {
        const sets = [...String(req.user).matchAll(/<set id="([^"]+)"[^>]*>\n([\s\S]*?)\n<\/set>/g)].map((x) => ({ id: x[1], scores: x[2].split('\n').map((l) => ({ headline: l.replace(/^- /, ''), natural: 5, clear: 5, fits: 5, issue: '' })) }));
        return done({ sets });
      }
      if (name === 'emit_revised_slide') return done({ visual_idea: 'A literal new scene', image_prompt: PROMPT, image_labels: [], symbols: [], headline_candidates: heads('AI revised'), headline: 'AI revised' });
      if (name === 'emit_revised_concept') return done({ big_idea: 'A literal new scene', image_prompt: PROMPT, image_labels: [], symbols: [] });
      throw new Error(`unexpected tool ${name}`);
    },
  };
  const qc = { log: [], isAvailable: () => true, async generateStructured() { return done(QC()); } };
  return { brief, qc, log };
}

/** The image model: a plain generated picture of the requested size (a real PNG, so sharp, storage and the composer all run for real). */
export function scriptedImageProvider() {
  const calls = [];
  return {
    calls,
    isAvailable: () => true,
    async generateImage({ size, quality, referenceImages = [] }) {
      calls.push({ size, quality, refs: referenceImages.length });
      const [w, h] = String(size).split('x').map(Number);
      return { buffer: await makeImage({ width: w, height: h }), usage: { textInputTokens: 400, imageInputTokens: referenceImages.length ? 1500 : 0, imageOutputTokens: quality === 'low' ? 300 : 1300, inputTokens: 400, outputTokens: 1300 }, model: 'scripted-image-model', modelReturned: null, durationMs: 1, quality };
    },
  };
}

export default { scriptedClaude, scriptedImageProvider };
