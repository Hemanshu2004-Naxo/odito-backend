/**
 * Rule B: article_schema. WordPress is the source of truth for the Article facts. Only fields that
 * are MISSING or WRONG are sent; a complete Article is a false positive, not a "fix".
 *   - dates are compared as instants, so "-05:00" and "Z" spellings of the same moment are equal
 *   - expected dates are the post's LOCAL date + the site zone's offset at that date (what WordPress
 *     and the SEO plugins print); a post_date_gmt that disagrees is reported, never trusted
 *   - the author is a reference to the author's Person @id (Rule C owns the Person itself)
 */
import { asArray, parseSchemaDate, typesOf } from '../../schema-evidence/shared/schemaGraph.js';
import { articleNodes, graphOf, isArticlePage, personIdFor, localToIso, gmtDriftMinutes, seoPluginOf, SCHEMA_PLUGINS_V1, seoPluginLabelOf } from './factsHelpers.js';
import { manual } from './operations.js';

export const RULE_ID = 'article_schema';
const SAME_INSTANT_MS = 60_000;
/** Types that already make the page "an article" when the theme declares them as microdata / RDFa. */
const INLINE_ARTICLE_TYPES = new Set(['Article', 'BlogPosting', 'NewsArticle', 'TechArticle', 'ScholarlyArticle', 'Report',
  'SocialMediaPosting', 'LiveBlogPosting', 'OpinionNewsArticle', 'AnalysisNewsArticle', 'ReportageNewsArticle', 'CreativeWork']);

/** Article-like microdata/RDFa types on the page; null when the extractor did not report them (cannot check). */
export function inlineArticleTypes(facts) {
  const inline = facts?.rendered?.signals?.inline_schema;
  if (!inline || !Array.isArray(inline.microdata_types) || !Array.isArray(inline.rdfa_types)) return null;
  return [...new Set([...inline.microdata_types, ...inline.rdfa_types])].filter((t) => INLINE_ARTICLE_TYPES.has(t));
}
const MIN_IMAGE_WIDTH = 696; // Google Article image guideline

const refId = (v) => (v && typeof v === 'object' ? v['@id'] || null : null);
const firstRefOrUrl = (v) => {
  const x = asArray(v)[0];
  if (typeof x === 'string') return x;
  return x && typeof x === 'object' ? x['@id'] || x.url || null : null;
};

function expectedFacts(facts) {
  const post = facts.post || {};
  const tz = { timezoneString: post.timezone_string, gmtOffset: post.gmt_offset };
  const author = (facts.authors || [])[0] || null;
  const graph = graphOf(facts);
  const pageNode = graph.find((n) => typesOf(n).includes('WebPage') && typeof n['@id'] === 'string');
  const site = graph.find((n) => typesOf(n).includes('WebSite'));
  const publisherId = refId(site?.publisher) || graph.find((n) => typesOf(n).includes('Organization') && n['@id'])?.['@id'] || null;
  const img = post.featured_image;
  const exp = {};
  const src = {};
  if (post.title) { exp.headline = String(post.title).slice(0, 110); src.headline = 'wordpress.post.title'; }
  const pub = localToIso(post.date, tz);
  if (pub) { exp.datePublished = pub; src.datePublished = 'wordpress.post.date+timezone'; }
  const mod = localToIso(post.modified, tz);
  if (mod) { exp.dateModified = mod; src.dateModified = 'wordpress.post.modified+timezone'; }
  if (img?.url && Number(img.width) >= MIN_IMAGE_WIDTH) { exp.image = img.url; src.image = 'wordpress.post.featured_image'; }
  const pid = personIdFor(author);
  if (pid) { exp.author = { '@id': pid }; src.author = 'wordpress.authors[0].person_id'; }
  if (publisherId) { exp.publisher = { '@id': publisherId }; src.publisher = 'rendered.graph.publisher'; }
  if (pageNode) { exp.mainEntityOfPage = { '@id': pageNode['@id'] }; src.mainEntityOfPage = 'rendered.graph.webpage'; }
  return { exp, src, tz };
}

function sameInstant(a, b) {
  const x = parseSchemaDate(a); const y = parseSchemaDate(b);
  return x.valid && y.valid && x.hasTimezone && y.hasTimezone && Math.abs(x.epochMs - y.epochMs) <= SAME_INSTANT_MS;
}

export function planArticleFacts(facts, { issue }) {
  const out = { rule_id: RULE_ID, reasons: [], ops: [], notes: [] };
  if (!isArticlePage(facts)) return { ...out, status: 'not_applicable', reasons: ['Not an article page (not a blog post and no Article markup).'] };

  const articles = articleNodes(facts);
  if (articles.length > 1) {
    out.ops.push(manual('multiple_articles', `The page has ${articles.length} Article nodes. Keep one: disable the extra Article output in the theme or the second plugin.`));
    return { ...out, status: 'manual_required', reasons: ['More than one Article node.'] };
  }

  const { exp, src, tz } = expectedFacts(facts);
  const drift = gmtDriftMinutes(facts.post?.date, facts.post?.date_gmt, tz);
  if (drift) {
    out.notes.push(`WordPress's stored GMT publish date is ${Math.abs(drift / 60)} h off from the local date in ${facts.post?.timezone_string || 'the site timezone'}. Odito uses the local date; check Settings > General > Timezone if the time looks wrong.`);
  }

  const article = articles[0] || null;
  const fields = {};
  const sources = {};
  const reasons = [];
  const want = (k, why) => { if (exp[k] !== undefined) { fields[k] = exp[k]; sources[k] = src[k]; reasons.push(why); } };

  if (!article) {
    // Never add a second Article: themes like Astra, GeneratePress and Genesis declare one as microdata / RDFa.
    // Facts always come from a fresh read of the page (the collector refuses a reading without inline_schema), so a
    // missing field is a programming error: throwing makes the engine fall back to manual (planning_error).
    const inlineTypes = inlineArticleTypes(facts);
    if (inlineTypes === null) throw new Error('facts without rendered.signals.inline_schema');
    if (inlineTypes.length) {
      out.ops.push(manual('inline_article_markup', `The theme already marks this page up as ${inlineTypes.join(', ')} (microdata/RDFa). Odito does not add a second Article in JSON-LD. Turn off the theme's schema output (or install an SEO plugin) and re-check, or complete that markup in the theme.`, { types: inlineTypes }));
      return { ...out, status: 'manual_required', reasons: [`Article already declared as ${inlineTypes.join(', ')} in the HTML.`] };
    }
    for (const k of Object.keys(exp)) { fields[k] = exp[k]; sources[k] = src[k]; }
    reasons.push('The page has no Article schema.');
  } else {
    if (!String(article.headline || '').trim()) want('headline', 'headline is missing');
    for (const k of ['datePublished', 'dateModified']) {
      const cur = article[k];
      if (!cur) want(k, `${k} is missing`);
      else if (!parseSchemaDate(cur).valid || !parseSchemaDate(cur).hasTimezone) want(k, `${k} "${cur}" is not a full date-time with timezone`);
      else if (k === 'datePublished' && exp.datePublished && !sameInstant(cur, exp.datePublished)) want(k, `datePublished ${cur} is not the post's publish time`);
    }
    if (!firstRefOrUrl(article.image)) want('image', 'image is missing');
    const authorRefs = asArray(article.author).map((a) => (typeof a === 'object' ? a['@id'] || a.name : a)).filter(Boolean);
    if (!authorRefs.length) want('author', 'author is missing');
    if (!refId(article.publisher) && !article.publisher?.name) want('publisher', 'publisher is missing');
    if (!article.mainEntityOfPage) want('mainEntityOfPage', 'mainEntityOfPage is missing');
  }

  if (!Object.keys(fields).length) {
    return { ...out, status: issue ? 'false_positive' : 'pass', reasons: ['The Article already has every required fact, with correct dates.'] };
  }
  if (!SCHEMA_PLUGINS_V1.has(seoPluginOf(facts))) {
    out.ops.push(manual('seo_plugin_not_supported', `Add the missing Article facts (${Object.keys(fields).join(', ')}) in ${seoPluginLabelOf(facts)}; Odito supports Rank Math, Yoast or no SEO plugin in this version.`));
    return { ...out, status: 'manual_required', reasons };
  }
  const nodeId = article?.['@id'] || `${facts.page?.url || ''}#article`;
  // match: how the executor finds the node in the SEO plugin's graph (an existing Article without @id is matched by type).
  out.ops.push({ op: 'schema_evidence.update', entity: 'article', node_id: nodeId, create: !article, match: article && !article['@id'] ? 'article_type' : 'id', fields, sources });
  return { ...out, status: 'auto_fix', reasons };
}
