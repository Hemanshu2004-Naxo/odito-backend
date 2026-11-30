/**
 * Agent writers for the per-post SEO fields the Odito SEO Bridge exposes on PUT /odito/v1/seo/{postId}:
 * meta title ('title'), meta description ('meta_description') and canonical ('canonical').
 *
 * This is the agent's own entry point. It does NOT go through wordPressSeoFixService.applyFix / validateFix, so the Task
 * flow (and its Recommendation requirement) is untouched. Checks kept from that flow, plus the agent's own:
 *   - only a field in the Bridge's own allow-list (oditoSeoBridgeService.SUPPORTED_FIELDS, mirrored by the plugin's
 *     Security::SUPPORTED_FIELDS); the field is fixed per tool, never taken from input
 *   - the page must resolve to a WordPress post or page on the connected site (same resolver as the Task flow)
 *   - the Bridge re-validates server-side: supported field, string, <= 5000 bytes, sanitize_text_field, canonical must be
 *     a plain absolute http(s) URL, exactly one SEO plugin active, field writable for that plugin
 *   - agent bounds: title 10-70, meta description 50-320 characters (VALUE_OUT_OF_BOUNDS); canonical on the project's
 *     own site; any value WordPress would alter on save is refused (VALUE_NOT_STORABLE_AS_IS), so read-back == approved
 * Not kept (Task-only): the Task status gate, the Recommendation link, the client-supplied expectedCurrentValue (the agent
 * uses the stored `before` + a live re-read), and the legacy SEO-plugin adapters (agent writes require the Bridge).
 *
 * Writes are compare-and-set on Bridge 1.7.0+ (`expected`), read-then-write on 1.5.0-1.6.x (the change service
 * re-reads the live value immediately before writing).
 */
import oditoSeoBridgeService from '../../../external_integration/service/oditoSeoBridgeService.js';
import { BRIDGE_CAPABILITY_MIN_VERSIONS, isVersionAtLeast } from '../../../external_integration/service/seoBridgeVersion.js';
import { WriterError } from '../writerContract.js';
import { assertPlainText, siteCall, resolvePageTarget, defaultResolvePage, wordPressTextForm } from './common.js';

export const AGENT_TEXT_BOUNDS = Object.freeze({
  title: Object.freeze({ min: 10, max: 70 }),
  meta_description: Object.freeze({ min: 50, max: 320 }),
});
const CANONICAL_MAX = 2048;

const hostKey = (host) => String(host || '').toLowerCase().replace(/\.$/, '').replace(/^www\./, '');

function validateCanonical(value, site) {
  if (typeof value !== 'string' || !value || value.length > CANONICAL_MAX) throw new WriterError('refused', 'VALUE_OUT_OF_BOUNDS', `A canonical must be a URL of at most ${CANONICAL_MAX} characters.`);
  let url;
  try { url = new URL(value); } catch { throw new WriterError('refused', 'INVALID_CANONICAL', 'A canonical must be an absolute URL.'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash) {
    throw new WriterError('refused', 'INVALID_CANONICAL', 'A canonical must be a plain http(s) URL without credentials or a #fragment.');
  }
  let siteHost = null;
  try { siteHost = new URL(site?.connection?.site_url).hostname; } catch { /* checked below */ }
  if (!siteHost || hostKey(url.hostname) !== hostKey(siteHost)) {
    throw new WriterError('refused', 'CANONICAL_OFF_SITE', 'A canonical must point to a page on the project\'s own site.');
  }
  if (wordPressTextForm(value) !== value || /\s/.test(value)) {
    throw new WriterError('refused', 'VALUE_NOT_STORABLE_AS_IS', 'This canonical would be altered by WordPress on save (spaces or percent-encoding); use the plain URL.');
  }
}

const TOOLS = Object.freeze({
  meta_title: { field: 'title', validate: (v) => assertPlainText(v, { label: 'Title', ...AGENT_TEXT_BOUNDS.title }) },
  meta_description: { field: 'meta_description', validate: (v) => assertPlainText(v, { label: 'Meta description', ...AGENT_TEXT_BOUNDS.meta_description }) },
  canonical: { field: 'canonical', validate: (v, site) => validateCanonical(v, site) },
});

/**
 * @param {'meta_title'|'meta_description'|'canonical'} tool
 * @param {{ bridge?: object, resolvePage?: Function }} [deps] injectable for tests
 */
export function createSeoFieldWriter(tool, { bridge = oditoSeoBridgeService, resolvePage = defaultResolvePage } = {}) {
  const spec = TOOLS[tool];
  if (!spec) throw new Error(`Unknown SEO field tool: ${tool}`);
  if (!bridge.SUPPORTED_FIELDS.includes(spec.field)) throw new Error(`Field ${spec.field} is not in the Bridge allow-list`);
  const { field } = spec;

  async function put(site, target, value, { expected, conditional }) {
    // An absent value (null) is written as '' (the Bridge reports '' as absent); `expected` likewise.
    const options = conditional ? { expected: expected ?? '' } : {};
    await siteCall(() => bridge.writeSeoField(site.connection, target.id, field, value ?? '', options));
    return { conditional: !!conditional };
  }

  return Object.freeze({
    tool,
    async resolveTarget(site, raw) {
      const page = await resolvePageTarget(resolvePage, site.connection, raw?.url);
      return { ...page, field };
    },
    validate(after, site) { spec.validate(after, site); },
    minBridgeVersion: () => '1.5.0',
    conditionalWrites: (site) => isVersionAtLeast(site?.bridge?.version, BRIDGE_CAPABILITY_MIN_VERSIONS.seo_conditional_write, { unknownIs: false }),
    async readLive(site, target) {
      const data = await siteCall(() => bridge.readSeoData(site.connection, target.id));
      return data?.fields?.[field] ?? null;
    },
    write: put,
    restore: put,
  });
}

export default createSeoFieldWriter;
