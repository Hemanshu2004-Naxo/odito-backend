/**
 * wixSeoTags: pure logic for one Wix page's SEO tags. No network, no database.
 *
 * Wix facts this file is built on (Wix Item SEO Tags v1 docs):
 *   - `tags` are the page's OWN overrides; an empty list (hasOverride:false) means every tag is inherited.
 *     `resolvedTags` are what the page is expected to render with (own + inherited).
 *   - Set Item SEO Tags REPLACES `tags` in full, so a write must send every existing override, unchanged, with only the
 *     title and description edited. Tags it does not send would be dropped (and fall back to inheritance).
 *   - Get/List read the SAVED (draft) revision only, never the published one. The only way to see what is live is the
 *     public page's <head>. publish:true writes the same payload to the published revision, so anything that differs
 *     between draft and live (other than the two fields we change) would be overwritten or published by our write.
 *   - Tags carry `custom` (Advanced/Custom Tags list) and `disabled` (stored but not rendered); both are preserved.
 */
import * as cheerio from 'cheerio';

export class WixTagError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'WixTagError';
    this.code = code;
    this.details = details;
  }
}

const lower = (v) => String(v ?? '').trim().toLowerCase();
export const normText = (v) => String(v ?? '').replace(/\s+/g, ' ').trim();
const normUrl = (v) => normText(v).replace(/\/+$/, '').toLowerCase();

/** A resolvedTags entry is either a Tag or { tag: Tag, source }. */
export const unwrapResolved = (entry) => (entry && typeof entry === 'object' && entry.tag && typeof entry.tag === 'object' ? entry.tag : entry);

/** Stable identity of a tag: what it controls in <head>. Null for a tag we cannot identify. */
export function tagKey(tag) {
  if (!tag || typeof tag !== 'object') return null;
  const type = lower(tag.type);
  const props = tag.props && typeof tag.props === 'object' ? tag.props : {};
  if (type === 'title') return 'title';
  if (type === 'meta') {
    if (props.name) return `meta:name:${lower(props.name)}`;
    if (props.property) return `meta:property:${lower(props.property)}`;
    if (props['http-equiv']) return `meta:http-equiv:${lower(props['http-equiv'])}`;
    return null;
  }
  if (type === 'link') {
    if (!props.rel) return null;
    return `link:${lower(props.rel)}${props.hreflang ? `:${lower(props.hreflang)}` : ''}`;
  }
  if (type === 'script') return lower(props.type) === 'application/ld+json' ? 'script:ld+json' : null;
  return null;
}

/** The value a tag renders: title text, meta content, link href, or canonical JSON for structured data. */
export function tagValue(tag) {
  const type = lower(tag?.type);
  const props = tag?.props && typeof tag.props === 'object' ? tag.props : {};
  if (type === 'title') return normText(tag.children);
  if (type === 'meta') return normText(props.content);
  if (type === 'link') return normText(props.href);
  if (type === 'script') return canonicalJsonText(tag.children);
  return normText(tag?.children);
}

function canonicalJsonText(text) {
  try {
    const sort = (v) => (Array.isArray(v) ? v.map(sort) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sort(v[k])])) : v);
    return JSON.stringify(sort(JSON.parse(String(text ?? ''))));
  } catch {
    return normText(text);
  }
}

const TITLE_KEY = 'title';
const DESCRIPTION_KEY = 'meta:name:description';
const isTitleTag = (t) => tagKey(t) === TITLE_KEY;
const isDescriptionTag = (t) => tagKey(t) === DESCRIPTION_KEY;

/** Title + description a set of tags renders (enabled tags only); null when absent. */
export function titleAndDescription(tags) {
  const list = (Array.isArray(tags) ? tags : []).map(unwrapResolved).filter((t) => t && t.disabled !== true);
  const title = list.find(isTitleTag);
  const description = list.find(isDescriptionTag);
  return { title: title ? tagValue(title) : null, description: description ? tagValue(description) : null };
}

/**
 * The full tags array to send: every existing override kept exactly (order, custom, disabled, props, meta), with only
 * the title text and the description content replaced, or appended when the page has no override for them.
 * Refuses (WixTagError) when that would not do what the person approved: a duplicate or a disabled title/description.
 */
export function mergeTitleDescription(existingTags, { title, description }) {
  const tags = Array.isArray(existingTags) ? existingTags : [];
  const titleIdx = tags.map((t, i) => (isTitleTag(t) ? i : -1)).filter((i) => i >= 0);
  const descIdx = tags.map((t, i) => (isDescriptionTag(t) ? i : -1)).filter((i) => i >= 0);
  if (titleIdx.length > 1) throw new WixTagError('DUPLICATE_TITLE_TAG', 'This page has more than one title tag saved in Wix, so Odito cannot tell which one to change.');
  if (descIdx.length > 1) throw new WixTagError('DUPLICATE_DESCRIPTION_TAG', 'This page has more than one meta description saved in Wix, so Odito cannot tell which one to change.');
  if (titleIdx.length && tags[titleIdx[0]].disabled === true) {
    throw new WixTagError('TITLE_TAG_DISABLED', 'The SEO title of this page is switched off in Wix (disabled tag). Turn it back on in Wix before changing it from Odito.');
  }
  if (descIdx.length && tags[descIdx[0]].disabled === true) {
    throw new WixTagError('DESCRIPTION_TAG_DISABLED', 'The meta description of this page is switched off in Wix (disabled tag). Turn it back on in Wix before changing it from Odito.');
  }

  // A field left undefined is not touched at all (an inherited title stays inherited, e.g. a product title pattern).
  const out = tags.map((t) => JSON.parse(JSON.stringify(t)));
  if (title !== undefined) {
    if (titleIdx.length) out[titleIdx[0]].children = title;
    else out.push({ type: 'title', children: title });
  }
  if (description !== undefined) {
    if (descIdx.length) out[descIdx[0]].props = { ...(out[descIdx[0]].props || {}), content: description };
    else out.push({ type: 'meta', props: { name: 'description', content: description } });
  }
  return out;
}

/** The tags other than title/description, as comparable { key, value, disabled, custom } records. */
export function unrelatedTags(tags) {
  return (Array.isArray(tags) ? tags : []).filter((t) => !isTitleTag(t) && !isDescriptionTag(t));
}

// ── public <head> ──────────────────────────────────────────────────────────────────────────────────────────────────

/** Every SEO-relevant thing in a page's <head>, keyed like tagKey(). Values are arrays (a key can repeat). */
export function parseHead(html) {
  const $ = cheerio.load(String(html || ''));
  const map = new Map();
  const add = (key, value) => { if (!key) return; if (!map.has(key)) map.set(key, []); map.get(key).push(value); };
  const titleText = $('head title').first().text() || $('title').first().text();
  if (titleText) add(TITLE_KEY, normText(titleText));
  $('meta').each((_, el) => {
    const a = el.attribs || {};
    const key = a.name ? `meta:name:${lower(a.name)}` : a.property ? `meta:property:${lower(a.property)}` : a['http-equiv'] ? `meta:http-equiv:${lower(a['http-equiv'])}` : null;
    if (key && a.content !== undefined) add(key, normText(a.content));
  });
  $('link[rel]').each((_, el) => {
    const a = el.attribs || {};
    add(`link:${lower(a.rel)}${a.hreflang ? `:${lower(a.hreflang)}` : ''}`, normText(a.href));
  });
  $('script[type="application/ld+json"]').each((_, el) => add('script:ld+json', canonicalJsonText($(el).html())));
  const first = (key) => (map.get(key) || [])[0] ?? null;
  return {
    map,
    title: first(TITLE_KEY),
    description: first(DESCRIPTION_KEY),
    canonical: first('link:canonical'),
    count: (key) => (map.get(key) || []).length,
    has: (key) => map.has(key),
    values: (key) => map.get(key) || [],
  };
}

/** Wix page ids named in the public HTML (Thunderbolt viewer model). Used only as a supporting homepage signal. */
export function pageIdsInHtml(html) {
  const text = String(html || '');
  const strong = new Set();
  const weak = new Set();
  for (const m of text.matchAll(/"(?:homePageId|mainPageId)"\s*:\s*"([A-Za-z0-9_-]{2,64})"/g)) strong.add(m[1]);
  // Router config: the "./" route is the homepage.
  for (const m of text.matchAll(/"\.\/"\s*:\s*\{[^{}]{0,400}?"pageId"\s*:\s*"([A-Za-z0-9_-]{2,64})"/g)) strong.add(m[1]);
  for (const m of text.matchAll(/"pageId"\s*:\s*"([A-Za-z0-9_-]{2,64})"/g)) weak.add(m[1]);
  return { strong: [...strong], weak: [...weak] };
}

export const sameUrl = (a, b) => !!a && !!b && normUrl(a) === normUrl(b);

/**
 * Which STATIC_PAGE item is the published homepage. Two independent signals; they must not disagree:
 *   canonical: the item whose resolved canonical link is the site's primary published URL;
 *   html:      a page id the public homepage HTML names as the homepage (or the only listed item it names).
 * @returns {{ itemId: string, evidence: string[] }}
 */
export function matchHomepage({ items, homeUrl, html }) {
  const list = Array.isArray(items) ? items : [];
  const ids = new Set(list.map((i) => String(i.itemId)));
  const byCanonical = list.filter((i) => (i.resolvedTags || []).map(unwrapResolved).some((t) => tagKey(t) === 'link:canonical' && sameUrl(tagValue(t), homeUrl)));
  const canonicalIds = [...new Set(byCanonical.map((i) => String(i.itemId)))];

  const found = pageIdsInHtml(html);
  const strong = found.strong.filter((id) => ids.has(id));
  const weak = found.weak.filter((id) => ids.has(id));
  const htmlIds = strong.length ? [...new Set(strong)] : (weak.length === 1 ? weak : []);

  if (canonicalIds.length > 1) {
    throw new WixTagError('HOMEPAGE_AMBIGUOUS', `More than one Wix page has the homepage URL as its canonical (${canonicalIds.join(', ')}), so Odito cannot tell which page is the homepage.`);
  }
  if (htmlIds.length > 1 && !canonicalIds.length) {
    throw new WixTagError('HOMEPAGE_AMBIGUOUS', `The public homepage names more than one Wix page (${htmlIds.join(', ')}), so Odito cannot tell which page is the homepage.`);
  }
  if (canonicalIds.length && htmlIds.length && !htmlIds.includes(canonicalIds[0])) {
    throw new WixTagError('HOMEPAGE_SIGNALS_DISAGREE', `Wix says page ${canonicalIds[0]} has the homepage URL, but the public homepage names page ${htmlIds.join(', ')}. Odito will not guess.`);
  }
  const itemId = canonicalIds[0] || (htmlIds.length === 1 ? htmlIds[0] : null);
  if (!itemId) {
    throw new WixTagError('HOMEPAGE_NOT_MATCHED', `None of the ${list.length} Wix pages could be matched to the published homepage ${homeUrl}: no page has it as its canonical URL and the public page does not name one.`);
  }
  const evidence = [];
  if (canonicalIds[0] === itemId) evidence.push(`Wix reports page ${itemId}'s canonical URL as ${homeUrl}.`);
  if (htmlIds.includes(itemId)) evidence.push(`The public homepage HTML names page ${itemId}.`);
  return { itemId, evidence };
}

// ── draft vs live ──────────────────────────────────────────────────────────────────────────────────────────────────

// Social copies of the title/description: when a page does not override them, Wix renders them from the title and
// description, so they legitimately follow whatever the title/description are and are not compared.
const DERIVED_KEYS = new Set(['meta:property:og:title', 'meta:property:og:description', 'meta:name:twitter:title', 'meta:name:twitter:description']);
// Families of live tags that Item SEO Tags manage. A live tag of these kinds that Wix's draft does not know about at
// all is a live-only tag (published but not in the draft). Other <head> tags (viewport, generator, site verification,
// Wix runtime tags) are not page SEO tags and are ignored.
const LIVE_ONLY_SCAN = (key) => key === 'link:canonical' || key === 'meta:name:robots' || key === 'meta:name:keywords'
  || /^meta:property:og:(title|description|image|type|url)$/.test(key) || /^meta:name:twitter:(card|title|description|image)$/.test(key);
const sameValue = (key, a, b) => (key.startsWith('link:') || key === 'meta:property:og:url' ? sameUrl(a, b) : normText(a) === normText(b));

/**
 * Can draft and live be reconciled safely for a write that changes ONLY the title and description?
 * Our publish copies the draft's full tags to the live revision, so every OTHER tag must already be the same in both.
 *
 * @param {{ tags: object[], resolvedTags: object[]|null }} draft   Get Item SEO Tags (saved revision)
 * @param {ReturnType<typeof parseHead>} live                       the public homepage's <head>
 * @returns {{ safe: boolean, conflicts: {key, reason, draft, live}[], checked: number, limited: boolean }}
 */
export function reconcileDraftAndLive(draft, live) {
  const conflicts = [];
  const checked = new Set();
  const own = unrelatedTags(draft?.tags);
  const ownKeys = new Set(own.map(tagKey).filter(Boolean));

  // 1. Every override we will re-send must already be live exactly as saved (else our publish would push a draft-only edit).
  for (const tag of own) {
    const key = tagKey(tag);
    if (!key) {
      conflicts.push({ key: `unknown:${lower(tag?.type) || 'tag'}`, reason: 'unreadable_override', draft: null, live: null });
      continue;
    }
    checked.add(key);
    const value = tagValue(tag);
    const liveValues = live.values(key);
    if (tag.disabled === true) {
      if (liveValues.some((v) => sameValue(key, v, value))) conflicts.push({ key, reason: 'disabled_in_draft_but_live', draft: value, live: value });
      continue;
    }
    if (key === 'script:ld+json') {
      if (!liveValues.includes(value)) conflicts.push({ key, reason: 'draft_only', draft: 'structured data', live: null });
      continue;
    }
    if (!liveValues.length) conflicts.push({ key, reason: 'draft_only', draft: value, live: null });
    else if (!liveValues.some((v) => sameValue(key, v, value))) conflicts.push({ key, reason: 'draft_live_differ', draft: value, live: liveValues[0] });
  }

  // 2. Inherited tags Wix expects the page to render: a different live value means the live revision has its own value.
  const resolved = Array.isArray(draft?.resolvedTags) ? draft.resolvedTags.map(unwrapResolved) : null;
  const resolvedKeys = new Set();
  if (resolved) {
    for (const tag of resolved) {
      const key = tagKey(tag);
      if (!key) continue;
      resolvedKeys.add(key);
      if (key === TITLE_KEY || key === DESCRIPTION_KEY || DERIVED_KEYS.has(key) || ownKeys.has(key) || key === 'script:ld+json' || tag.disabled === true) continue;
      checked.add(key);
      const liveValues = live.values(key);
      if (liveValues.length && !liveValues.some((v) => sameValue(key, v, tagValue(tag)))) {
        conflicts.push({ key, reason: 'draft_live_differ', draft: tagValue(tag), live: liveValues[0] });
      }
    }
    // 3. Live-only: a page SEO tag on the live page that the draft does not have at all.
    for (const key of live.map.keys()) {
      if (!LIVE_ONLY_SCAN(key) || resolvedKeys.has(key) || ownKeys.has(key) || DERIVED_KEYS.has(key)) continue;
      conflicts.push({ key, reason: 'live_only', draft: null, live: live.values(key)[0] });
    }
  }
  // Without resolvedTags (Wix did not return them) only check 1 runs: `limited` tells the caller.

  return { safe: conflicts.length === 0, conflicts, checked: checked.size, limited: !resolved };
}

const KEY_LABELS = {
  'link:canonical': 'canonical URL',
  'meta:name:robots': 'robots (index/follow) tag',
  'meta:name:keywords': 'keywords tag',
  'script:ld+json': 'structured data',
};
export function keyLabel(key) {
  if (KEY_LABELS[key]) return KEY_LABELS[key];
  const m = /^meta:(?:name|property|http-equiv):(.+)$/.exec(key || '');
  return m ? `"${m[1]}" meta tag` : key;
}

/** A person-readable explanation of why the write was stopped. */
export function explainConflicts(conflicts) {
  const reasons = {
    draft_only: (c) => `the ${keyLabel(c.key)} is saved in the Wix draft but is not on the live page`,
    draft_live_differ: (c) => `the ${keyLabel(c.key)} is different in the Wix draft ("${c.draft}") and on the live page ("${c.live}")`,
    live_only: (c) => `the live page has a ${keyLabel(c.key)} ("${c.live}") that the Wix draft does not have`,
    disabled_in_draft_but_live: (c) => `the ${keyLabel(c.key)} is switched off in the Wix draft but still on the live page`,
    unreadable_override: () => 'the page has a saved SEO tag Odito cannot read',
  };
  const parts = conflicts.slice(0, 5).map((c) => (reasons[c.reason] || (() => c.key))(c));
  const more = conflicts.length > 5 ? `, and ${conflicts.length - 5} more` : '';
  return `Odito stopped before changing anything: ${parts.join('; ')}${more}. Wix replaces the page's whole tag list when it publishes, so writing now would overwrite or publish these. Publish the site in Wix (or make draft and live match) and try again.`;
}

// ── canonical + robots ─────────────────────────────────────────────────────────────────────────────────────────────

export const CANONICAL_KEY = 'link:canonical';
export const ROBOTS_KEY = 'meta:name:robots';
const isCanonicalTag = (t) => tagKey(t) === CANONICAL_KEY;
const isRobotsTag = (t) => tagKey(t) === ROBOTS_KEY;

/**
 * The page's effective canonical URL and robots content, and where each comes from:
 * 'page' (its own enabled override), 'inherited' (Wix's default / the site's settings), or null when there is none.
 */
export function canonicalAndRobots(ownTags, resolvedTags) {
  const own = (Array.isArray(ownTags) ? ownTags : []).filter((t) => t && t.disabled !== true);
  const resolved = (Array.isArray(resolvedTags) ? resolvedTags : []).map(unwrapResolved).filter((t) => t && t.disabled !== true);
  const pick = (test) => {
    const mine = own.find(test);
    if (mine) return { value: tagValue(mine), source: 'page' };
    const inherited = resolved.find(test);
    return inherited ? { value: tagValue(inherited), source: 'inherited' } : { value: null, source: null };
  };
  const canonical = pick(isCanonicalTag);
  const robots = pick(isRobotsTag);
  return { canonical: canonical.value, canonicalSource: canonical.source, robots: robots.value, robotsSource: robots.source };
}

// Directives that carry a value after a colon ("max-snippet:20"): not a user-agent prefix.
const VALUED_DIRECTIVES = new Set(['max-snippet', 'max-image-preview', 'max-video-preview', 'unavailable_after']);

/** "noindex, NOFOLLOW , max-image-preview:large" -> ['noindex', 'nofollow', 'max-image-preview:large'] (none/all kept). */
export function robotsTokens(content) {
  return String(content ?? '').split(',').map((t) => t.trim().toLowerCase().replace(/\s*:\s*/g, ':')).filter(Boolean);
}

/** The index/follow flags a list of robots directives sets ('none' = noindex + nofollow). */
export function robotsFlags(tokens) {
  const list = Array.isArray(tokens) ? tokens : robotsTokens(tokens);
  return {
    noindex: list.includes('noindex') || list.includes('none'),
    nofollow: list.includes('nofollow') || list.includes('none'),
  };
}

/**
 * The directives of an X-Robots-Tag header that apply to every crawler or to Google. A "otherbot: noindex" part
 * applies to that crawler only and is left out. Several headers arrive joined with ", ".
 */
export function headerRobotsTokens(header) {
  const out = [];
  let agent = null;
  for (const raw of String(header ?? '').split(',')) {
    const part = raw.trim().toLowerCase();
    if (!part) continue;
    const m = /^([a-z0-9_.-]+)\s*:\s*(.+)$/.exec(part);
    if (m && !VALUED_DIRECTIVES.has(m[1])) {
      agent = m[1];
      if (agent === 'googlebot' || agent === '*') out.push(m[2].trim());
      continue;
    }
    if (agent === null || agent === 'googlebot' || agent === '*') out.push(part.replace(/\s*:\s*/g, ':'));
  }
  return out;
}

/**
 * Robots content with ONLY the index and/or follow directive changed. Every other directive (max-image-preview,
 * noarchive, ...) is kept in its place; 'none'/'all' are expanded first so the untouched half survives. A directive
 * that is turned off is written as its explicit opposite ("index" / "follow"), so the page's own tag says what was
 * approved whatever the site's defaults are. A flag left undefined is not touched.
 */
export function mergeRobotsContent(content, { noindex, nofollow } = {}) {
  let list = [];
  for (const t of robotsTokens(content)) {
    if (t === 'none') list.push('noindex', 'nofollow');
    else if (t === 'all') list.push('index', 'follow');
    else list.push(t);
  }
  const setPair = (pos, neg, on, fallbackAt) => {
    const at = list.findIndex((t) => t === pos || t === neg);
    list = list.filter((t) => t !== pos && t !== neg);
    const where = at >= 0 ? Math.min(at, list.length) : Math.min(fallbackAt(), list.length);
    list.splice(where, 0, on ? neg : pos);
  };
  if (noindex !== undefined) setPair('index', 'noindex', noindex === true, () => 0);
  if (nofollow !== undefined) {
    setPair('follow', 'nofollow', nofollow === true, () => {
      const i = list.findIndex((t) => t === 'index' || t === 'noindex');
      return i >= 0 ? i + 1 : 0;
    });
  }
  return [...new Set(list)].join(', ');
}

/** What the public page tells search engines: every robots meta tag plus the X-Robots-Tag header. */
export function effectiveRobots(head, headers = {}) {
  const metaValues = head?.values ? head.values(ROBOTS_KEY) : [];
  const header = headers?.['x-robots-tag'] ?? null;
  const metaTokens = metaValues.flatMap(robotsTokens);
  const headerTokens = headerRobotsTokens(header);
  const meta = robotsFlags(metaTokens);
  const fromHeader = robotsFlags(headerTokens);
  return {
    meta: metaValues,
    header: header || null,
    metaNoindex: meta.noindex,
    metaNofollow: meta.nofollow,
    headerNoindex: fromHeader.noindex,
    headerNofollow: fromHeader.nofollow,
    noindex: meta.noindex || fromHeader.noindex,
    nofollow: meta.nofollow || fromHeader.nofollow,
  };
}

const ownIndexes = (tags, test) => tags.map((t, i) => (test(t) ? i : -1)).filter((i) => i >= 0);

/**
 * The full tags array with the canonical and/or robots override changed and everything else kept exactly.
 *   canonical: undefined (untouched) | { mode: 'custom', url } | { mode: 'default' } (the page's own canonical removed)
 *   robots:    undefined (untouched) | the new robots content (see mergeRobotsContent)
 * Refuses (WixTagError) on a duplicate or disabled override of the tag being changed.
 */
export function mergeCanonicalRobots(existingTags, { canonical, robots } = {}) {
  const tags = Array.isArray(existingTags) ? existingTags : [];
  let out = tags.map((t) => JSON.parse(JSON.stringify(t)));
  if (canonical !== undefined) {
    const idx = ownIndexes(out, isCanonicalTag);
    if (idx.length > 1) throw new WixTagError('DUPLICATE_CANONICAL_TAG', 'This page has more than one canonical URL saved in Wix, so Odito cannot tell which one to change.');
    if (idx.length && out[idx[0]].disabled === true) {
      throw new WixTagError('CANONICAL_TAG_DISABLED', 'The canonical URL of this page is switched off in Wix (disabled tag). Turn it back on or remove it in Wix before changing it from Odito.');
    }
    if (canonical?.mode === 'default') out = out.filter((t) => !isCanonicalTag(t));
    else if (idx.length) out[idx[0]].props = { ...(out[idx[0]].props || {}), href: canonical.url };
    else out.push({ type: 'link', props: { rel: 'canonical', href: canonical.url } });
  }
  if (robots !== undefined) {
    const idx = ownIndexes(out, isRobotsTag);
    if (idx.length > 1) throw new WixTagError('DUPLICATE_ROBOTS_TAG', 'This page has more than one robots tag saved in Wix, so Odito cannot tell which one to change.');
    if (idx.length && out[idx[0]].disabled === true) {
      throw new WixTagError('ROBOTS_TAG_DISABLED', 'The robots tag of this page is switched off in Wix (disabled tag). Turn it back on in Wix before changing it from Odito.');
    }
    if (idx.length) out[idx[0]].props = { ...(out[idx[0]].props || {}), content: robots };
    else out.push({ type: 'meta', props: { name: 'robots', content: robots } });
  }
  return out;
}

/**
 * Plain-language notes for the editor: where the canonical and robots values come from, and anything on the live page
 * that the controls cannot change or that disagrees with them.
 */
export function indexingNotes({ homeUrl, draft, live }) {
  const notes = [];
  if (draft.canonicalSource === 'inherited') notes.push({ code: 'CANONICAL_INHERITED', text: 'The canonical URL is Wix\'s default for this page (the page has no canonical of its own).' });
  if (live.canonical && homeUrl && !sameUrl(live.canonical, homeUrl)) {
    notes.push({ code: 'CANONICAL_ELSEWHERE', text: `The live canonical points to ${live.canonical}, not to the homepage address, so search engines may show that URL instead of your homepage.` });
  }
  if (!live.canonical) notes.push({ code: 'CANONICAL_MISSING_LIVE', text: 'The live homepage has no canonical link.' });
  if ((live.canonicalCount || 0) > 1) notes.push({ code: 'CANONICAL_DUPLICATE_LIVE', text: `The live homepage has ${live.canonicalCount} canonical links; search engines may ignore all of them.` });
  if (draft.robotsSource === 'inherited') notes.push({ code: 'ROBOTS_INHERITED', text: 'The robots setting comes from the site\'s defaults in Wix (the page has no robots tag of its own). Changing a control gives the page its own robots tag, keeping the other directives.' });
  if (!draft.robotsSource) notes.push({ code: 'ROBOTS_NONE', text: 'There is no robots tag, so search engines index the homepage and follow its links by default.' });
  if ((live.robots.meta || []).length > 1) notes.push({ code: 'ROBOTS_DUPLICATE_LIVE', text: `The live homepage has ${live.robots.meta.length} robots tags; search engines apply the most restrictive one.` });
  if (live.robots.headerNoindex || live.robots.headerNofollow) {
    const what = [live.robots.headerNoindex && 'noindex', live.robots.headerNofollow && 'nofollow'].filter(Boolean).join(' and ');
    notes.push({ code: 'ROBOTS_HEADER', text: `The server also sends an X-Robots-Tag header with ${what}. Wix SEO tags cannot change this header, so it applies whatever the controls below say.` });
  }
  return notes;
}

export default {
  tagKey, tagValue, titleAndDescription, mergeTitleDescription, unrelatedTags, parseHead, pageIdsInHtml,
  matchHomepage, reconcileDraftAndLive, explainConflicts, keyLabel, unwrapResolved, normText, WixTagError,
};

// ── any page: item types + page index ─────────────────────────────────────────────────────────────────────────────

/** The item types Odito writes on Wix. Only STATIC_PAGE keeps a separate draft (Get/List read that draft). */
export const WIX_ITEM_TYPES = Object.freeze(['STATIC_PAGE', 'BLOG_POST', 'STORES_PRODUCT']);
export const hasSeparateDraft = (itemType) => itemType === 'STATIC_PAGE';
export const ITEM_TYPE_LABEL = Object.freeze({ STATIC_PAGE: 'page', BLOG_POST: 'blog post', STORES_PRODUCT: 'product page' });

/** "BLOG_POST:abc" -> { itemType: 'BLOG_POST', itemId: 'abc' }; a bare id (older homepage changes) is a STATIC_PAGE. */
export function parseItemRef(id) {
  const s = String(id ?? '');
  const i = s.indexOf(':');
  return i > 0 ? { itemType: s.slice(0, i), itemId: s.slice(i + 1) } : { itemType: 'STATIC_PAGE', itemId: s };
}
export const itemRef = (itemType, itemId) => (itemType === 'STATIC_PAGE' ? String(itemId) : `${itemType}:${itemId}`);

/** The canonical URL Wix reports for an item (from its resolved tags), or null. */
export function canonicalOf(item) {
  const tag = (item?.resolvedTags || []).map(unwrapResolved).find((t) => tagKey(t) === 'link:canonical');
  const v = tag ? tagValue(tag) : null;
  return typeof v === 'string' && /^https?:\/\//i.test(v) ? v : null;
}

/**
 * The page index: one row per item whose canonical URL Wix reports. A URL claimed by more than one item is left out
 * (Odito will not guess which one renders it).
 * @param {Record<string, object[]>} itemsByType
 * @returns {{ pages: {url, item_type, item_id}[], ambiguous: string[] }}
 */
export function buildPageIndex(itemsByType) {
  const byUrl = new Map();
  for (const [itemType, items] of Object.entries(itemsByType || {})) {
    for (const item of items || []) {
      const url = canonicalOf(item);
      if (!url || item?.itemId == null) continue;
      const key = normUrl(url);
      const row = { url, item_type: itemType, item_id: String(item.itemId) };
      byUrl.set(key, byUrl.has(key) ? [...byUrl.get(key), row] : [row]);
    }
  }
  const pages = []; const ambiguous = [];
  for (const rows of byUrl.values()) (rows.length === 1 ? pages.push(rows[0]) : ambiguous.push(rows[0].url));
  return { pages, ambiguous };
}

/** The index row for a page URL (same normalisation as the canonical match), or null. */
export const findInIndex = (pages, url) => (pages || []).find((p) => sameUrl(p.url, url)) || null;
