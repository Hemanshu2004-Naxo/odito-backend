/**
 * Wraps every piece of site text in a tool result with Phase 1's helper (utils/untrustedText.js) before the model sees
 * it. A tool names its site-text paths in def.siteTextFields:
 *   'title'                a top-level field
 *   'items[].message'      a field of every element of an array
 *   'pairs[].question'     the same, nested
 *   'tags[]'               every string element of an array
 * Strings are wrapped (and cut to maxChars first); null/undefined stay as they are; other types are left untouched.
 */
import { wrapUntrusted, UNTRUSTED_TAG } from '../../../utils/untrustedText.js';
import { toolConfig } from './toolConfig.js';

const WRAPPED = new RegExp(`^(<${UNTRUSTED_TAG} label="[a-z0-9_-]+">)([\\s\\S]*)(</${UNTRUSTED_TAG}>)$`);
export const isWrapped = (s) => typeof s === 'string' && WRAPPED.test(s);

/** Shortens the INSIDE of a wrapped string, so the wrapper itself is never cut. Plain strings are cut as usual. */
export function shortenText(s, keep) {
  const m = typeof s === 'string' ? s.match(WRAPPED) : null;
  if (!m) return `${s.slice(0, keep)} …[truncated]`;
  return `${m[1]}${m[2].slice(0, Math.max(10, keep - m[1].length - m[3].length))} …[truncated]${m[3]}`;
}

function wrapAt(node, segments, label, maxChars) {
  if (node === null || node === undefined || !segments.length) return node;
  const [head, ...rest] = segments;
  const isArray = head.endsWith('[]');
  const key = isArray ? head.slice(0, -2) : head;
  if (!Object.prototype.hasOwnProperty.call(node, key)) return node;
  const value = node[key];
  const wrapOne = (v) => (typeof v === 'string' ? wrapUntrusted(label, v, { maxChars }) : v);
  if (isArray) {
    if (!Array.isArray(value)) return node;
    node[key] = value.map((el) => (rest.length ? wrapAt(el && typeof el === 'object' ? { ...el } : el, rest, label, maxChars) : wrapOne(el)));
  } else {
    node[key] = rest.length ? wrapAt(value && typeof value === 'object' ? { ...value } : value, rest, label, maxChars) : wrapOne(value);
  }
  return node;
}

/** Returns a copy of `result` with every declared site-text path wrapped. */
export function wrapSiteText(result, paths, { maxChars = toolConfig().maxSiteTextChars } = {}) {
  if (!result || typeof result !== 'object' || !paths?.length) return result;
  let out = { ...result };
  for (const path of paths) {
    const segments = path.split('.');
    const label = segments[segments.length - 1].replace('[]', '');
    out = wrapAt(out, segments, label, maxChars);
  }
  return out;
}

export default { wrapSiteText, shortenText, isWrapped };
