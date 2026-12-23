/**
 * Rule A: invalid_schema_type ("Schema type doesn't match page"). WHAT the page is comes from python's one shared
 * function (shared/page_schema_type.py), run on the live page: facts.rendered.page_type. The audit rule uses the same
 * function, so they never disagree. The audit's stored page type is not trusted here.
 *
 *   policy / pricing / FAQ / home  -> WebPage         about -> AboutPage      contact -> ContactPage
 *   service -> WebPage + Service   product -> WebPage + Product (only when the site already prints that node)
 *   listing pages and unclear pages -> nothing is written
 *
 * The change is always the smallest one: remove the wrong node (jsonld.remove_node) and, when the page's own WebPage node
 * needs a more exact type, change that node's type (jsonld.set_type). No second page node is ever added, and every other
 * node (Organization, WebSite, BreadcrumbList, FAQPage, ...) stays as it is.
 * All or nothing: when any part cannot be done safely, nothing on the page is changed.
 */
import { typesOf } from '../../schema-evidence/schemaGraph.js';
import { graphOf, seoPluginOf, referencedIds, WEBPAGE_TYPES } from './factsHelpers.js';
import { manual } from './operations.js';

// What the owner sees about a node Odito would remove: its main readable fields (display only, never written).
const PREVIEW_FIELDS = ['headline', 'name', 'description', 'datePublished', 'dateModified', 'author', 'url'];
export function nodePreview(node) {
  const out = {};
  for (const k of PREVIEW_FIELDS) {
    let v = node?.[k];
    if (v == null || v === '') continue;
    if (Array.isArray(v)) v = v.map((x) => (typeof x === 'object' ? x?.name || x?.['@id'] || '' : String(x))).filter(Boolean).join(', ');
    else if (typeof v === 'object') v = v.name || v['@id'] || '';
    v = String(v).slice(0, 160);
    if (v) out[k] = v;
  }
  return out;
}

export const RULE_ID = 'invalid_schema_type';

/** Page types the owner may pick instead of the recommendation (the preview's edit option). */
export const EDITABLE_PAGE_TYPES = Object.freeze(['WebPage', 'AboutPage', 'ContactPage', 'CollectionPage']);
/** Types that need their own node next to the page node. */
const ENTITY_TYPES = new Set(['Service', 'Product']);
const OVERRIDABLE_SOURCES = new Set(['rank_math', 'yoast']);

export const MANUAL_TEXT = Object.freeze({
  blog_index: 'This page lists your blog posts. The Odito plugin changes single pages and posts only, so blog list pages are manual for now: set the schema type to Collection Page in your SEO plugin.',
  shop_page: 'This is a shop page. The Odito plugin changes single pages and posts only, so shop pages are manual for now: set the schema type to Collection Page in your SEO plugin.',
  needs_review: 'Odito is not sure what this page is, so it does not change it. Please review the page yourself.',
  needs_service: 'This is a service page: it needs a Service item next to the page item. The Odito plugin cannot add one yet, so nothing is changed.',
  needs_product: 'This is a product page without product data in its schema. Odito never makes up product data, so nothing is changed.',
  analyzer_outdated: 'Odito cannot check page types right now, so nothing is changed. Try again later.',
});

/** The page's own node. A separate FAQPage / QAPage node is content of the page, never the page itself. */
export function pageNodeOf(graph) {
  const own = graph.filter((n) => typesOf(n).some((t) => WEBPAGE_TYPES.has(t) && t !== 'FAQPage' && t !== 'QAPage'));
  return own.find((n) => /#webpage$/i.test(n['@id'] || '')) || own.find((n) => typesOf(n).includes('WebPage')) || own[0] || null;
}

const uniq = (a) => [...new Set(a)];

/**
 * Pure: what has to change on one page. Used by the fix plan and by the read-only check of many pages.
 * @param {{ graph: object[], pageType: object|null, sources?: object[], seoPlugin?: string|null, chosenType?: string|null }} input
 * @returns {{ verdict: 'fix'|'correct'|'manual'|'needs_review', code: string|null, reason: string, ops: object[], target: string|null, currentTypes: string[], recommended: string[] }}
 */
export function planSchemaType({ graph, pageType, sources = [], seoPlugin = null, chosenType = null }) {
  const pageNode = pageNodeOf(graph || []);
  const wrong = Array.isArray(pageType?.wrong_types) ? pageType.wrong_types : [];
  const currentTypes = uniq([...wrong, ...(pageNode ? typesOf(pageNode) : [])]);
  const recommended = chosenType ? [chosenType] : (pageType?.recommended || []);
  const base = { currentTypes, recommended, target: null, ops: [] };
  const stop = (verdict, code, reason) => ({ ...base, verdict, code, reason, ops: verdict === 'manual' || verdict === 'needs_review' ? [manual(code, reason)] : [] });

  if (!pageType?.type) return stop('manual', 'analyzer_outdated', MANUAL_TEXT.analyzer_outdated);
  if (!wrong.length && !chosenType) return stop('correct', null, 'The schema already matches this page. Nothing needs to change.');
  if (pageType.needs_review) return stop('needs_review', 'needs_review', `${pageType.reason || ''} ${MANUAL_TEXT.needs_review}`.trim());
  if (pageType.manual_reason) return stop('manual', pageType.manual_reason, MANUAL_TEXT[pageType.manual_reason] || MANUAL_TEXT.needs_review);
  if (pageType.type === 'article') return stop('manual', 'article_page', 'This is a blog post, so its Article schema stays. Change the other type in your SEO plugin.');

  const onPage = new Set((graph || []).flatMap(typesOf));
  const entity = chosenType ? null : recommended.find((t) => ENTITY_TYPES.has(t) && !onPage.has(t));
  if (entity) return stop('manual', entity === 'Service' ? 'needs_service' : 'needs_product', entity === 'Service' ? MANUAL_TEXT.needs_service : MANUAL_TEXT.needs_product);

  const target = chosenType || recommended.find((t) => WEBPAGE_TYPES.has(t)) || 'WebPage';
  const refs = referencedIds(graph);
  const sourceOf = (node) => sources.find((s) => (node['@id'] ? s.id === node['@id'] : false) && typesOf(node).some((t) => (s.types || []).includes(t)))?.source || null;
  const ops = [];
  for (const node of graph) {
    const types = typesOf(node);
    if (!types.some((t) => wrong.includes(t))) continue;
    const listed = types.filter((t) => wrong.includes(t)).join(', ');
    const source = sourceOf(node);
    // A node the SEO plugin does not print (theme, snippet, another plugin) cannot be changed by Odito's override.
    if ((source && !OVERRIDABLE_SOURCES.has(source)) || (seoPlugin && !OVERRIDABLE_SOURCES.has(seoPlugin))) {
      return stop('manual', 'schema_source_not_overridable', `The ${listed} markup does not come from Rank Math or Yoast, so Odito cannot change it. Remove or change it in the plugin or theme that prints it.`);
    }
    if (!node['@id']) return stop('manual', 'node_without_id', `The ${listed} markup has no ID, so Odito cannot change it safely. Change it in the plugin that prints it.`);
    if (node === pageNode) continue; // retyped below
    if (refs.get(node['@id'])) return stop('manual', 'node_referenced', `Other schema on this page points to the ${listed} markup, so removing it would break those links. Change the page's schema type in your SEO plugin instead.`);
    ops.push({ op: 'jsonld.remove_node', node_id: node['@id'], types, reason: `This markup describes the page as ${listed}, which it is not.`, preview: nodePreview(node) });
  }

  if (pageNode) {
    const types = typesOf(pageNode);
    const single = types.length === 1;
    const needsType = !types.includes(target) && (target !== 'WebPage' || types.some((t) => wrong.includes(t)) || Boolean(chosenType));
    if (needsType) {
      if (!pageNode['@id']) return stop('manual', 'node_without_id', 'The page item has no ID, so Odito cannot change its type safely. Change it in the plugin that prints it.');
      if (!single) return stop('manual', 'page_node_has_several_types', `The page item has several types (${types.join(', ')}). Changing it could lose one of them, so change it in your SEO plugin.`);
      ops.push({ op: 'jsonld.set_type', node_id: pageNode['@id'], from: types, to: target, reason: `The page item becomes ${target}.` });
    }
  } else if (target !== 'WebPage') {
    return stop('manual', 'no_page_node', `This page has no page item in its schema, so Odito cannot mark it as ${target}. Turn on the page schema in your SEO plugin.`);
  }
  if (!ops.length) return stop('correct', null, 'The schema already matches this page. Nothing needs to change.');
  return { ...base, verdict: 'fix', code: null, target, ops, reason: pageType.reason || '' };
}

export function planPageType(facts, { issue }) {
  const out = { rule_id: RULE_ID, reasons: [], ops: [], notes: [] };
  if (!issue) return { ...out, status: 'not_applicable', reasons: ['The audit reports no schema type problem on this page.'] };
  const chosen = issue.context?.chosen_type;
  const r = planSchemaType({
    graph: graphOf(facts),
    pageType: facts?.rendered?.page_type || null,
    sources: facts?.rendered?.schema_sources || [],
    seoPlugin: seoPluginOf(facts),
    chosenType: EDITABLE_PAGE_TYPES.includes(chosen) ? chosen : null,
  });
  if (r.verdict === 'correct') return { ...out, status: 'false_positive', reasons: [r.reason] };
  if (r.verdict !== 'fix') return { ...out, status: 'manual_required', reasons: [r.reason], ops: r.ops };
  return { ...out, status: 'auto_fix', reasons: [r.reason], ops: r.ops };
}
