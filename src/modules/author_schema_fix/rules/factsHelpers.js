/**
 * Read-only helpers over the collector's facts document (collector/pageFactsCollector.js mergeFacts).
 * Name and bio thresholds match the python auditor (structure_checks.py) so a fix planned here is one
 * the audit rule accepts on re-crawl.
 */
import { typesOf, asArray, isArticleNode, nodeById } from '../../schema-evidence/shared/schemaGraph.js';

export const BIO_MIN_CHARS = 40;
export const BIO_MIN_WORDS = 6;
const PLACEHOLDER_NAMES = new Set(['admin', 'administrator', 'author', 'editor', 'user', 'test', 'webmaster', 'staff', 'team',
  'guest', 'wordpress', 'root', 'demo', 'site admin', 'site owner', 'owner', 'manager', 'contributor', 'unknown', 'anonymous']);
const ORG_WORDS = /\b(inc|llc|ltd|limited|gmbh|corp|corporation|company|agency|team|staff|editorial|newsroom|media|studio|group|solutions|services|clinic|hospital)\b\.?/i;

export const WEBPAGE_TYPES = new Set(['WebPage', 'AboutPage', 'CheckoutPage', 'CollectionPage', 'ContactPage', 'FAQPage', 'ItemPage',
  'MedicalWebPage', 'ProfilePage', 'QAPage', 'RealEstateListing', 'SearchResultsPage']);

export const SCHEMA_PLUGINS_V1 = new Set(['rank_math', 'yoast', 'none']);
export const HEADING_BUILDERS_V1 = new Set(['gutenberg', 'classic', 'divi']);

export const graphOf = (facts) => (Array.isArray(facts?.rendered?.graph) ? facts.rendered.graph : []);
export const signalsOf = (facts) => facts?.rendered?.signals || {};
export const seoPluginOf = (facts) => facts?.environment?.seo_plugin || 'unknown';
export const builderOf = (facts) => facts?.environment?.builder || 'unknown';

/** Names an owner recognises, for manual steps ("in Elementor", "in All in One SEO"). */
const SEO_PLUGIN_LABELS = { rank_math: 'Rank Math', yoast: 'Yoast SEO', aioseo: 'All in One SEO', seopress: 'SEOPress', none: 'WordPress', multiple: 'your SEO plugins', unknown: 'your SEO plugin' };
const BUILDER_LABELS = { gutenberg: 'the block editor', classic: 'the Classic editor', divi: 'Divi', elementor: 'Elementor', beaver_builder: 'Beaver Builder', wpbakery: 'WPBakery', oxygen: 'Oxygen', other: 'your page builder', unknown: 'your page builder' };
export const seoPluginLabelOf = (facts) => SEO_PLUGIN_LABELS[seoPluginOf(facts)] || seoPluginOf(facts);
export const builderLabelOf = (facts) => BUILDER_LABELS[builderOf(facts)] || builderOf(facts);

export function normName(s) {
  return String(s || '').replace(/^\s*(by|written by|author:?)\s+/i, '').replace(/\s+/g, ' ').trim().toLowerCase();
}

export function wordCount(s) {
  return String(s || '').trim().split(/\s+/).filter(Boolean).length;
}

export function bioOk(bio) {
  const t = String(bio || '').replace(/\s+/g, ' ').trim();
  return t.length >= BIO_MIN_CHARS && wordCount(t) >= BIO_MIN_WORDS;
}

/**
 * Code-list name check. 'person' = looks like a real name; 'placeholder' | 'site_name' | 'email' |
 * 'organization' = not a person; 'unsure' = one word that is not on any list (a judgment may decide).
 */
export function classifyAuthorName(author, siteNames = []) {
  const name = normName(author?.display_name);
  if (!name) return 'placeholder';
  if (/@/.test(name)) return 'email';
  if (PLACEHOLDER_NAMES.has(name)) return 'placeholder';
  if (author?.user_login && name === normName(author.user_login) && !/\s/.test(name)) return 'placeholder';
  if (siteNames.some((s) => normName(s) === name)) return 'site_name';
  if (ORG_WORDS.test(name)) return 'organization';
  if (!/\s/.test(name)) return 'unsure';
  return 'person';
}

export function siteNamesOf(facts) {
  const fromSignals = asArray(signalsOf(facts).schema?.site_names);
  const fromGraph = graphOf(facts).filter((n) => typesOf(n).includes('WebSite')).map((n) => n.name);
  return [...new Set([...fromSignals, ...fromGraph].filter((s) => typeof s === 'string' && s.trim()))];
}

/** Article-like nodes in the rendered graph. */
export function articleNodes(facts) {
  return graphOf(facts).filter(isArticleNode);
}

/** WordPress post types that are never articles (an SEO plugin may still print Article schema on them). */
const NON_ARTICLE_POST_TYPES = new Set(['page', 'product', 'attachment', 'wp_block', 'wp_template', 'elementor_library', 'et_pb_layout']);

export function isArticlePage(facts) {
  // WordPress knows: a blog post is an article; a page, product or library item is not, even when Rank Math or Yoast
  // marks every page as an Article (same rule as the audit's article_page_decision, rules 2026-12-12.1).
  const type = facts?.page?.post_type;
  if (type === 'post') return true;
  if (type && NON_ARTICLE_POST_TYPES.has(type)) return false;
  if (articleNodes(facts).length) return true;
  return Number(signalsOf(facts).schema?.article_count || 0) > 0;
}

/** The author's Person @id: the one the Article already points at, else the Bridge's hashed id. */
export function personIdFor(author) {
  return author?.existing_person_id || author?.person_id?.value || null;
}

/**
 * The author's Person node on the page, at the same @id personIdFor() names: the node the Article points at, else the
 * node at the Bridge's stored hashed @id. The second case is a Person Odito created on a page that has no Article
 * pointing at it yet (no SEO plugin); without it, every re-read would plan to create that Person again.
 */
export function personNodeFor(facts, author) {
  const id = personIdFor(author);
  if (!id) return null;
  const node = nodeById(graphOf(facts), id);
  return node && typesOf(node).includes('Person') ? node : null;
}

/** @ids that some other node references (a node that is referenced cannot just be removed). */
export function referencedIds(graph) {
  const refs = new Map();
  const walk = (v, owner) => {
    if (Array.isArray(v)) return v.forEach((x) => walk(x, owner));
    if (!v || typeof v !== 'object') return;
    if (typeof v['@id'] === 'string' && Object.keys(v).length <= 2 && v !== owner) {
      refs.set(v['@id'], (refs.get(v['@id']) || 0) + 1);
    }
    for (const [k, x] of Object.entries(v)) if (k !== '@id') walk(x, owner);
  };
  for (const node of graph) for (const [k, x] of Object.entries(node || {})) if (k !== '@id') walk(x, node);
  return refs;
}

export function visibleAuthorBox(facts, author) {
  const boxes = asArray(signalsOf(facts).author_boxes).filter((b) => b && !b.hidden);
  const want = normName(author?.display_name);
  return boxes.find((b) => want && normName(b.name) === want) || null;
}

export function hasRealPhoto(author) {
  const a = author?.avatar || {};
  if (a.source === 'local' && a.url) return true;
  return a.source === 'gravatar' && a.gravatar_exists === true;
}

/** Offset in minutes of an IANA zone at a given local wall time (DST aware). */
export function zoneOffsetMinutes(timeZone, localWall) {
  const [d, t = '00:00:00'] = String(localWall).split(' ');
  const asUtc = Date.parse(`${d}T${t}Z`);
  if (!Number.isFinite(asUtc)) return null;
  try {
    const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' })
      .formatToParts(new Date(asUtc)).map((p) => [p.type, p.value]));
    const zoned = Date.parse(`${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}Z`);
    return Math.round((zoned - asUtc) / 60000);
  } catch {
    return null;
  }
}

/** ISO 8601 with offset for a WordPress local date ("Y-m-d H:i:s"), or null. */
export function localToIso(localWall, { timezoneString = null, gmtOffset = 0 } = {}) {
  if (!localWall || /^0000-/.test(localWall)) return null;
  const off = timezoneString ? zoneOffsetMinutes(timezoneString, localWall) : Math.round(Number(gmtOffset || 0) * 60);
  if (off == null) return null;
  const sign = off < 0 ? '-' : '+';
  const abs = Math.abs(off);
  return `${String(localWall).replace(' ', 'T')}${sign}${String(Math.floor(abs / 60)).padStart(2, '0')}:${String(abs % 60).padStart(2, '0')}`;
}

/** Minutes WordPress's stored GMT date is off from local date + zone offset (0 = consistent, null = unknown). */
export function gmtDriftMinutes(localWall, gmtWall, opts) {
  const iso = localToIso(localWall, opts);
  if (!iso || !gmtWall || /^0000-/.test(gmtWall)) return null;
  const gmt = Date.parse(`${String(gmtWall).replace(' ', 'T')}Z`);
  return Math.round((Date.parse(iso) - gmt) / 60000);
}
