/**
 * Rule A: invalid_schema_type ("Schema type doesn't match page"). WHAT the page is comes from python's one shared
 * function (shared/page_schema_type.py), run on the live page: facts.rendered.page_type. The audit rule uses the same
 * function, so they never disagree. The audit's stored page type is not trusted here.
 *
 *   policy / pricing / FAQ / home  -> WebPage         about -> AboutPage      contact -> ContactPage
 *   service -> WebPage + Service (rules/serviceNode.js)   product -> WebPage + Product (only when the site already prints that node)
 *   listing pages WordPress builds itself -> not writable by the plugin; unclear pages -> only when the owner confirms
 *   Every page that needs a change also gets ready schema to paste (rules/pasteSchema.js), so none ends without an answer.
 *
 * The change is always the smallest one: remove the wrong node (jsonld.remove_node) and, when the page's own WebPage node
 * needs a more exact type, change that node's type (jsonld.set_type). No second page node is ever added, and every other
 * node (Organization, WebSite, BreadcrumbList, FAQPage, ...) stays as it is.
 * When the wrong node cannot be removed safely, nothing on the page is changed. When only the Service item cannot be added,
 * the wrong type is still corrected and `partial` says what is left (the owner sees it before approving).
 */
import { typesOf } from '../../schema-evidence/shared/schemaGraph.js';
import { graphOf, seoPluginOf, referencedIds, WEBPAGE_TYPES } from './factsHelpers.js';
import { manual } from './operations.js';
import { planServiceNode, isPageNode, cleanServiceEdits, EXISTING_CHOICES, SERVICE_PARTIAL_TEXT } from './serviceNode.js';
import { BRIDGE_CAPABILITY_MIN_VERSIONS, MIN_SERVICE_PLUGIN_VERSION, isVersionAtLeast } from '../../external_integration/service/seoBridgeVersion.js';

/** Can the plugin on the site add a Service node? Older versions refuse the whole change, so Odito never sends it there. */
export const supportsServiceNode = (engineVersion) => isVersionAtLeast(engineVersion, BRIDGE_CAPABILITY_MIN_VERSIONS.service_node, { unknownIs: false });
export const SERVICE_UPDATE_TEXT = `This is a service page. Adding its Service item needs Odito plugin ${MIN_SERVICE_PLUGIN_VERSION} or newer. Update the plugin in WordPress, then try again.`;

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
const OVERRIDABLE_SOURCES = new Set(['rank_math', 'yoast']);

export const MANUAL_TEXT = Object.freeze({
  blog_index: 'WordPress builds this list of blog posts itself, so the plugin cannot edit it. The correct Collection Page schema is ready below: copy it and follow the steps.',
  shop_page: 'WooCommerce builds this shop page itself, so the plugin cannot edit it. The correct Collection Page schema is ready below: copy it and follow the steps.',
  needs_review: 'Odito is not fully sure about this page, so it needs your OK first. Generate the recommended schema to review it.',
  needs_product: 'This is a product page without product data in its schema. The page schema is ready below. Turn on Product schema in your shop or SEO plugin, so the price and stock come from your real product.',
  analyzer_outdated: 'Odito cannot check page types right now, so nothing is changed. Try again later.',
});

/** The page's own node. A separate FAQPage / QAPage node is content of the page, never the page itself. */
export function pageNodeOf(graph) {
  const own = graph.filter(isPageNode);
  return own.find((n) => /#webpage$/i.test(n['@id'] || '')) || own.find((n) => typesOf(n).includes('WebPage')) || own[0] || null;
}

const uniq = (a) => [...new Set(a)];

/**
 * Pure: what has to change on one page. Used by the fix plan and by the read-only check of many pages.
 * @param {{ graph: object[], pageType: object|null, sources?: object[], seoPlugin?: string|null, chosenType?: string|null,
 *   service?: object|null (python service_facts), serviceName?: string|null (the owner's answer),
 *   canonical?: string|null, edits?: object|null (the owner's edited service, cleanServiceEdits), existingChoice?: string|null
 *   (what to do with a Service from another source), confirmed?: boolean (the owner chose to change a page Odito is not sure about) }} input
 * @returns {{ verdict: 'fix'|'correct'|'manual'|'needs_review'|'needs_answer', code: string|null, reason: string, ops: object[], partial: string|null, target: string|null, currentTypes: string[], recommended: string[] }}
 */
export function planSchemaType({ graph, pageType, sources = [], seoPlugin = null, chosenType = null, service = null, serviceName = null, canonical = null, edits = null, existingChoice = null, confirmed = false }) {
  const pageNode = pageNodeOf(graph || []);
  const wrong = Array.isArray(pageType?.wrong_types) ? pageType.wrong_types : [];
  const currentTypes = uniq([...wrong, ...(pageNode ? typesOf(pageNode) : [])]);
  const recommended = chosenType ? [chosenType] : (pageType?.recommended || []);
  const base = { currentTypes, recommended, target: null, ops: [], partial: null };
  const stop = (verdict, code, reason) => ({ ...base, verdict, code, reason, ops: ['manual', 'needs_review', 'needs_answer'].includes(verdict) ? [manual(code, reason)] : [] });

  if (!pageType?.type) return stop('manual', 'analyzer_outdated', MANUAL_TEXT.analyzer_outdated);
  if (!wrong.length && !chosenType) return stop('correct', null, 'The schema already matches this page. Nothing needs to change.');
  if (pageType.needs_review && !confirmed) return stop('needs_review', 'needs_review', `${pageType.reason || ''} ${MANUAL_TEXT.needs_review}`.trim());
  if (pageType.manual_reason) return stop('manual', pageType.manual_reason, MANUAL_TEXT[pageType.manual_reason] || MANUAL_TEXT.needs_review);
  if (pageType.type === 'article') return stop('manual', 'article_page', 'This is a blog post, so its Article schema stays. Follow the steps below to remove the other type.');

  const onPage = new Set((graph || []).flatMap(typesOf));
  if (!chosenType && recommended.includes('Product') && !onPage.has('Product')) return stop('manual', 'needs_product', MANUAL_TEXT.needs_product);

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
      return stop('manual', 'schema_source_not_overridable', `The ${listed} markup does not come from Rank Math or Yoast, so the plugin cannot change it. The correct schema is ready below: copy it and follow the steps.`);
    }
    if (!node['@id']) return stop('manual', 'node_without_id', `The ${listed} markup has no ID, so the plugin cannot change it safely. The correct schema is ready below: copy it and follow the steps.`);
    if (node === pageNode) continue; // retyped below
    if (refs.get(node['@id'])) return stop('manual', 'node_referenced', `Other schema on this page points to the ${listed} markup, so removing it automatically would break those links. The correct schema is ready below: copy it and follow the steps.`);
    ops.push({ op: 'jsonld.remove_node', node_id: node['@id'], types, reason: `This markup describes the page as ${listed}, which it is not.`, preview: nodePreview(node) });
  }

  if (pageNode) {
    const types = typesOf(pageNode);
    const single = types.length === 1;
    const needsType = !types.includes(target) && (target !== 'WebPage' || types.some((t) => wrong.includes(t)) || Boolean(chosenType));
    if (needsType) {
      if (!pageNode['@id']) return stop('manual', 'node_without_id', 'The page item has no ID, so the plugin cannot change its type safely. The correct schema is ready below: copy it and follow the steps.');
      if (!single) return stop('manual', 'page_node_has_several_types', `The page item has several types (${types.join(', ')}). Changing it automatically could lose one of them. The correct schema is ready below: copy it and follow the steps.`);
      ops.push({ op: 'jsonld.set_type', node_id: pageNode['@id'], from: types, to: target, reason: `The page item becomes ${target}.` });
    }
  } else if (target !== 'WebPage') {
    return stop('manual', 'no_page_node', `This page has no page item in its schema, so there is nothing the plugin could change to ${target}. The correct schema is ready below: copy it and follow the steps.`);
  }
  // The Service item goes in the same change as the removal above. When it cannot be added, the wrong type still goes.
  let partial = null;
  if (!chosenType && recommended.includes('Service')) {
    const editable = (node) => { const s = sourceOf(node); return (!s || OVERRIDABLE_SOURCES.has(s)) && (!seoPlugin || OVERRIDABLE_SOURCES.has(seoPlugin)); };
    const outsideGraph = !onPage.has('Service') && sources.some((s) => (s.types || []).includes('Service'));
    const planned = planServiceNode({ graph, pageNode, service, serviceName, editable, canonical, edits, existingChoice, outsideGraph });
    if (planned.stop) {
      const code = planned.stop[1];
      partial = SERVICE_PARTIAL_TEXT[code === 'service_name_unclear' && !confirmed ? null : code] || null;
      if (!partial || !ops.length) return stop(...planned.stop);
    }
    if (planned.op) ops.push(planned.op);
  }
  if (!ops.length) return stop('correct', null, 'The schema already matches this page. Nothing needs to change.');
  return { ...base, verdict: 'fix', code: null, target, ops, partial, reason: pageType.reason || '' };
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
    service: facts?.rendered?.service || null,
    serviceName: issue.context?.service_name || null,
    canonical: facts?.rendered?.canonical || null,
    edits: issue.context?.service_edits ? cleanServiceEdits(issue.context.service_edits).edits || null : null,
    existingChoice: EXISTING_CHOICES.includes(issue.context?.existing_service) ? issue.context.existing_service : null,
    confirmed: issue.context?.owner_confirmed === true,
  });
  if (r.ops.some((o) => o.op === 'jsonld.service_node') && !supportsServiceNode(facts?.bridge_version)) {
    return { ...out, status: 'manual_required', reasons: [SERVICE_UPDATE_TEXT], ops: [manual('plugin_update_required', SERVICE_UPDATE_TEXT)] };
  }
  if (r.verdict === 'correct') return { ...out, status: 'false_positive', reasons: [r.reason] };
  if (r.verdict !== 'fix') return { ...out, status: 'manual_required', reasons: [r.reason], ops: r.ops };
  return { ...out, status: 'auto_fix', reasons: [r.reason, ...(r.partial ? [r.partial] : [])], ops: r.ops };
}
