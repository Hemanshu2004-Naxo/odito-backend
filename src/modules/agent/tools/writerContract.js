/**
 * The contract between the change service (agent/service/changeService.js) and one writer per tool
 * (agent/tools/writers/*). The service owns approval, state and safety; a writer only knows how to read and
 * write ONE kind of value on a site, through the existing integration services.
 *
 * A writer is an object:
 *   tool                                  'meta_title' | 'meta_description' | 'canonical' | 'faq_schema' | 'image_alt'
 *   resolveTarget(site, rawTarget)        -> target {type, id, url, field, file?}   (e.g. page URL -> WordPress post id)
 *   validate(after, site, target)         throws WriterError('refused', 'VALUE_OUT_OF_BOUNDS' | ...) for a bad value
 *   minBridgeVersion({ before, after })   -> '1.5.0' | '1.7.0' ...   (what this exact change needs)
 *   readLive(site, target)                -> the exact live value (string, or a FAQ pair array, or null when absent)
 *   write(site, target, value, { expected, conditional })
 *                                         -> { conditional: boolean }  writes `value`; when `conditional`, the site itself
 *                                            refuses unless the stored value still equals `expected`
 *   restore(site, target, value, { expected, conditional })
 *                                         same as write, used by undo (a writer may restore "absent" differently, e.g. delete)
 *   equals?(a, b)                         exact comparison; default: canonical JSON equality
 *
 * `site` is what changeService resolved for the project: { projectId, connection, bridge: { installed, version } }.
 *
 * Errors a writer throws MUST be WriterError, with one of three kinds. The kind decides the change's status:
 *   'conflict'   the site refused because the stored value was not the expected one; nothing was written
 *   'refused'    a definite refusal (validation, 4xx, unsupported field, Bridge too old); nothing was written
 *   'uncertain'  the request may have been sent and its outcome is unknown (timeout, dropped connection, 5xx)
 *   'partial'    the site definitely stored part of the change but not all of it (Wix: the draft was saved, the publish
 *                failed). The change becomes `executed` with the error, never `verified`.
 *
 * Optional writer hooks (used by non-WordPress writers, e.g. Wix):
 *   platform / requiresBridge:false       the change service skips the Odito SEO Bridge requirement
 *   buildAfter(before, input)             the full value to store and write, built from the value read (e.g. Wix
 *                                         replaces a page's whole tag list, so `after` keeps every unrelated tag)
 *   preflight(site, target)               throws WriterError('refused', ...) when writing now would be unsafe; runs at
 *                                         propose, execute and reapply, before anything is written
 *   verifyLive(site, target, value, { previous })
 *                                         -> { ok, state, observed, ... } what the public page shows; a change is
 *                                            `verified` only when this is ok (otherwise `executed`, re-checkable)
 * Anything else thrown during a write is treated as 'uncertain': the service never assumes a write did not land.
 */

export const WRITER_ERROR_KINDS = Object.freeze(['conflict', 'refused', 'uncertain', 'partial']);

export class WriterError extends Error {
  constructor(kind, code, message, details = {}) {
    super(message);
    this.name = 'WriterError';
    this.kind = WRITER_ERROR_KINDS.includes(kind) ? kind : 'uncertain';
    this.code = code;
    this.details = details;
  }
}

/** The kind of a failure during a write or restore; unknown failures are 'uncertain'. */
export const writeFailureKind = (error) => (error instanceof WriterError ? error.kind : 'uncertain');

/** Canonical JSON: object keys sorted at every level, undefined dropped, ObjectIds/Dates as strings. */
export function canonicalJson(value) {
  const norm = (v) => {
    if (v === undefined) return undefined;
    if (v === null || typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') return v;
    if (v instanceof Date) return v.toISOString();
    if (typeof v === 'object' && typeof v.toHexString === 'function') return v.toHexString();
    if (Array.isArray(v)) return v.map((x) => (x === undefined ? null : norm(x)));
    if (typeof v === 'object') {
      const out = {};
      for (const k of Object.keys(v).sort()) { const n = norm(v[k]); if (n !== undefined) out[k] = n; }
      return out;
    }
    return String(v);
  };
  return JSON.stringify(norm(value));
}

/** Exact value equality used when a writer does not define its own. */
export const sameValue = (a, b) => canonicalJson(a ?? null) === canonicalJson(b ?? null);

export default { WriterError, writeFailureKind, canonicalJson, sameValue, WRITER_ERROR_KINDS };
