/**
 * What an administrator reads in WordPress before pressing "Apply": the whole change as plain text lines.
 *
 * The rule: a change may be approved from WordPress only when it can be shown there COMPLETELY. Every function returns null
 * when it cannot (too long, or a part with no readable form); the fix is then approved in Odito, where it is shown in full.
 * Pure: no database, no network.
 */
import { plainText } from './pluginIssuesService.js';

export const MAX_PREVIEW_CHARS = 6000;
const MAX_LINE = 1000;

const line = (v) => plainText(v, MAX_LINE + 1);
/** Joined lines, or null when something would be cut off. */
function complete(lines) {
  if (!lines?.length || lines.some((l) => typeof l !== 'string' || l.length > MAX_LINE)) return null;
  const text = lines.join('\n');
  return text.length > MAX_PREVIEW_CHARS ? null : text;
}

/** { a: { b: 1 }, c: [x] } -> ["a.b: 1", "c.1: x"]. */
export function flatten(value, path = '') {
  if (value === null || value === undefined || value === '') return [];
  if (typeof value !== 'object') return [`${path ? `${path}: ` : ''}${line(String(value)) ?? ''}`];
  const entries = Array.isArray(value) ? value.map((v, i) => [i + 1, v]) : Object.entries(value);
  return entries.flatMap(([k, v]) => flatten(v, path ? `${path}.${k}` : String(k)));
}

/** The new value of an AgentChange that is not a plain text (FAQ, breadcrumbs, Organization). */
export function previewOfChange(change) {
  const after = change?.after;
  if (!after || typeof after !== 'object') return null;
  if (change.tool === 'faq_schema' && Array.isArray(after)) return complete(after.flatMap((p) => [`Q: ${line(p?.question) ?? ''}`, `A: ${line(p?.answer) ?? ''}`]));
  if (change.tool === 'breadcrumb_schema' && Array.isArray(after.pages)) {
    return complete(after.pages.map((p) => `${line(p?.url) ?? ''}: ${(p?.trail || []).map((t) => line(t?.name) ?? '').join(' › ')}`));
  }
  return complete(flatten(after));
}

const HEADING_OPS = new Set(['heading.retag', 'builder.heading_level']);
const SCHEMA_OPS = new Set(['jsonld.set_type', 'jsonld.remove_node', 'jsonld.service_node', 'schema_evidence.update']);

/** An author & schema plan (describePlan output): every write it would make. */
export function previewOfPlan(plan) {
  const lines = [];
  for (const issue of plan?.issues || []) {
    if (!['auto_fix', 'approval_required'].includes(issue.status) || issue.validation?.passed !== true) continue;
    for (const op of issue.ops || []) {
      if (HEADING_OPS.has(op.op)) {
        if (!op.from || !op.to) return null;
        lines.push(`Heading "${line(op.text) ?? ''}": H${String(op.from).replace(/^h/i, '')} → H${String(op.to).replace(/^h/i, '')}`);
      }
    }
    if (!(issue.ops || []).some((op) => SCHEMA_OPS.has(op.op))) continue;
    const nodes = plan.schema?.byIssue?.[issue.key];
    if (!nodes?.length) return null;
    for (const node of nodes) {
      if (!node.after) { lines.push('Structured data removed:', ...flatten(node.before)); continue; }
      const had = new Set(flatten(node.before));
      const has = new Set(flatten(node.after));
      lines.push(node.before ? 'Structured data changed:' : 'Structured data added:');
      lines.push(...[...had].filter((l) => !has.has(l)).map((l) => `− ${l}`), ...[...has].filter((l) => !had.has(l)).map((l) => `+ ${l}`));
    }
  }
  return complete(lines);
}

export default { previewOfChange, previewOfPlan, flatten };
