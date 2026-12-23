/**
 * The 9 typed operations the Author & Schema Auto-Fix rule engine may emit. Nothing else is ever
 * executed: Step 3's validator rejects any op that is not one of these shapes, and Step 4's executor
 * maps each to an adapter. Every value in an op must trace back to page facts or Odito author meta
 * (`sources` says where each field value came from).
 *
 *   jsonld.set_type        change the @type of one page-level node (Odito override, render time)
 *   jsonld.remove_node     drop one page-level node from the SEO plugin's graph (Odito override)
 *   jsonld.service_node    add (or complete) the page's one Service node and link the page node to it (rules/serviceNode.js)
 *   schema_evidence.update add or correct fields on the Article or an author's Person node
 *   heading.retag          change one stored heading level (Gutenberg block attr + tag / classic exact match)
 *   builder.heading_level  change one heading level inside a page builder module (Divi)
 *   author_meta.request    ask the site owner for author facts Odito cannot know (name, bio, role, photo)
 *   author_box.enable_offer offer the opt-in Odito author box (recommended, with preview)
 *   manual.instruction     something Odito will not change; tells the owner what to do
 */

import { SERVICE_FIELDS } from './serviceNode.js';

export const OP_TYPES = Object.freeze([
  'jsonld.set_type', 'jsonld.remove_node', 'jsonld.service_node', 'schema_evidence.update', 'heading.retag',
  'builder.heading_level', 'author_meta.request', 'author_box.enable_offer', 'manual.instruction',
]);

/** Issue statuses the apply step writes now (offer / needs_input / manual issues are never written by apply). */
export const EXECUTABLE_STATUSES = Object.freeze(new Set(['auto_fix', 'approval_required']));

/** Ops that change the site when applied (the others only ask or inform). */
export const WRITE_OPS = Object.freeze(new Set(['jsonld.set_type', 'jsonld.remove_node', 'jsonld.service_node', 'schema_evidence.update', 'heading.retag', 'builder.heading_level']));

export const AUTHOR_META_FIELDS = Object.freeze(['display_name', 'bio', 'job_title', 'knows_about', 'same_as', 'works_for_site', 'avatar']);
export const PERSON_FIELDS = Object.freeze(['name', 'url', 'description', 'image', 'jobTitle', 'knowsAbout', 'sameAs', 'worksFor']);
export const ARTICLE_FIELDS = Object.freeze(['headline', 'datePublished', 'dateModified', 'image', 'author', 'publisher', 'mainEntityOfPage']);
export const HEADING_ADAPTERS = Object.freeze(['gutenberg_heading', 'classic_heading']);

const isStr = (v) => typeof v === 'string' && v.trim().length > 0;
const isLevel = (v) => Number.isInteger(v) && v >= 1 && v <= 6;
const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);

/**
 * Shape check for one op. Returns a list of problems (empty = well formed). Value tracing and the
 * simulated graph rebuild are the validator's job (Step 3), not this function's.
 */
export function opProblems(op) {
  const p = [];
  if (!isObj(op)) return ['op is not an object'];
  if (!OP_TYPES.includes(op.op)) return [`unknown op "${op?.op}"`];
  switch (op.op) {
    case 'jsonld.set_type':
      if (!isStr(op.node_id)) p.push('node_id required');
      if (!isStr(op.to) || !/^[A-Z][A-Za-z]+$/.test(op.to)) p.push('to must be one schema.org type');
      if (!Array.isArray(op.from) || !op.from.length) p.push('from (current types) required');
      break;
    case 'jsonld.remove_node':
      if (!isStr(op.node_id)) p.push('node_id required');
      if (!Array.isArray(op.types) || !op.types.length) p.push('types required');
      break;
    case 'jsonld.service_node':
      if (!isStr(op.node_id) || !isStr(op.page_node_id)) p.push('node_id and page_node_id required');
      if (!isObj(op.fields) || (op.create && !['name', 'description', 'url', 'provider'].every((k) => op.fields[k]))) p.push('name, description, url and provider required');
      for (const k of Object.keys(isObj(op.fields) ? op.fields : {})) if (!SERVICE_FIELDS.includes(k)) p.push(`field ${k} not allowed on a Service`);
      break;
    case 'schema_evidence.update': {
      if (!['article', 'person'].includes(op.entity)) p.push('entity must be article or person');
      if (!isStr(op.node_id)) p.push('node_id required');
      if (op.entity === 'person' && !Number.isInteger(op.author_user_id)) p.push('person updates are keyed per author: author_user_id required');
      const allowed = op.entity === 'person' ? PERSON_FIELDS : ARTICLE_FIELDS;
      if (!isObj(op.fields) || !Object.keys(op.fields).length) p.push('fields required');
      else for (const k of Object.keys(op.fields)) {
        if (!allowed.includes(k)) p.push(`field ${k} not allowed on ${op.entity}`);
        if (!isObj(op.sources) || !isStr(op.sources[k])) p.push(`source for ${k} required`);
      }
      break;
    }
    case 'heading.retag':
      if (!HEADING_ADAPTERS.includes(op.adapter)) p.push('adapter must be gutenberg_heading or classic_heading');
      if (!Number.isInteger(op.post_id)) p.push('post_id required');
      if (!isLevel(op.from) || !isLevel(op.to) || op.from === op.to) p.push('from/to must be different levels 1-6');
      if (!isStr(op.text)) p.push('text (expected heading text) required');
      if (op.adapter === 'gutenberg_heading' && !(Array.isArray(op.locator?.block_path) && op.locator.block_path.every(Number.isInteger))) p.push('block_path required');
      if (op.adapter === 'classic_heading' && !(Number.isInteger(op.locator?.offset) && isStr(op.locator?.tag_html))) p.push('offset + tag_html required');
      break;
    case 'builder.heading_level':
      if (op.adapter !== 'divi_heading') p.push('adapter must be divi_heading');
      if (!Number.isInteger(op.post_id)) p.push('post_id required');
      if (!isLevel(op.from) || !isLevel(op.to) || op.from === op.to) p.push('from/to must be different levels 1-6');
      if (!isStr(op.text)) p.push('text required');
      break;
    case 'author_meta.request':
      if (!Number.isInteger(op.author_user_id)) p.push('author_user_id required');
      if (!Array.isArray(op.fields) || !op.fields.length || op.fields.some((f) => !AUTHOR_META_FIELDS.includes(f))) p.push('fields must be author meta fields');
      break;
    case 'author_box.enable_offer':
      if (!Number.isInteger(op.author_user_id)) p.push('author_user_id required');
      if (!isObj(op.preview)) p.push('preview required');
      break;
    case 'manual.instruction':
      if (!isStr(op.code)) p.push('code required');
      if (!isStr(op.text)) p.push('text required');
      break;
    default:
  }
  return p;
}

export const manual = (code, text, extra = {}) => ({ op: 'manual.instruction', code, text, ...extra });
