/**
 * The Service part of a service page (rules/pageType.js): ONE Service node, linked from the page's own WebPage node
 * (mainEntity), in the same change that removes the wrong node. Op: jsonld.service_node (Odito plugin 2.2.0).
 *
 * Every value comes from the page: name, description, service type and area served from python shared/service_facts.py (or
 * what the owner typed), the address from the canonical link (else the page node), the provider from the Organization
 * node that is already there. No prices, offers, ratings, reviews or phone numbers: neither this file nor the plugin
 * accepts such a field. A second Service is never added: Odito's own is written again, and about one from another source
 * the owner decides (complete its missing fields, or leave it alone).
 */
import { typesOf, asArray, isOrganizationNode, isArticleNode } from '../../schema-evidence/shared/schemaGraph.js';
import { pageUrlKey } from '../../../utils/siteHost.js';
import { WEBPAGE_TYPES } from './factsHelpers.js';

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
/** The four fields the owner may edit in the preview, and what the owner may choose about a Service that is already there. */
export const SERVICE_EDIT_FIELDS = Object.freeze(['name', 'description', 'serviceType', 'areaServed']);
export const EXISTING_CHOICES = Object.freeze(['complete', 'keep']);
export const SERVICE_DESCRIPTION_MAX = 1000;
const MAX_AREAS = 20;
const plain = (v) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : '');
// Never in this schema, also when typed: markup, prices, links, e-mail, phone numbers, ratings and reviews.
const NOT_ALLOWED = /[<>{}\u0000-\u001f]|[$€£₹]\s?\d|\d\s?(?:usd|inr|eur|gbp)\b|https?:|www\.|\S@\S+\.\S|\+?\d[\d ().-]{7,}\d|\b\d(?:[.,]\d)?\s*(?:stars?\b|\/\s*5\b)|\brated\s+\d|\d\s+reviews?\b/iu;

/**
 * The owner's edited Service, cleaned: all four fields together (an empty service type or area is left out of the schema).
 * @returns {{ edits: { name, description, serviceType: string|null, areaServed: string[] } } | { error: string }}
 */
export function cleanServiceEdits(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { error: 'Fill in the service details.' };
  const name = cleanServiceName(raw.name);
  if (!name) return { error: 'Enter the name of the service in plain words, up to 90 characters, without prices or links.' };
  const description = plain(raw.description);
  if (description.length < 20 || description.length > SERVICE_DESCRIPTION_MAX) return { error: `Write a description of 20 to ${SERVICE_DESCRIPTION_MAX} characters.` };
  if (NOT_ALLOWED.test(description)) return { error: 'Leave prices, ratings, links, phone numbers, e-mail addresses and code out of the description.' };
  const serviceType = plain(raw.serviceType) ? cleanServiceName(raw.serviceType) : null;
  if (plain(raw.serviceType) && !serviceType) return { error: 'Enter the service type in plain words, up to 90 characters.' };
  const areas = [...new Set((Array.isArray(raw.areaServed) ? raw.areaServed : []).map(plain).filter(Boolean))];
  if (areas.length > MAX_AREAS || areas.some((a) => a.length > 80 || !/\p{L}/u.test(a) || NOT_ALLOWED.test(a))) return { error: `Enter up to ${MAX_AREAS} areas as place names, separated by commas.` };
  return { edits: { name, description, serviceType, areaServed: areas } };
}

const serviceTypeOf = (name) => name.replace(/\s+(services?|solutions?)$/i, '').trim() || name;

/** The site's organization: the WebSite's publisher, else the only organization on the page. */
export function organizationOf(graph) {
  const orgs = graph.filter((n) => n['@id'] && isOrganizationNode(n));
  const publishers = new Set(graph.filter((n) => typesOf(n).includes('WebSite')).flatMap((n) => asArray(n.publisher).map((p) => p?.['@id'])).filter(Boolean));
  return orgs.find((n) => publishers.has(n['@id'])) || (orgs.length === 1 ? orgs[0] : null);
}

/** The page's own items (a separate FAQPage / QAPage is content of the page); one @id printed twice is one item. */
export const isPageNode = (n) => typesOf(n).some((t) => WEBPAGE_TYPES.has(t) && t !== 'FAQPage' && t !== 'QAPage');
const pageItemCount = (graph) => {
  const own = graph.filter(isPageNode);
  return new Set(own.map((n, i) => n['@id'] || `no-id-${i}`)).size;
};

/** What a service page must look like on the live page after the change (besides its one Service, checked by verifyUnits). */
export function servicePageProblems(graph = []) {
  const n = pageItemCount(graph);
  return [
    ...(n === 1 ? [] : [`expected one page item, found ${n}`]),
    ...(graph.some(isArticleNode) ? ['Article is still on the page'] : []),
  ];
}

/** The page's address: its canonical link; null when that names another page than the page's own schema item. */
export function servicePageUrl(pageNode, canonical) {
  const own = pageUrlOf(pageNode);
  if (!isUrl(canonical)) return own;
  return !isUrl(own) || pageUrlKey(own) === pageUrlKey(canonical) ? canonical : null;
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
  several_page_nodes: 'This page has more than one page item in its schema, so Odito cannot tell which one to link the Service item to.',
  canonical_conflict: 'The canonical link of this page names a different address than its schema, so Odito does not know which address is right. Set the canonical link of this page in your SEO plugin, then check again.',
  existing_service: 'This page already has a Service item that Odito did not add. Choose whether Odito may fill in what is missing, or should leave it as it is.',
};
export const SERVICE_TEXT = Object.freeze(TEXT);
/** Only the Service item cannot be added: the wrong type is still corrected, and the owner reads this before approving. */
export const SERVICE_PARTIAL_TEXT = Object.freeze({
  service_name_unclear: 'The Service item is left out, because the page does not name its service clearly.',
  service_description_missing: 'The Service item is left out, because the page has no clear description of the service. A version without a description is ready to copy.',
  no_organization: 'The Service item is left out, because the page has no Organization item to link it to. A version without that link is ready to copy.',
  several_services: 'This page already has more than one Service item, so none is added.',
  service_not_editable: 'The Service item already on this page stays as it is, because the plugin cannot change it.',
  several_page_nodes: 'The Service item is left out, because this page has more than one page item in its schema.',
  existing_service_kept: 'The Service item already on this page stays as it is, as you chose.',
  page_has_main_entity: 'The Service item is not added automatically, because the page item already names other main content. The Service item is ready to copy.',
});

/**
 * Pure. @returns {{ op: object|null }} (null = the Service is already complete and linked) or {{ stop: [verdict, code, reason] }}
 * @param {{ graph: object[], pageNode: object|null, service: object|null, serviceName?: string|null, editable: (node: object) => boolean,
 *   canonical?: string|null, edits?: object|null (cleanServiceEdits), existingChoice?: 'complete'|'keep'|null,
 *   outsideGraph?: boolean (a Service printed as microdata) }} input
 */
export function planServiceNode({ graph, pageNode, service: facts, serviceName = null, editable, canonical = null, edits = null, existingChoice = null, outsideGraph = false }) {
  const stop = (code, verdict = 'manual') => ({ stop: [verdict, code, TEXT[code] || SERVICE_PARTIAL_TEXT[code]] });
  if (!facts && !edits) return stop('service_facts_missing');
  const service = facts || {};
  if (!pageNode?.['@id'] || !isUrl(pageUrlOf(pageNode))) return stop('no_page_node');
  if (pageItemCount(graph) > 1) return stop('several_page_nodes');
  const url = servicePageUrl(pageNode, canonical);
  if (!url) return stop('canonical_conflict');
  if (outsideGraph) return stop('service_not_editable');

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
  const foreign = Boolean(existing && !own);
  const complete = foreign && SERVICE_FIELDS.every((f) => ['serviceType', 'areaServed'].includes(f) || !lacks(f)) && sameJson(pageNode.mainEntity, link);
  if (complete) return { op: null };
  if (foreign && existingChoice === 'keep') return stop('existing_service_kept');
  if (foreign && existingChoice !== 'complete') return stop('existing_service', 'needs_answer');
  const typed = edits ? null : cleanServiceName(serviceName);
  if (!edits && lacks('name') && !typed && (service.question === 'name' || !cleanServiceName(service.name))) return stop('service_name_unclear', 'needs_answer');
  if (!edits && lacks('description') && !service.description) return stop('service_description_missing', 'needs_review');
  const org = organizationOf(graph);
  if (lacks('provider') && !org) return stop('no_organization');

  const areas = asArray(service.area_served).filter((a) => typeof a === 'string' && a);
  const listed = (a) => (a.length === 1 ? a[0] : a);
  const all = edits ? {
    name: [edits.name, 'owner.service_edit'],
    description: [edits.description, 'owner.service_edit'],
    serviceType: [edits.serviceType, 'owner.service_edit'],
    areaServed: [listed(edits.areaServed || []), 'owner.service_edit'],
  } : {
    name: [typed || service.name, typed ? 'owner.service_name' : 'page.service.name'],
    description: [service.description, 'page.service.description'],
    serviceType: [typed ? serviceTypeOf(typed) : (service.question === 'name' ? null : service.service_type), typed ? 'owner.service_name' : 'page.service.service_type'],
    areaServed: [listed(areas), 'page.service.area_served'],
  };
  all.url = [url, url === canonical ? 'rendered.canonical' : 'rendered.graph.page_url'];
  all.provider = [org ? { '@id': org['@id'] } : null, 'rendered.graph.organization'];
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

/** An edited value is exactly what cleanServiceEdits lets through. */
function ownerValueOk(f, v) {
  const probe = { name: 'Name', description: 'A plain description of the service.', serviceType: null, areaServed: [], [f]: f === 'areaServed' ? asArray(v) : v };
  const { edits } = cleanServiceEdits(probe);
  return Boolean(edits) && sameJson(f === 'areaServed' ? asArray(v) : v, edits[f]);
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
    else if (source === 'owner.service_edit') ok = SERVICE_EDIT_FIELDS.includes(f) && ownerValueOk(f, v);
    else if (source === 'rendered.canonical') ok = f === 'url' && v === facts?.rendered?.canonical && v === servicePageUrl(graph.find((n) => n['@id'] === op.page_node_id), v);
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
