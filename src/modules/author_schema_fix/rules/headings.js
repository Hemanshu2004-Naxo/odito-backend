/**
 * Rules F (multiple_h1_tags) and G (heading_hierarchy_skipped), content area only.
 *
 * The outline comes from the headings STORED in the post (Bridge page-facts: Gutenberg block paths,
 * classic tag offsets); for Divi, from the rendered content outline (the Divi adapter resolves modules
 * by text at apply time). Template headings (header, nav, sidebar, footer) are never changed here.
 *
 * G is a WHOLE-LEVEL shift: every heading keeps its place in the tree and siblings stay siblings.
 * For each heading, its new level = (new level of the nearest earlier heading with a smaller original
 * level) + 1; the root is the page H1 (1) or nothing (0). So H3,H3,H4,H4,H3 under an H1 becomes
 * H2,H2,H3,H3,H2, never "first H3 -> H2, the rest stay H3".
 * F runs first; G treats F's results as fixed and never emits a second op for the same heading.
 */
import { signalsOf, builderOf, builderLabelOf, HEADING_BUILDERS_V1 } from './factsHelpers.js';
import { manual } from './operations.js';

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', hellip: '...', ndash: '-', mdash: '-', lsquo: "'", rsquo: "'", ldquo: '"', rdquo: '"', prime: "'", Prime: '"' };

/**
 * One key for a heading's text, saved or rendered. WordPress's wptexturize() changes the text on display (Let's ->
 * Let’s, -- -> –, ... -> …) and the saved content may hold entities (&#8217;, &amp;): those are the same heading.
 */
export function headingKey(s) {
  return String(s || '')
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(Number.parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&([a-z]+);/gi, (m, n) => ENTITIES[n] ?? m)
    .replace(/[\u2018\u2019\u201A\u201B\u2032\u00B4`]/g, "'")
    .replace(/[\u201C\u201D\u201E\u201F\u2033\u00AB\u00BB]/g, '"')
    .replace(/[\u2010-\u2015\u2212]/g, '-')
    .replace(/\u2026/g, '...')
    .replace(/[\u00A0\u2000-\u200B\u202F\u205F\u3000\s]+/g, ' ')
    .trim()
    .toLowerCase();
}
const norm = headingKey;

/** The Bridge that retags headings inside a Custom HTML block (adapter capability gutenberg_html_heading). */
export const HTML_BLOCK_MIN_BRIDGE = '1.13.0';

/** One working outline for the content area, with locators and the rendered page H1 context. */
export function contentOutline(facts) {
  const builder = builderOf(facts);
  const rendered = (signalsOf(facts).heading_outline || []).filter((h) => !h.hidden);
  const renderedContent = rendered.filter((h) => h.region === 'content');
  const templateH1s = rendered.filter((h) => h.region !== 'content' && h.level === 1);
  const title = norm(facts.post?.title);
  const problems = [];
  let items;

  if (builder === 'gutenberg' || builder === 'classic') {
    const stored = facts.content?.headings || [];
    items = stored.map((h) => ({ ...h, kind: builder }));
    if (facts.content?.truncated) problems.push('The post has more headings than Odito reads (300).');
    // Every rendered content heading must be one we can locate, except the theme's title H1. When the analyzer
    // marks the theme's post-body wrapper (entry-content, wp-block-post-content...), only headings inside it are
    // compared: comments, related-post lists and the title can sit in <main> too, and Odito never changes them.
    const postBody = renderedContent.filter((h) => h.in_post_content === true);
    const compared = postBody.length ? postBody : renderedContent;
    const storedTexts = items.map((h) => norm(h.text));
    let i = 0;
    const extras = [];
    for (const h of compared) {
      const t = norm(h.text);
      if (i < storedTexts.length && t === storedTexts[i]) { i++; continue; }
      if (h.level === 1 && (t === title || !storedTexts.includes(t))) continue; // theme-printed title inside <main>
      extras.push(h);
    }
    if (i < storedTexts.length) problems.push('The headings saved in the post do not match the live page (a cache or a filter changes them).');
    if (extras.length) {
      problems.push(`${extras.length} heading(s) on the live page are not in the post content (${facts.content?.synced_patterns ? 'synced pattern, ' : ''}shortcode, widget or theme): ${extras.slice(0, 3).map((h) => `"${h.text}"`).join(', ')}.`);
    }
  } else {
    // Divi (adapter resolves modules by text) and builders outside v1 (detection only -> manual):
    // the outline is the rendered content, minus the theme title H1 printed at its top.
    items = renderedContent.filter((h) => !(h.level === 1 && norm(h.text) === title && h.index === renderedContent[0]?.index))
      .map((h, index) => ({ index, level: h.level, text: h.text, source: builder, rendered_index: h.index, kind: builder === 'divi' ? 'divi' : 'unsupported' }));
    if (builder !== 'divi') problems.push(`Headings built with ${builder} are not edited by Odito in this version.`);
  }

  // H1s the theme prints in <main> but outside the post body (the post title): not in the stored content.
  const titleH1s = renderedContent.filter((h) => h.level === 1 && !items.some((x) => x.level === 1 && norm(x.text) === norm(h.text)));
  return {
    builder, items, problems,
    pageH1Outside: templateH1s.length > 0 || titleH1s.length > 0,
    templateH1Count: templateH1s.length,
    // every H1 the theme prints (header, logo, post title), wherever it sits: a header H1 AND a title H1 are two
    themeH1Count: templateH1s.length + titleH1s.length,
  };
}

function opFor(facts, item, to) {
  const postId = facts.page?.post_id;
  if (item.kind === 'divi') return { op: 'builder.heading_level', adapter: 'divi_heading', post_id: postId, text: item.text, rendered_index: item.rendered_index, from: item.level, to };
  if (item.kind === 'gutenberg') {
    if (item.source === 'html_in_block' && item.block_name === 'core/html') {
      // Bridge 1.13.0: a heading typed inside a Custom HTML block, located by its block and its exact tag markup.
      if (!(facts.environment?.adapters || []).includes('gutenberg_html_heading')) {
        return manual('heading_html_block_needs_update', `"${item.text}" is typed as HTML inside a Custom HTML block. Update the Odito SEO Bridge plugin to v${HTML_BLOCK_MIN_BRIDGE} so Odito can change it to H${to}, or change it in the editor.`, { heading: item.text, to });
      }
      if (item.occurrences === 1 && typeof item.tag_html === 'string' && item.tag_html) {
        return { op: 'heading.retag', adapter: 'gutenberg_heading', post_id: postId, locator: { block_path: item.block_path, tag_html: item.tag_html }, text: item.text, from: item.level, to, html_block: true };
      }
      return manual('heading_not_unique', `"${item.text}" appears ${item.occurrences || 'several'} times with identical markup in its Custom HTML block, so it cannot be changed safely; change it to H${to} in the editor.`, { heading: item.text, to });
    }
    if (item.source !== 'block') return manual('heading_in_html_block', `"${item.text}" is typed as HTML inside a ${item.block_name || 'block'}; change it to H${to} in the editor.`, { heading: item.text, to });
    return { op: 'heading.retag', adapter: 'gutenberg_heading', post_id: postId, locator: { block_path: item.block_path }, text: item.text, from: item.level, to, keep: { anchor: item.anchor ?? null, class_name: item.class_name ?? null } };
  }
  if (item.kind === 'classic') {
    if (item.occurrences !== 1) return manual('heading_not_unique', `"${item.text}" appears ${item.occurrences} times with identical markup, so it cannot be changed safely; change it to H${to} in the editor.`, { heading: item.text, to });
    return { op: 'heading.retag', adapter: 'classic_heading', post_id: postId, locator: { offset: item.offset, tag_html: item.tag_html }, text: item.text, from: item.level, to };
  }
  return manual('heading_builder_not_supported', `Change "${item.text}" to H${to} in the page builder.`);
}

/** Whole-level shift. fixed: Map(index -> level) decided elsewhere (F). Returns Map(index -> new level). */
export function shiftLevels(items, { base, fixed = new Map() }) {
  const result = new Map();
  const stack = []; // { orig, level }
  for (const h of items) {
    const orig = fixed.has(h.index) ? fixed.get(h.index) : h.level;
    while (stack.length && stack[stack.length - 1].orig >= orig) stack.pop();
    const parent = stack.length ? stack[stack.length - 1].level : base;
    const level = fixed.has(h.index) ? fixed.get(h.index) : Math.min(6, Math.max(1, parent + 1));
    result.set(h.index, level);
    stack.push({ orig, level });
  }
  return result;
}

/** Skips in a list of levels, as "H1 → H3" strings (the auditor's view of the content area). */
export function skipsOf(levels, base) {
  const out = [];
  let prev = base;
  for (const l of levels) {
    if (prev && l > prev + 1) out.push(`H${prev} → H${l}`);
    prev = l;
  }
  return out;
}

function blockedByScope(facts) {
  return HEADING_BUILDERS_V1.has(builderOf(facts)) ? null : `Odito does not edit headings built with ${builderLabelOf(facts)} in this version.`;
}

export function planMultipleH1(facts, { issue }) {
  const out = { rule_id: 'multiple_h1_tags', reasons: [], ops: [], notes: [], changes: new Map() };
  const outline = contentOutline(facts);
  const contentH1s = outline.items.filter((h) => h.level === 1);
  const total = outline.themeH1Count + contentH1s.length;
  if (total <= 1) return { ...out, status: issue ? 'false_positive' : 'pass', reasons: ['The page has one H1.'] };
  if (outline.themeH1Count > 1) {
    out.ops.push(manual('theme_header_h1', `The theme prints ${outline.themeH1Count} H1 headings outside the content (for example the logo or site title). Odito does not change theme output in this version; set the logo/site title to a non-heading element in the theme settings.`));
    return { ...out, status: 'manual_required', reasons: ['Several H1s come from the theme template.'] };
  }
  const scope = blockedByScope(facts);
  if (scope) { out.ops.push(manual('heading_builder_not_supported', `Change the extra H1 headings in the content to H2 in ${builderLabelOf(facts)}.`)); return { ...out, status: 'manual_required', reasons: [scope] }; }
  if (outline.problems.length) { out.ops.push(manual('outline_mismatch', `Change the extra H1 headings in the content to H2 in the editor. ${outline.problems.join(' ')}`)); return { ...out, status: 'manual_required', reasons: outline.problems }; }
  // Keep the page H1 (theme title) if there is one, else the first content H1; the rest become H2.
  const keepFirst = !outline.pageH1Outside;
  contentH1s.forEach((h, i) => {
    if (keepFirst && i === 0) return;
    out.changes.set(h.index, 2);
    out.ops.push(opFor(facts, h, 2));
  });
  out.reasons.push(`${total} H1 headings; ${out.changes.size} in the content become H2.`);
  return { ...out, status: out.ops.some((o) => o.op === 'manual.instruction') ? 'manual_required' : 'auto_fix' };
}

/**
 * Skips the LIVE page's content area shows that the saved content cannot explain: headings a theme template, widget or
 * shortcode prints (naxonify.com's home page: empty post content, the whole page from front-page.php). Odito does not
 * edit those, so the audit finding is real but manual, never a false positive.
 * @returns {{ skips: string[], headings: {level:number, text:string, after:number}[] }}
 */
export function renderedOnlySkips(facts, outline) {
  const rendered = (signalsOf(facts).heading_outline || []).filter((h) => !h.hidden && h.region === 'content');
  const stored = new Set(outline.items.map((h) => norm(h.text)));
  const levels = rendered.map((h) => h.level);
  const skips = skipsOf(levels, 0);
  const headings = [];
  let prev = 0;
  for (const h of rendered) {
    if (prev && h.level > prev + 1 && !stored.has(norm(h.text))) headings.push({ level: h.level, text: h.text, after: prev });
    prev = h.level;
  }
  return { skips: headings.length ? skips : [], headings };
}

export function planHeadingHierarchy(facts, { issue, fixed = new Map() }) {
  const out = { rule_id: 'heading_hierarchy_skipped', reasons: [], ops: [], notes: [] };
  const outline = contentOutline(facts);
  const base = outline.pageH1Outside ? 1 : 0;
  const before = outline.items.map((h) => (fixed.has(h.index) ? fixed.get(h.index) : h.level));
  const skips = skipsOf(before, base);
  if (!skips.length) {
    const live = renderedOnlySkips(facts, outline);
    if (live.headings.length) {
      const where = outline.items.length ? 'are printed by your theme, a widget or a shortcode, not saved in the page content' : 'come from your theme\'s page template: this page has no headings saved in its content';
      const list = live.headings.slice(0, 3).map((h) => `"${h.text}" (H${h.level} right after an H${h.after}: make it H${h.after + 1})`).join('; ');
      out.ops.push(manual('heading_in_template', `The skipped levels on the live page (${live.skips.join(', ')}) ${where}. Change ${list} in the theme template (for example front-page.php or a template part) or in the widget that prints it.`));
      return { ...out, status: 'manual_required', reasons: [`Skipped levels on the live page (${live.skips.join(', ')}) are outside the page content Odito edits.`] };
    }
    return { ...out, status: issue ? 'false_positive' : 'pass', reasons: ['No skipped heading levels in the content.'] };
  }
  const scope = blockedByScope(facts);
  if (scope) { out.ops.push(manual('heading_builder_not_supported', `Fix the heading levels (${skips.join(', ')}) in ${builderLabelOf(facts)}.`)); return { ...out, status: 'manual_required', reasons: [scope] }; }
  if (outline.problems.length) {
    out.ops.push(manual('outline_mismatch', `Fix the heading levels (${skips.join(', ')}) in the editor. ${outline.problems.join(' ')}`));
    return { ...out, status: 'manual_required', reasons: outline.problems };
  }
  const next = shiftLevels(outline.items, { base, fixed });
  for (const h of outline.items) {
    if (fixed.has(h.index)) continue;
    const to = next.get(h.index);
    if (to !== h.level) out.ops.push(opFor(facts, h, to));
  }
  const after = outline.items.map((h) => next.get(h.index));
  const left = skipsOf(after, base);
  if (left.length) out.notes.push(`Still skipped after the shift: ${left.join(', ')}.`);
  out.reasons.push(`Skipped levels: ${skips.join(', ')}. ${out.ops.filter((o) => o.op !== 'manual.instruction').length} heading(s) shift so every level follows the one above.`);
  if (fixed.size) out.depends_on = ['multiple_h1_tags'];
  return { ...out, status: out.ops.some((o) => o.op === 'manual.instruction') ? 'manual_required' : 'auto_fix' };
}
