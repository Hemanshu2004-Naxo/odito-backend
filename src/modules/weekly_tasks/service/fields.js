/**
 * The fields each auto task writes, how a value is checked, and how a value is keyed in `suggestions` / preview
 * `values`. Shared by the rules, the task service and the verifier (and mirrored in frontend lib/weekly/weeklyView.js).
 *
 * Value keys:
 *   single-field tasks (AUTO-TITLE, AUTO-META, AUTO-ALT) -> the target's url (page url, or image src for AUTO-ALT)
 *   AUTO-CTR (title AND/OR meta description per page)    -> `${field}:${pageUrl}`
 */
import { titleProblems } from '../rules/titleSuggestion.js';
import { validateProposedAlt, normalizeAlt } from '../../external_integration/mediaFix/altText.js';

const clean = (s) => (typeof s === 'string' ? s.replace(/\s+/g, ' ').trim() : '');

export const META_BOUNDS = Object.freeze({ min: 70, max: 160 });

export function metaProblems(value, { current = null } = {}) {
  const v = clean(value);
  const problems = [];
  if (!v) problems.push('EMPTY');
  if (v && /[<>{}\u0000-\u001f\u007f]/.test(value)) problems.push('NOT_PLAIN_TEXT');
  const len = [...v].length;
  if (v && len < META_BOUNDS.min) problems.push('TOO_SHORT');
  if (len > META_BOUNDS.max) problems.push('TOO_LONG');
  if (current && clean(current).toLowerCase() === v.toLowerCase()) problems.push('SAME_AS_CURRENT');
  return problems;
}

export function altProblems(value) {
  const v = normalizeAlt(value);
  if (!v) return ['EMPTY'];
  const r = validateProposedAlt(v);
  return r.ok ? [] : ['INVALID_ALT'];
}

export const FIELDS = Object.freeze({
  title: Object.freeze({ tool: 'meta_title', problems: (v, o) => titleProblems(v, o), label: 'Title' }),
  meta_description: Object.freeze({ tool: 'meta_description', problems: (v, o) => metaProblems(v, o), label: 'Meta description' }),
  image_alt: Object.freeze({ tool: 'image_alt', problems: (v) => altProblems(v), label: 'Alt text' }),
});

/** Fields per auto catalog entry. `optional` fields may be left empty as long as one field per target has a value. */
export const CATALOG_FIELDS = Object.freeze({
  'AUTO-TITLE': Object.freeze({ fields: ['title'], optional: false }),
  'AUTO-META': Object.freeze({ fields: ['meta_description'], optional: false }),
  'AUTO-CTR': Object.freeze({ fields: ['title', 'meta_description'], optional: true }),
  'AUTO-ALT': Object.freeze({ fields: ['image_alt'], optional: false }),
});

export const TOOL_FIELD = Object.freeze({ meta_title: 'title', meta_description: 'meta_description', image_alt: 'image_alt' });

export function fieldsOf(catalogId) {
  return CATALOG_FIELDS[catalogId] || null;
}

export function valueKey(catalogId, field, target) {
  const url = target?.url;
  return CATALOG_FIELDS[catalogId]?.fields.length > 1 ? `${field}:${url}` : url;
}

export function toolsOf(catalogId) {
  return (CATALOG_FIELDS[catalogId]?.fields || []).map((f) => FIELDS[f].tool);
}

/** Wix changes (one change per page, carrying only the field(s) it sets in after.changed). */
export const WIX_TOOLS = Object.freeze(['wix_page_seo', 'wix_homepage_seo']);
export const isWixTool = (tool) => WIX_TOOLS.includes(tool);
/** Weekly field -> key in a Wix change's before/after ({ title, description }). */
export const WIX_KEY = Object.freeze({ title: 'title', meta_description: 'description' });
/** The weekly fields a Wix change sets (an older change with no list sets both). */
export function wixFieldsOf(change) {
  const c = change?.after?.changed;
  const list = Array.isArray(c) && c.length ? c : ['title', 'description'];
  return list.map((f) => (f === 'description' ? 'meta_description' : f)).filter((f) => f === 'title' || f === 'meta_description');
}
/** Tools whose changes may belong to this task: its WordPress tools, plus the Wix tools for title / meta tasks. */
export function linkToolsOf(catalogId) {
  const fields = CATALOG_FIELDS[catalogId]?.fields || [];
  const wix = fields.length && fields.every((f) => f in WIX_KEY);
  return [...toolsOf(catalogId), ...(wix ? WIX_TOOLS : [])];
}

export default { WIX_TOOLS, isWixTool, WIX_KEY, wixFieldsOf, linkToolsOf, FIELDS, CATALOG_FIELDS, TOOL_FIELD, fieldsOf, valueKey, toolsOf, metaProblems, altProblems, META_BOUNDS };
