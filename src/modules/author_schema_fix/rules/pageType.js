/**
 * Rule A: invalid_schema_type. The python auditor decides WHICH page-level types are wrong for the
 * page type (issue.context.invalid_types, from SCHEMA_APPLICABILITY); this rule only plans the fix:
 *   - a WebPage-family node with a wrong type  -> jsonld.set_type to the suggested WebPage type
 *   - any other page-level entity (Product, Article, ...) -> jsonld.remove_node, if nothing references it
 * Nested nodes (e.g. the article author's Person) are never touched: they are not page level.
 */
import { typesOf } from '../../schema-evidence/schemaGraph.js';
import { graphOf, signalsOf, seoPluginOf, referencedIds, WEBPAGE_TYPES } from './factsHelpers.js';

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
import { manual } from './operations.js';

export const RULE_ID = 'invalid_schema_type';

/** invalid types from the issue context, else parsed from "Found: A, B | Page type: X". */
export function invalidTypesOf(issue) {
  const ctx = issue?.context || {};
  if (Array.isArray(ctx.invalid_types) && ctx.invalid_types.length) return ctx.invalid_types.filter((t) => typeof t === 'string');
  const m = /Found:\s*([^|]+)/.exec(String(issue?.detected_value || ''));
  return m ? m[1].split(',').map((s) => s.trim()).filter(Boolean) : [];
}

function suggestedWebPageType(issue) {
  const s = String(issue?.context?.suggested || '').split(',').map((x) => x.trim()).find((t) => WEBPAGE_TYPES.has(t));
  return s || 'WebPage';
}

export function planPageType(facts, { issue }) {
  const out = { rule_id: RULE_ID, reasons: [], ops: [], notes: [] };
  if (!issue) return { ...out, status: 'not_applicable', reasons: ['The audit reports no invalid schema type on this page.'] };

  const invalid = invalidTypesOf(issue);
  const pageLevel = new Set(signalsOf(facts).schema?.page_level_types || []);
  const stillThere = invalid.filter((t) => pageLevel.has(t));
  if (!stillThere.length) {
    return { ...out, status: 'false_positive', reasons: [`None of the reported types (${invalid.join(', ') || 'none'}) are page-level types on the live page any more.`] };
  }
  if (!['rank_math', 'yoast'].includes(seoPluginOf(facts))) {
    out.ops.push(manual('schema_source_not_overridable',
      `The page declares ${stillThere.join(', ')}, but this markup does not come from Rank Math or Yoast, so Odito cannot change it. Remove or change it in the plugin or theme that prints it.`));
    return { ...out, status: 'manual_required', reasons: [`SEO plugin "${seoPluginOf(facts)}": Odito overrides only Rank Math and Yoast graphs in v1.`] };
  }

  const graph = graphOf(facts);
  const refs = referencedIds(graph);
  const target = suggestedWebPageType(issue);
  for (const type of stillThere) {
    const nodes = graph.filter((n) => typesOf(n).includes(type));
    for (const node of nodes) {
      const types = typesOf(node);
      const id = node['@id'];
      if (!id) {
        out.ops.push(manual('node_without_id', `A ${type} node has no @id, so it cannot be targeted safely. Change it in the plugin that outputs it.`));
        continue;
      }
      if (WEBPAGE_TYPES.has(type) || types.some((t) => WEBPAGE_TYPES.has(t))) {
        out.ops.push({ op: 'jsonld.set_type', node_id: id, from: types, to: target, reason: `${type} is not valid for this page type; the page node becomes ${target}.` });
      } else if (refs.get(id)) {
        out.ops.push(manual('node_referenced', `${type} (${id}) is referenced by other schema nodes, so removing it would leave broken references. Change the page's schema type in the SEO plugin instead.`, { node_id: id }));
      } else {
        out.ops.push({ op: 'jsonld.remove_node', node_id: id, types, reason: `${type} is not valid for this page type.`, preview: nodePreview(node) });
      }
    }
  }
  const manualOnly = out.ops.every((o) => o.op === 'manual.instruction');
  return { ...out, status: manualOnly ? 'manual_required' : 'auto_fix', reasons: [`Page-level ${stillThere.join(', ')} not valid for this page type.`] };
}
