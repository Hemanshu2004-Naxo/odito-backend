import sharp from 'sharp';
import { renderText } from '../compose/designPrimitives.js';
import { contrast, mix } from '../compose/designPalette.js';
import { MIN_HEADLINE_PX_AT_1080 } from './conceptConfig.js';
import { accentSplit, iconFor, posterFamilyOf } from './posterConfig.js';
import { greedyLines } from './headlineLines.js';

/**
 * FROZEN COPY (2026-12-14) of the poster templates as they were before the layout rules R1-R12: used only when
 * SOCIAL_AI_POSTER_SKELETON=v1 (kill switch) and by scripts/design-qc/check-slides.mjs to compare old and new renders. The pixels are
 * unchanged; it only RECORDS more geometry (pill / button / badge boxes, decor shapes, estimated headline lines, the picture crop) so the
 * layout rules can measure old designs too. Do not develop it further - posterLayouts.js is the live template.
 *
 * POSTER TEMPLATES A and B (cover, point and CTA variants), drawn by Odito around ONE hero picture: every word, shape, icon, number
 * badge, callout pill and the logo. Structure from the Step 0 prototypes (tmp-carousel-diagnosis/prototype/render.mjs), with its two
 * known problems fixed: B's picture circle sits wholly inside the frame, and fitted text keeps a measured gap to the picture.
 *
 * Text is FITTED BY MEASURED SIZE (largest size whose rendered box fits; a word is never broken) and never cut or shortened:
 *   - the headline (the approved words) that does not fit at its minimum -> TEXT_DOES_NOT_FIT (the slide is named to the person);
 *   - an optional slot (a callout, an icon label, the CTA, the footer) that does not fit is HIDDEN, never squeezed - and recorded.
 */

const INK = '#0f172a';
const fail = (reason) => Object.assign(new Error('TEXT_DOES_NOT_FIT'), { code: 'TEXT_DOES_NOT_FIT', reason, label: reason });
const NBSP = ' ';

/** 24x24 stroke pictograms for the icon row and the footer. */
const POSTER_ICONS = Object.freeze({
  search: 'M10.5 3a7.5 7.5 0 1 0 0 15 7.5 7.5 0 0 0 0-15zM16 16l5 5',
  pen: 'M4 20l1.2-4.6L16.4 4.2a2 2 0 0 1 2.8 0l.6.6a2 2 0 0 1 0 2.8L8.6 18.8zM14 6.6l3.4 3.4M3 21.5h18',
  page: 'M6 2.5h8.5L19 7v14.5H6zM14 2.5V7h5M9 11h7M9 14.5h7M9 18h4.5',
  link: 'M10 14a4.5 4.5 0 0 0 6.4 0l3-3a4.5 4.5 0 0 0-6.4-6.4l-1 1M14 10a4.5 4.5 0 0 0-6.4 0l-3 3a4.5 4.5 0 0 0 6.4 6.4l1-1',
  clock: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM12 7.5V12l3 2',
  phone: 'M8 2.5h8a1.5 1.5 0 0 1 1.5 1.5v16a1.5 1.5 0 0 1-1.5 1.5H8A1.5 1.5 0 0 1 6.5 20V4A1.5 1.5 0 0 1 8 2.5zM10.5 18.5h3',
  globe: 'M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20zM2 12h20M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z',
  check: 'M5 12.5l4.5 4.5L19 7',
  arrow: 'M5 12h14M13 6l6 6-6 6',
});
function icon(scene, name, { x, y, size, color, strokeW = 2.2 }) {
  const d = POSTER_ICONS[name] || POSTER_ICONS.check;
  scene.svg(`<g transform="translate(${x} ${y}) scale(${size / 24})"><path d="${d}" fill="none" stroke="${color}" stroke-width="${strokeW}" stroke-linecap="round" stroke-linejoin="round"/></g>`);
}

/**
 * The largest size in [minSize, maxSize] at which the runs fit width x maxHeight, never breaking a word; null if none.
 * Runs: [{ text, color, background? }] - one flow of text with coloured / highlighted parts.
 */
async function fitRuns({ runs, family, weight, width, maxHeight, maxSize, minSize, align = 'left', lineGapRatio = 0.06 }) {
  const all = runs.map((r) => r.text).join('');
  if (!all.trim()) return null;
  const longest = all.split(/[\s]+/).sort((a, b) => b.length - a.length)[0] || '';
  for (let size = Math.round(maxSize); size >= minSize; size = Math.floor(size * 0.95) - (size > 40 ? 0 : 1)) {
    // eslint-disable-next-line no-await-in-loop
    const r = await renderText({ runs, family, weight, size, width, align, lineGap: size * lineGapRatio, wrap: 'word' });
    // a single word wider than the box would be broken mid-word by the wrap: that does not count as fitting
    // eslint-disable-next-line no-await-in-loop
    const wordFits = longest.length < 12 || (await renderText({ runs: [{ text: longest, color: '#000' }], family, weight, size, width: null })).width <= width;
    if (r.height <= maxHeight && r.width <= width + 1 && wordFits) return r;
  }
  return null;
}

/** The headline as runs: the accent words highlighted (A: a box behind them; B: the accent colour), kept on one line. */
function headlineRuns(headline, th, preferred = []) {
  const { before, accent, after } = accentSplit(headline, preferred);
  if (!accent) return [{ text: headline, color: th.ink }];
  const held = accent.replace(/ /g, NBSP);
  const accentRun = th.highlight ? { text: `${NBSP}${held}${NBSP}`, color: th.highlightText, background: th.highlight } : { text: held, color: th.accentInk };
  return [...(before ? [{ text: before, color: th.ink }] : []), accentRun, ...(after ? [{ text: after, color: th.ink }] : [])];
}

/** Colours of a family on this brand, with the person's requested style changes on top (brief.poster.style). */
function themeOf(ctx, family) {
  return withStyle(baseTheme(ctx, family), ctx.brief?.poster?.style || null);
}

/**
 * The person's requested style (designRequest.js, from "Regenerate design" with a description): page background, text colours, the
 * headline box, chips, footer, decorative shapes. A requested colour that would not be readable on the page is replaced by a readable one.
 */
function withStyle(th, st) {
  if (!st) return th;
  const out = { ...th, styled: true };
  const readableOn = (c, bg, ratio = 3) => (c && contrast(c, bg) >= ratio ? c : null);
  if (st.background) {
    out.bg = st.background;
    out.dark = contrast('#ffffff', st.background) >= contrast(INK, st.background);
    out.ink = readableOn(st.textColor, out.bg, 4.5) || (out.dark ? '#ffffff' : INK);
    out.soft = mix(out.ink, out.bg, 0.35);
    if (!readableOn(out.accentInk, out.bg)) out.accentInk = out.ink;
    if (out.dark && !readableOn(out.button, out.bg, 1.6)) out.button = th.button;
  } else if (readableOn(st.textColor, out.bg, 4.5)) {
    out.ink = st.textColor;
    out.soft = mix(out.ink, out.bg, 0.35);
  }
  if (st.headlineBox === 'none') {
    out.highlight = null;
    out.accentInk = readableOn(st.accentColor, out.bg) || (st.background || st.textColor ? out.ink : out.accentInk);
  } else if (st.headlineBox) {
    out.highlight = st.headlineBox;
    out.highlightText = readableOn(st.headlineBoxText, st.headlineBox, 3) || (contrast('#ffffff', st.headlineBox) >= 3 ? '#ffffff' : INK);
    out.accentInk = st.headlineBox;
  } else if (st.accentColor && !out.highlight && readableOn(st.accentColor, out.bg)) out.accentInk = st.accentColor;
  if (st.chipFill) { out.calloutFills = [st.chipFill]; out.chipText = readableOn(st.chipText, st.chipFill, 4.5) || null; }
  out.footerInk = readableOn(st.footerText, out.bg, 3) || null;
  out.noDecor = st.decor === 'remove';
  return out;
}

/** The soft decorative circles (removed when the person asked for that). */
function decor(scene, th, circle, ctx = null) { if (!th.noDecor) { scene.circle(circle); if (ctx) ctx.decorCount = (ctx.decorCount || 0) + 1; } }

/** Base colours of a family on this brand. A: light poster, highlight box. B: brand-colour poster, two-tone headline. */
function baseTheme(ctx, family) {
  const { pal } = ctx;
  const readable = (c, bg, ratio) => contrast(c, bg) >= ratio;
  if (family === 'B') {
    const bg = pal.primary;
    const accentInk = readable(pal.accent, bg, 3) ? pal.accent : mix(pal.accent, '#ffffff', 0.55);
    return {
      family, bg, dark: true, ink: '#ffffff', soft: mix('#ffffff', bg, 0.28), accentInk, highlight: null,
      button: pal.accent, buttonText: readable('#ffffff', pal.accent, 4.5) ? '#ffffff' : INK, frameRing: accentInk,
      calloutFills: [pal.accent],
    };
  }
  const bg = '#ffffff';
  const ink = readable(pal.primary, bg, 4.5) ? pal.primary : INK;
  // the highlight box: the brand's bright colour when white words read on it, else the deep brand colour
  const highlight = readable('#ffffff', pal.accent, 3) ? pal.accent : pal.primary;
  return {
    family, bg, dark: false, ink, soft: mix(ink, bg, 0.35), accentInk: highlight, highlight, highlightText: '#ffffff',
    button: pal.primary, buttonText: '#ffffff', frameRing: null,
    calloutFills: [pal.primary, highlight, readable('#ffffff', mix(pal.primary, pal.accent, 0.5), 4.5) ? mix(pal.primary, pal.accent, 0.5) : pal.primary],
  };
}

function record(scene, ctx, label, r, x, y, text = null) {
  scene.report.texts.push({ label, size: r.size, width: r.width, height: r.height, x, y });
  if (text) ctx.posterWords.push(text);
}

/** The brand mark: the real logo (on a white plate over a dark poster), else the brand name as a wordmark. Returns its bottom y. */
async function posterMark(scene, ctx, th, { x, y, maxW, maxH, align = 'left' }) {
  const { fonts, brand, W } = ctx;
  if (ctx.logo) {
    const placed = await scene.logo(ctx.logo, { x, y, maxW, maxH, align, plate: th.dark ? { fill: '#ffffff', opacity: 1, radius: maxH * 0.22, pad: maxH * 0.18 } : null });
    ctx.mark = { kind: 'logo', plate: th.dark };
    return placed.y + placed.h;
  }
  if (!brand.name) { ctx.mark = { kind: 'none' }; return y; }
  const r = await fitRuns({ runs: [{ text: brand.name, color: th.styled ? th.ink : (th.dark ? '#ffffff' : th.ink) }], family: fonts.heading, weight: 700, width: maxW, maxHeight: maxH, maxSize: Math.round(maxH * 0.7), minSize: Math.round(20 * (W / 1080)) });
  if (!r) { ctx.mark = { kind: 'none' }; ctx.notes.push('wordmark_hidden_no_room'); return y; }
  const left = align === 'center' ? x - r.width / 2 : align === 'right' ? x - r.width : x;
  await scene.add(r.buffer, left, y);
  scene.report.texts.push({ label: 'wordmark', size: r.size, width: r.width, height: r.height, x: left, y });
  ctx.mark = { kind: 'wordmark' };
  return y + r.height;
}

/** "3/6", small, top-right (carousel slides only). */
async function counter(scene, ctx, th) {
  const { slide, W, u, fonts } = ctx;
  if (!slide?.total) return;
  const r = await renderText({ runs: [{ text: `${slide.index}/${slide.total}`, color: th.soft }], family: fonts.body, weight: 700, size: Math.round(2.5 * u) });
  const x = W - 6 * u - r.width; const y = 6 * u;
  await scene.add(r.buffer, x, y);
  record(scene, ctx, 'counter', r, x, y);
}

/** A rounded pill with fitted text (an optional slot: null when the text does not fit - the slot is hidden). */
async function pillText(ctx, text, { maxW, color, weight = 700, maxSize, minSize, maxLines = 2 }) {
  const { fonts, W } = ctx;
  const min = minSize ?? Math.round(22 * (W / 1080));
  return fitRuns({ runs: [{ text, color }], family: fonts.body, weight, width: maxW, maxHeight: maxSize * 1.3 * maxLines, maxSize, minSize: min, align: 'center', lineGapRatio: 0.02 });
}

/** The CTA as a button (hidden when the words do not fit). Returns its rect or null. */
async function ctaButton(scene, ctx, th, text, { x, y, maxW, align = 'left', h = null }) {
  if (!text) return null;
  const { u } = ctx;
  const t = await pillText(ctx, `${text}  →`, { maxW: maxW - 6 * u, color: th.buttonText, maxSize: Math.round(3.1 * u), maxLines: 1 });
  if (!t) { ctx.hidden.push('cta'); return null; }
  const bw = t.width + 6 * u; const bh = h || t.height + 3 * u;
  const left = align === 'right' ? x - bw : align === 'center' ? x - bw / 2 : x;
  scene.rect({ x: left, y, w: bw, h: bh, radius: bh / 2, fill: th.button });
  await scene.add(t.buffer, left + 3 * u, y + (bh - t.height) / 2);
  record(scene, ctx, 'cta', t, left + 3 * u, y + (bh - t.height) / 2, text);
  ctx.elements.push({ label: 'cta', role: 'body', x: left, y, w: bw, h: bh, size: t.size });
  return { x: left, y, w: bw, h: bh };
}

/** The website: a globe and the bare domain (hidden when there is none or it does not fit). */
async function footer(scene, ctx, th, { x, y, align = 'left', maxW }) {
  const domain = ctx.brief.poster?.footer;
  if (!domain) return null;
  const { u, fonts } = ctx;
  const r = await fitRuns({ runs: [{ text: domain, color: th.footerInk || (th.dark ? '#ffffff' : th.ink) }], family: fonts.body, weight: 600, width: maxW - 5 * u, maxHeight: 4 * u, maxSize: Math.round(2.5 * u), minSize: Math.round(1.8 * u) });
  if (!r) { ctx.hidden.push('footer'); return null; }
  const total = 3.6 * u + 1.2 * u + r.width;
  const left = align === 'center' ? x - total / 2 : x;
  icon(scene, 'globe', { x: left, y: y + (r.height - 3.6 * u) / 2, size: 3.6 * u, color: th.footerInk || (th.dark ? '#ffffff' : th.ink), strokeW: 1.8 });
  await scene.add(r.buffer, left + 4.8 * u, y);
  record(scene, ctx, 'footer', r, left + 4.8 * u, y, domain);
  return { x: left, y, w: total, h: r.height };
}

/** The hero picture in a rounded frame with a soft shadow (and B's ring). */
async function heroFrame(scene, ctx, th, { x, y, w, h, radius }) {
  const { u, image, pal } = ctx;
  if (th.family === 'A') return blendedPicture(scene, ctx, { x, y, w, h });
  scene.rect({ x: x + 1.2 * u, y: y + 1.8 * u, w, h, radius, fill: th.dark ? '#000000' : pal.primary, opacity: th.dark ? 0.28 : 0.12 });
  await scene.photo(image, { x, y, w, h, radius });
  if (th.frameRing) scene.rect({ x: x - 0.8 * u, y: y - 0.8 * u, w: w + 1.6 * u, h: h + 1.6 * u, radius: radius + 0.8 * u, stroke: th.frameRing, strokeW: 0.5 * u });
  ctx.frame = { x, y, w, h };
}

/**
 * The headline (required), fitted strictly: TEXT_DOES_NOT_FIT when the approved words cannot be set at the minimum size.
 * A (highlight theme): the words before the accent, then the accent words (and the few words after them) in a rounded box on their
 * own line, both at the same size. B: one flow with the accent words in the accent colour.
 * Returns { width, height, size, place(scene, left, top) } - `left` is the left edge of the block (centred lines are centred inside it).
 */
async function headline(ctx, th, { width, maxHeight, maxSize, minSize, align }) {
  const { fonts, u } = ctx;
  const text = ctx.brief.hook_headline;
  // the accent chosen for this poster (posterSlot: the planned accent words, else the last content words)
  const preferred = [ctx.brief.poster?.accent].filter(Boolean);
  const { before, accent, after } = accentSplit(text, preferred);
  if (!th.highlight || !accent) {
    const r = await fitRuns({ runs: headlineRuns(text, th, preferred), family: fonts.heading, weight: 800, width, maxHeight, maxSize, minSize, align, lineGapRatio: 0.1 });
    if (!r) throw fail('headline');
    const lines = await greedyLines(text, { family: fonts.heading, weight: 800, size: r.size, maxWidth: width });
    return { width: r.width, height: r.height, size: r.size, lines, place: async (scene, left, top) => { await scene.add(r.buffer, left, top); return [{ r, x: left, y: top }]; } };
  }
  const boxText = `${accent}${after}`.trim();
  const lead = before.trim();
  const padX = 2.2 * u; const padY = 0.9 * u; const gap = 1.2 * u;
  const longest = text.split(/\s+/).sort((a, b) => b.length - a.length)[0] || '';
  for (let size = Math.round(maxSize); size >= minSize; size = Math.floor(size * 0.95)) {
    /* eslint-disable no-await-in-loop */
    const one = lead ? await renderText({ runs: [{ text: lead, color: th.ink }], family: fonts.heading, weight: 800, size, width, align, lineGap: size * 0.06, wrap: 'word' }) : null;
    const two = await renderText({ runs: [{ text: boxText, color: th.highlightText }], family: fonts.heading, weight: 800, size, width: width - 2 * padX, align, lineGap: size * 0.06, wrap: 'word' });
    const wordFits = longest.length < 12 || (await renderText({ runs: [{ text: longest, color: '#000' }], family: fonts.heading, weight: 800, size, width: null })).width <= width - 2 * padX;
    /* eslint-enable no-await-in-loop */
    const boxW = two.width + 2 * padX; const boxH = two.height + 2 * padY;
    const height = (one ? one.height + gap : 0) + boxH;
    const blockW = Math.max(one ? one.width : 0, boxW);
    if (wordFits && height <= maxHeight && blockW <= width + 1 && (!one || one.width <= width + 1)) {
      // eslint-disable-next-line no-await-in-loop
      const lines = [...(lead ? await greedyLines(lead, { family: fonts.heading, weight: 800, size, maxWidth: width }) : []), ...(await greedyLines(boxText, { family: fonts.heading, weight: 800, size, maxWidth: width - 2 * padX }))];
      return {
        width: blockW, height, size, lines, boxed: true,
        place: async (scene, left, top) => {
          const at = (w) => (align === 'center' ? left + (blockW - w) / 2 : left);
          const out = [];
          if (one) { await scene.add(one.buffer, at(one.width), top); out.push({ r: one, x: at(one.width), y: top }); }
          const by = top + (one ? one.height + gap : 0);
          scene.rect({ x: at(boxW), y: by, w: boxW, h: boxH, radius: 1.2 * u, fill: th.highlight });
          await scene.add(two.buffer, at(boxW) + padX, by + padY);
          out.push({ r: two, x: at(boxW) + padX, y: by + padY });
          return out;
        },
      };
    }
  }
  throw fail('headline');
}

/** Draws a fitted headline block and records it. */
async function placeHeadline(scene, ctx, head, left, top) {
  const parts = await head.place(scene, left, top);
  scene.report.texts.push({ label: 'headline', size: head.size, width: head.width, height: head.height, x: left, y: top, parts: parts.length });
  ctx.headlineLines = head.lines || null;
}

// ── Template A ───────────────────────────────────────────────────────────

async function coverA(scene, ctx) {
  const { W, H, u, brief, pal } = ctx;
  const th = themeOf(ctx, 'A');
  scene.rect({ x: 0, y: 0, w: W, h: H, fill: th.bg });
  decor(scene, th, { cx: W / 2, cy: H * 0.68, r: W * 0.42, fill: pal.primary, opacity: 0.06 }, ctx);
  decor(scene, th, { cx: W * 0.9, cy: H * 0.2, r: W * 0.12, fill: th.highlight || th.accentInk, opacity: 0.08 }, ctx);
  const markBottom = await posterMark(scene, ctx, th, { x: W / 2, y: 5 * u, maxW: 30 * u, maxH: 6.5 * u, align: 'center' });
  await counter(scene, ctx, th);
  const minHead = Math.round(MIN_HEADLINE_PX_AT_1080 * (W / 1080));
  const head = await headline(ctx, th, { width: W - 12 * u, maxHeight: H * 0.27, maxSize: Math.round(9.4 * u), minSize: minHead, align: 'center' });
  const hy = Math.max(markBottom + 3 * u, 14 * u);
  await placeHeadline(scene, ctx, head, (W - head.width) / 2, hy);

  const p = brief.poster || {};
  const hasFooter = !!(p.footer || p.cta);
  const top = hy + head.height + 5 * u;
  const bottom = H - (hasFooter ? 12 * u : 6 * u);
  const fw = W - 8 * u;
  await heroFrame(scene, ctx, th, { x: (W - fw) / 2, y: top - 2 * u, w: fw, h: Math.max(20 * u, bottom - top + 2 * u), radius: 3 * u });

  // callouts: fixed positions over the frame's corners (top-left, top-right, bottom-left); no pointers
  const spots = [
    { x: 4 * u, y: top + 3 * u, align: 'left' },
    { x: W - 4 * u, y: top + 13 * u, align: 'right' },
    { x: 4 * u, y: null, align: 'left' },
  ];
  const placed = [];
  for (const [i, text] of (p.callouts || []).slice(0, 3).entries()) {
    const fill = th.calloutFills[i % th.calloutFills.length];
    const color = th.chipText || (contrast('#ffffff', fill) >= 4.5 ? '#ffffff' : INK);
    // eslint-disable-next-line no-await-in-loop
    const t = await pillText(ctx, text, { maxW: 34 * u, color, maxSize: Math.round(2.7 * u) });
    if (!t) { ctx.hidden.push(`callout_${i + 1}`); continue; } // eslint-disable-line no-continue
    const pw = t.width + 4.4 * u; const ph = t.height + 2.4 * u;
    const s = spots[i];
    const left = s.align === 'right' ? s.x - pw : s.x;
    const y = s.y ?? (bottom - ph - 4 * u);
    // never on top of another callout
    if (placed.some((q) => left < q.x + q.w && left + pw > q.x && y < q.y + q.h + u && y + ph + u > q.y)) { ctx.hidden.push(`callout_${i + 1}`); continue; } // eslint-disable-line no-continue
    scene.rect({ x: left + 0.6 * u, y: y + 0.8 * u, w: pw, h: ph, radius: Math.min(ph / 2, 3.2 * u), fill: '#000000', opacity: 0.12 });
    scene.rect({ x: left, y, w: pw, h: ph, radius: Math.min(ph / 2, 3.2 * u), fill });
    // eslint-disable-next-line no-await-in-loop
    await scene.add(t.buffer, left + (pw - t.width) / 2, y + (ph - t.height) / 2);
    record(scene, ctx, `callout_${i + 1}`, t, left + (pw - t.width) / 2, y + (ph - t.height) / 2, text);
    placed.push({ x: left, y, w: pw, h: ph });
    ctx.elements.push({ label: `callout_${i + 1}`, role: 'body', x: left, y, w: pw, h: ph, size: t.size, pill: true });
  }

  if (hasFooter) {
    const fy = H - 8.4 * u;
    const btn = await ctaButton(scene, ctx, th, p.cta, { x: W - 6 * u, y: fy - 1.6 * u, maxW: W * 0.5, align: 'right', h: 6.2 * u });
    await footer(scene, ctx, th, { x: 6 * u, y: fy, maxW: (btn ? btn.x : W - 6 * u) - 8 * u });
  }
}

async function pointA(scene, ctx) { return pointSlide(scene, ctx, themeOf(ctx, 'A')); }
async function ctaA(scene, ctx) { return ctaSlide(scene, ctx, themeOf(ctx, 'A')); }

// ── Template B ───────────────────────────────────────────────────────────

async function coverB(scene, ctx) {
  const { W, H, u, brief, pal } = ctx;
  const th = themeOf(ctx, 'B');
  scene.rect({ x: 0, y: 0, w: W, h: H, fill: th.bg });
  decor(scene, th, { cx: -W * 0.04, cy: H * 0.08, r: W * 0.2, fill: '#ffffff', opacity: 0.06 }, ctx);
  decor(scene, th, { cx: W * 0.1, cy: H * 0.78, r: W * 0.16, fill: pal.accent, opacity: 0.14 }, ctx);
  await posterMark(scene, ctx, th, { x: 5.5 * u, y: 5 * u, maxW: 28 * u, maxH: 7 * u });
  await counter(scene, ctx, th);
  const p = brief.poster || {};
  const icons = (p.callouts || []).slice(0, 3);
  const panelH = icons.length ? 21 * u : 0;
  const footerY = H - 7 * u;
  const panelY = footerY - 3 * u - panelH;

  // the two-tone headline across the width, the CTA under it, then the picture in a LARGE ARC that bleeds off the right edge; the
  // crop is made for the visible part of the arc only, so the subject is never cut by the canvas edge (Step 0 problem 1)
  const colX = 6 * u; const headY = 18 * u;
  const head = await fitRuns({ runs: headlineRuns(brief.hook_headline, th, [brief.poster?.accent].filter(Boolean)), family: ctx.fonts.heading, weight: 800, width: W - 12 * u, maxHeight: H * 0.25, maxSize: Math.round(8.6 * u), minSize: Math.round(56 * (W / 1080)), lineGapRatio: 0.1 });
  if (!head) throw fail('headline');
  await scene.add(head.buffer, colX, headY);
  record(scene, ctx, 'headline', head, colX, headY);
  ctx.headlineLines = await greedyLines(brief.hook_headline, { family: ctx.fonts.heading, weight: 800, size: head.size, maxWidth: W - 12 * u });
  let y = headY + head.height + 3.5 * u;
  const btn = await ctaButton(scene, ctx, th, p.cta, { x: colX, y, maxW: W * 0.6 });
  if (btn) y = btn.y + btn.h;
  const arcTop = y + 4 * u;
  const arcBottom = (icons.length ? panelY + panelH * 0.45 : footerY - 3 * u);
  if (arcBottom - arcTop < 30 * u) throw fail('stack');
  const r = Math.max(W * 0.42, (arcBottom - arcTop) / 2 + 2 * u);
  const cx = W * 0.8; const cy = arcTop + r;
  await arcPicture(scene, ctx, { cx, cy, r, top: arcTop, bottom: arcBottom, ring: th.frameRing });

  if (icons.length) {
    scene.rect({ x: 4 * u + 0.6 * u, y: panelY + 1 * u, w: W - 8 * u, h: panelH, radius: 2.8 * u, fill: '#000000', opacity: 0.18 });
    scene.rect({ x: 4 * u, y: panelY, w: W - 8 * u, h: panelH, radius: 2.8 * u, fill: '#ffffff' });
    const colWi = (W - 8 * u) / icons.length;
    for (const [i, text] of icons.entries()) {
      const x0 = 4 * u + i * colWi;
      if (i) scene.rect({ x: x0 - 0.15 * u, y: panelY + 4 * u, w: 0.3 * u, h: panelH - 8 * u, fill: '#E2E6F0' });
      const c = i === 1 ? pal.accent : pal.primary;
      const iconColor = contrast(c, '#ffffff') >= 3 ? c : pal.primary;
      icon(scene, iconFor(text), { x: x0 + colWi / 2 - 2.8 * u, y: panelY + 2.8 * u, size: 5.6 * u, color: iconColor, strokeW: 2 });
      // eslint-disable-next-line no-await-in-loop
      const t = await fitRuns({ runs: [{ text, color: INK }], family: ctx.fonts.body, weight: 600, width: colWi - 4 * u, maxHeight: panelH - 12 * u, maxSize: Math.round(2.5 * u), minSize: Math.round(1.9 * u), align: 'center', lineGapRatio: 0.02 });
      if (!t) { ctx.hidden.push(`icon_${i + 1}`); continue; } // eslint-disable-line no-continue
      await scene.add(t.buffer, x0 + (colWi - t.width) / 2, panelY + 10 * u); // eslint-disable-line no-await-in-loop
      record(scene, ctx, `icon_${i + 1}`, t, x0 + (colWi - t.width) / 2, panelY + 10 * u, text);
    }
  }
  await footer(scene, ctx, th, { x: 6 * u, y: footerY - 1 * u, maxW: W * 0.6 });
}

/**
 * The picture inside a big circle centred at (cx, cy), drawn only where the circle is on the canvas and between top/bottom. The picture
 * is cropped (attention) to that VISIBLE box, so its subject sits in what shows.
 */
async function arcPicture(scene, ctx, { cx, cy, r, top, bottom, ring }) {
  const { W, u } = ctx;
  const x0 = Math.max(0, Math.round(cx - r)); const x1 = W;
  const y0 = Math.round(Math.max(top, cy - r)); const y1 = Math.round(Math.min(bottom, cy + r));
  const w = x1 - x0; const h = y1 - y0;
  const fitted = await sharp(ctx.image).resize({ width: w, height: h, fit: 'cover', position: sharp.strategy.attention }).png().toBuffer();
  const mask = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}"><circle cx="${cx - x0}" cy="${cy - y0}" r="${r}" fill="#fff"/></svg>`;
  const masked = await sharp(fitted).composite([{ input: Buffer.from(mask), blend: 'dest-in' }]).png().toBuffer();
  if (ring) scene.circle({ cx, cy, r: r + 1.6 * u, stroke: ring, strokeW: 0.9 * u, fill: 'none' });
  await scene.add(masked, x0, y0);
  ctx.frame = { x: x0, y: y0, w, h, arc: true };
}

/**
 * Template A's picture: no frame - it blends into the white poster through feathered edges (the image model is asked for the subject
 * on seamless white, so the edge fade is invisible when it complied and hides a background edge when it did not).
 */
async function blendedPicture(scene, ctx, { x, y, w, h }) {
  const W2 = Math.round(w); const H2 = Math.round(h);
  const { data: fitted, info } = await sharp(ctx.image).resize({ width: W2, height: H2, fit: 'cover', position: sharp.strategy.attention }).png().toBuffer({ resolveWithObject: true });
  const f = Math.round(Math.min(W2, H2) * 0.07);
  const mask = `<svg xmlns="http://www.w3.org/2000/svg" width="${W2}" height="${H2}"><defs><filter id="fe" x="-10%" y="-10%" width="120%" height="120%"><feGaussianBlur stdDeviation="${f * 0.6}"/></filter></defs><rect x="${f}" y="${f}" width="${W2 - 2 * f}" height="${H2 - 2 * f}" rx="${f}" fill="#fff" filter="url(#fe)"/></svg>`;
  const masked = await sharp(fitted).composite([{ input: Buffer.from(mask), blend: 'dest-in' }]).png().toBuffer();
  await scene.add(masked, x, y);
  const meta = await sharp(ctx.image).metadata();
  ctx.frame = { x, y, w: W2, h: H2, blended: true, crop: { rawW: meta.width, rawH: meta.height, scale: Math.max(W2 / meta.width, H2 / meta.height), left: info.cropOffsetLeft || 0, top: info.cropOffsetTop || 0 } };
}

async function pointB(scene, ctx) { return pointSlide(scene, ctx, themeOf(ctx, 'B')); }
async function ctaB(scene, ctx) { return ctaSlide(scene, ctx, themeOf(ctx, 'B')); }

// ── shared inner slides ─────────────────────────────────────────────────

/** A point slide: logo + counter, the number badge, the slide's words (accent words), its own picture in a frame. */
async function pointSlide(scene, ctx, th) {
  const { W, H, u, brief, pal, fonts } = ctx;
  scene.rect({ x: 0, y: 0, w: W, h: H, fill: th.bg });
  if (th.dark) decor(scene, th, { cx: W * 0.96, cy: H * 0.9, r: W * 0.22, fill: pal.accent, opacity: 0.14 }, ctx);
  else decor(scene, th, { cx: W * 0.08, cy: H * 0.9, r: W * 0.24, fill: pal.primary, opacity: 0.05 }, ctx);
  await posterMark(scene, ctx, th, { x: 6 * u, y: 5 * u, maxW: 24 * u, maxH: 5.6 * u });
  await counter(scene, ctx, th);
  let y = 15 * u;
  if (brief.number != null) {
    const badgeFill = th.dark ? th.accentInk : (th.highlight || th.accentInk);
    const numColor = contrast('#ffffff', badgeFill) >= 3 ? '#ffffff' : INK;
    const n = await renderText({ runs: [{ text: String(brief.number).padStart(2, '0'), color: numColor }], family: fonts.heading, weight: 800, size: Math.round(4.2 * u) });
    const rr = 5.2 * u;
    scene.circle({ cx: 6 * u + rr, cy: y + rr, r: rr, fill: badgeFill });
    await scene.add(n.buffer, 6 * u + rr - n.width / 2, y + rr - n.height / 2);
    record(scene, ctx, 'number', n, 6 * u + rr - n.width / 2, y + rr - n.height / 2);
    ctx.elements.push({ label: 'number', role: 'badge', x: 6 * u, y, w: 2 * rr, h: 2 * rr, size: n.size });
    y += 2 * rr + 3 * u;
  }
  const minHead = Math.round(52 * (W / 1080));
  const head = await headline(ctx, th, { width: W - 12 * u, maxHeight: H * 0.3, maxSize: Math.round(7.4 * u), minSize: minHead, align: 'left' });
  await placeHeadline(scene, ctx, head, 6 * u, y);
  const top = y + head.height + 4.5 * u;
  const bottom = H - 7 * u;
  await heroFrame(scene, ctx, th, { x: 6 * u, y: top, w: W - 12 * u, h: Math.max(20 * u, bottom - top), radius: 3 * u });
}

/** The CTA slide: logo, the CTA words big (accent words), the picture, the button (when different words) and the website. */
async function ctaSlide(scene, ctx, th) {
  const { W, H, u, brief, pal } = ctx;
  scene.rect({ x: 0, y: 0, w: W, h: H, fill: th.bg });
  decor(scene, th, { cx: W / 2, cy: H * 0.62, r: W * 0.4, fill: th.dark ? pal.accent : pal.primary, opacity: th.dark ? 0.12 : 0.05 }, ctx);
  const markBottom = await posterMark(scene, ctx, th, { x: W / 2, y: 5 * u, maxW: 30 * u, maxH: 6.5 * u, align: 'center' });
  await counter(scene, ctx, th);
  const minHead = Math.round(MIN_HEADLINE_PX_AT_1080 * (W / 1080));
  const head = await headline(ctx, th, { width: W - 14 * u, maxHeight: H * 0.24, maxSize: Math.round(9 * u), minSize: minHead, align: 'center' });
  const hy = Math.max(markBottom + 4 * u, 15 * u);
  await placeHeadline(scene, ctx, head, (W - head.width) / 2, hy);
  const p = brief.poster || {};
  const bottomBand = (p.cta ? 11 * u : 0) + (p.footer ? 8 * u : 0) + 6 * u;
  const top = hy + head.height + 4.5 * u;
  const fw = W - 30 * u;
  await heroFrame(scene, ctx, th, { x: (W - fw) / 2, y: top, w: fw, h: Math.max(18 * u, H - bottomBand - top), radius: 3 * u });
  let y = H - bottomBand + 3 * u;
  const btn = await ctaButton(scene, ctx, th, p.cta, { x: W / 2, y, maxW: W - 20 * u, align: 'center', h: 7 * u });
  if (btn) y += btn.h + 3 * u;
  await footer(scene, ctx, th, { x: W / 2, y, align: 'center', maxW: W * 0.7 });
}

/** The old poster layouts by id. */
export const POSTER_LAYOUTS_V1 = Object.freeze({
  poster_a_cover: coverA, poster_a_point: pointA, poster_a_cta: ctaA,
  poster_b_cover: coverB, poster_b_point: pointB, poster_b_cta: ctaB,
});

/** Draws one poster layout; prepares the per-render bookkeeping the report carries. */
export async function drawPosterV1(scene, ctx) {
  ctx.posterWords = [];
  ctx.hidden = [];
  ctx.notes = [];
  ctx.elements = [];
  ctx.decorCount = 0;
  ctx.skeleton = 'v1';
  const draw = POSTER_LAYOUTS_V1[ctx.brief.layout];
  await draw(scene, ctx);
  // contrast record for the report (the poster's own surfaces are known colours, not measured pixels)
  const th = themeOf(ctx, posterFamilyOf(ctx.brief.layout));
  ctx.legibility = { color: th.ink, scrim: null, contrast: Math.round(contrast(th.bg, th.ink) * 100) / 100 };
  if (!ctx.mark) ctx.mark = { kind: 'none' };
}

export default { POSTER_LAYOUTS_V1, drawPosterV1 };
