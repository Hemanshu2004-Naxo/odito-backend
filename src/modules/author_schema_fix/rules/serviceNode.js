/**
 * The Service part of a service page (rules/pageType.js): ONE Service node, linked from the page's own WebPage node
 * (mainEntity), in the same change that removes the wrong node. Op: jsonld.service_node (Odito plugin 2.2.0).
 *
 * Every value comes from the page: name, description, service type and area served from python shared/service_facts.py (or
 * the name the owner typed when the page is unclear), the address from the page node, the provider from the Organization
 * node that is already there. No prices, offers, ratings, reviews or phone numbers: neither this file nor the plugin
 * accepts such a field. An existing Service keeps its own values and only gets the missing ones; a second is never added.
 */
import { typesOf, asArray, isOrganizationNode } from '../../schema-evidence/schemaGraph.js';

export const SERVICE_FIELDS = Object.freeze(['name', 'description', 'url', 'serviceType', 'provider', 'areaServed']);
export const SERVICE_NAME_MAX = 90;
const isUrl = (v) => typeof v === 'string' && /^https?:\/\/[^\s<>"']+$/i.test(v);
const isEmpty = (v) => v == null || v === '' || (Array.isArray(v) && !v.length);
const sameJson = (a, b) => JSON.stringify(a) === JSON.stringify(b);

const NAMED = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
/** Rank Math prints "&" in schema text as "&amp;": the same text for a reader, so it is compared decoded. */
export function decodeText(v) {
  if (Array.isArray(v)) return v.map(decodeText);
  if (typeof v !== 'string') return v;
  return v.replace(/&(?:#(\d{1,6})|#x([0-9a-f]{1,5})|([a-z]{2,5}));/gi, (m, dec, hex, name) => {
    const code = dec ? Number(dec) : hex ? parseInt(hex, 16) : null;
    if (code) return code < 0x110000 ? String.fromCodePoint(code) : m;
    return NAMED[name?.toLowerCase()] ?? m;
  });
}

/** The owner's own service name, cleaned; null when it cannot be used (markup, a price, too short or too long). */
export function cleanServiceName(v) {
  const s = typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : '';
  return s.length >= 2 && s.length <= SERVICE_NAME_MAX && /\p{L}/u.test(s) && !/[<>{}\u0000-\u001f]|[$€£₹]\s?\d|\d{6,}|@|https?:/u.test(s) ? s : null;
}
const serviceTypeOf = (name) => name.replace(/\s+(services?|solutions?)$/i, '').trim() || name;

/** The site's organization: the WebSite's publisher, else the only organization on the page. */
export function organizationOf(graph) {
  const orgs = graph.filter((n) => n['@id'] && isOrganizationNode(n));
  const publishers = new Set(graph.filter((n) => typesOf(n).includes('WebSite')).flatMap((n) => asArray(n.publisher).map((p) => p?.['@id'])).filter(Boolean));
  return orgs.find((n) => publishers.has(n['@id'])) || (orgs.length === 1 ? orgs[0] : null);
}

export const pageUrlOf = (pageNode) => (isUrl(pageNode?.url) ? pageNode.url : String(pageNode?.['@id'] || '').replace(/#.*$/, ''));

const TEXT = {
  service_facts_missing: 'Odito cannot read the service details of this page right now, so nothing is changed. Try again later.',
  service_description_missing: 'Odito found no clear description of the service on this page, and it never makes one up. Add a meta description or a short introduction to the page, then check again.',
  service_name_unclear: 'Odito is not sure which service this page is about: its heading and its text do not match. Tell Odito the name of the service, then it can prepare the change.',
  no_page_node: 'This page has no page item in its schema, so a Service item could not be linked to it. Turn on the page schema in your SEO plugin.',
  no_organization: 'Odito cannot tell which Organization item provides this service. Set up your organization in your SEO plugin first.',
  several_services: 'This page already has more than one Service item, so Odito cannot tell which one describes the page. Keep one of them, then check again.',
  service_not_editable: 'The Service item on this page has no ID or does not come from Rank Math or Yoast, so Odito cannot complete it. Change it in the plugin or theme that prints it.',
  page_has_main_entity: 'The page item already names something else as its main content. Odito does not overwrite that, so nothing is changed.',
};
export const SERVICE_TEXT = Object.freeze(TEXT);
/** Only the Service item cannot be added: the wrong type is still corrected, and the owner reads this before approving. */
export const SERVICE_PARTIAL_TEXT = Object.freeze({
  service_name_unclear: 'The Service item is left out, because the page does not name its service clearly.',
  service_description_missing: 'The Service item is left out, because the page has no clear description of the service. A version without a description is ready to copy.',
  no_organization: 'The Service item is left out, because the page has no Organization item to link it to. A version without that link is ready to copy.',
  several_services: 'This page already has more than one Service item, so none is added.',
  service_not_editable: 'The Service item already on this page stays as it is, because the plugin cannot change it.',
  page_has_main_entity: 'The Service item is not added automatically, because the page item already names other main content. The Service item is ready to copy.',
});

/**
 * Pure. @returns {{ op: object|null }} (null = the Service is already complete and linked) or {{ stop: [verdict, code, reason] }}
 * @param {{ graph: object[], pageNode: object|null, service: object|null, serviceName?: string|null, editable: (node: object) => boolean }} input
 */
export function planServiceNode({ graph, pageNode, service, serviceName = null, editable }) {
  const stop = (code, verdict = 'manual') => ({ stop: [verdict, code, TEXT[code]] });
  if (!service) return stop('service_facts_missing');
  if (!pageNode?.['@id'] || !isUrl(pageUrlOf(pageNode))) return stop('no_page_node');

  const base = String(pageNode['@id']).replace(/#.*$/, '');
  const ownIds = [`${base}#service`, `${base}#odito-service`];
  const found = graph.filter((n) => typesOf(n).includes('Service'));
  if (found.length > 1) return stop('several_services');
  const existing = found[0] || null;
  const own = existing ? ownIds.includes(existing['@id']) : false;
  if (existing && !own && (!existing['@id'] || !editable(existing))) return stop('service_not_editable');

  const nodeId = existing ? existing['@id'] : ownIds.find((id) => !graph.some((n) => n['@id'] === id));
  if (!nodeId) return stop('service_not_editable');
  const link = { '@id': nodeId };
  if (!isEmpty(pageNode.mainEntity) && !sameJson(pageNode.mainEntity, link)) return stop('page_has_main_entity');

  const create = !existing || own; // Odito's own node is always written whole, so a new version never loses a field
  const lacks = (f) => create || isEmpty(existing[f]);
  const typed = cleanServiceName(serviceName);
  if (lacks('name') && !typed && (service.question === 'name' || !cleanServiceName(service.name))) return stop('service_name_unclear', 'needs_answer');
  if (lacks('description') && !service.description) return stop('service_description_missing', 'needs_review');
  const org = organizationOf(graph);
  if (lacks('provider') && !org) return stop('no_organization');

  const areas = asArray(service.area_served).filter((a) => typeof a === 'string' && a);
  const all = {
    name: [typed || service.name, typed ? 'owner.service_name' : 'page.service.name'],
    description: [service.description, 'page.service.description'],
    url: [pageUrlOf(pageNode), 'rendered.graph.page_url'],
    serviceType: [typed ? serviceTypeOf(typed) : (service.question === 'name' ? null : service.service_type), typed ? 'owner.service_name' : 'page.service.service_type'],
    provider: [org ? { '@id': org['@id'] } : null, 'rendered.graph.organization'],
    areaServed: [areas.length === 1 ? areas[0] : areas, 'page.service.area_served'],
  };
  const fields = {};
  const sources = {};
  for (const f of SERVICE_FIELDS) {
    const [value, source] = all[f];
    if (isEmpty(value) || !lacks(f)) continue;
    fields[f] = value;
    sources[f] = source;
  }
  if (existing && !own && !Object.keys(fields).length && sameJson(pageNode.mainEntity, link)) return { op: null };
  return { op: {
    op: 'jsonld.service_node', node_id: nodeId, page_node_id: pageNode['@id'], create, fields, sources,
    reason: existing && !own ? 'Completes the Service item of this page and links the page item to it.' : 'Adds one Service item for this page and links the page item to it.',
  } };
}

/** Where a written value really comes from (validator). Returns a problem or null. */
export function serviceTraceProblem(facts, op, graph) {
  const s = facts?.rendered?.service || {};
  for (const [f, v] of Object.entries(op.fields || {})) {
    const source = op.sources?.[f];
    let ok = false;
    if (source === 'page.service.name') ok = v === s.name && s.question !== 'name';
    else if (source === 'page.service.service_type') ok = v === s.service_type && s.question !== 'name';
    else if (source === 'page.service.description') ok = v === s.description;
    else if (source === 'page.service.area_served') ok = sameJson(asArray(v), asArray(s.area_served));
    else if (source === 'owner.service_name') ok = ['name', 'serviceType'].includes(f) && cleanServiceName(v) === v;
    else if (source === 'rendered.graph.page_url') ok = v === pageUrlOf(graph.find((n) => n['@id'] === op.page_node_id));
    else if (source === 'rendered.graph.organization') ok = sameJson(v, { '@id': organizationOf(graph)?.['@id'] });
    if (!ok) return `service.${f}: value does not match ${source || 'any source'}`;
  }
  return null;
}

/** The op on a graph copy, in place: the same steps and refusals as the plugin (Schema_Overrides::apply_service). */
export function applyServiceOp(g, op) {
  const page = g.find((n) => n['@id'] === op.page_node_id);
  if (!page) return 'service_node: the page item is not on the page';
  const link = { '@id': op.node_id };
  if (!isEmpty(page.mainEntity) && !sameJson(page.mainEntity, link)) return 'service_node: the page item already names another main entity';
  const node = g.find((n) => n['@id'] === op.node_id);
  if (g.some((n) => n !== node && typesOf(n).includes('Service'))) return 'service_node: another Service is on the page';
  if (node && !typesOf(node).includes('Service')) return `service_node: ${op.node_id} is not a Service`;
  if (node) {
    // op.create on a node that is there = Odito's own Service in a new version: written whole. Anyone else's keeps its values.
    for (const [k, v] of Object.entries(op.fields)) if (op.create || isEmpty(node[k])) node[k] = JSON.parse(JSON.stringify(v));
  } else if (op.create) g.push({ '@type': 'Service', '@id': op.node_id, ...JSON.parse(JSON.stringify(op.fields)) });
  else return `service_node: ${op.node_id} is not on the page`;
  page.mainEntity = link;
  return null;
}
