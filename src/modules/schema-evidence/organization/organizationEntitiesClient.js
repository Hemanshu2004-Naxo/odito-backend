/**
 * Calls the python worker's POST /api/organization-entities: the SAME Organization detection the crawler stores for the
 * audit (python_workers/scraper/shared/organization_entities.py), run on the live pages (cache-bypassed). The audit and the
 * fix engine / AI agent therefore judge one page by one function and can never disagree about the same HTML.
 *
 * Per page: { url, ok, status: 'missing'|'incomplete'|'ok', primary, organizations: [{ id, types, source, sources, values,
 * missing_required, missing_recommended }], persons, duplicate, seo_plugin_person }. source: rank_math | yoast | aioseo |
 * odito | other (theme / code snippet / another plugin) | microdata.
 */
import axios from 'axios';
import { workerAuthHeaders } from '../../../middleware/workerAuth.js';
import { checkPublicWebsiteUrl } from '../../../utils/publicWebsiteUrl.js';

const REQUEST_TIMEOUT_MS = 120_000; // up to 6 pages at ~20 s each on the worker

export const ENTITY_SOURCE_LABELS = Object.freeze({
  rank_math: 'Rank Math',
  yoast: 'Yoast SEO',
  aioseo: 'All in One SEO',
  odito: 'Odito',
  other: 'your theme or a code snippet',
  microdata: 'microdata in your theme',
  unknown: 'an unknown source',
});

export class OrganizationEntitiesError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'OrganizationEntitiesError';
    this.code = code;
  }
}

/** @returns {Promise<object[]>} one assessment per page (failed pages: { url, ok: false, error, message }) */
export async function detectOrganizationEntities(urls, { post = axios.post, workerUrl = process.env.PYTHON_WORKER_URL, bypassCache = true } = {}) {
  if (!workerUrl) throw new OrganizationEntitiesError('WORKER_UNAVAILABLE', 'Page analysis is not configured (PYTHON_WORKER_URL).');
  const list = [...new Set((urls || []).filter((u) => typeof u === 'string' && checkPublicWebsiteUrl(u).ok))].slice(0, 6);
  if (!list.length) throw new OrganizationEntitiesError('URL_NOT_PUBLIC', 'No public page address to check.');
  let res;
  try {
    res = await post(`${workerUrl}/api/organization-entities`, { urls: list, bypass_cache: bypassCache },
      { timeout: REQUEST_TIMEOUT_MS, headers: { 'Content-Type': 'application/json', ...workerAuthHeaders() } });
  } catch (err) {
    throw new OrganizationEntitiesError('WORKER_UNAVAILABLE', `Page analysis failed: ${err.message}`);
  }
  const body = res?.data || {};
  if (!body.success || !body.data) throw new OrganizationEntitiesError(body.error || 'ANALYSIS_FAILED', body.message || 'The pages could not be analyzed.');
  return body.data.pages || [];
}

export const entitySourceLabel = (source) => ENTITY_SOURCE_LABELS[source] || ENTITY_SOURCE_LABELS.unknown;

/** The organization entities on a page that something OTHER than the SEO plugin Odito edits (or Odito) prints. */
/** The @id Rank Math gives its Organization: <origin>/#organization. */
export function rankMathOrganizationId(url) {
  try { return `${new URL(url).origin}/#organization`; } catch { return null; }
}

/**
 * True when Rank Math's settings reach this entity: Rank Math prints it, or a theme / snippet prints a node with Rank Math's
 * own @id. Nodes with one @id are ONE entity (JSON-LD merges them), so an address set in Rank Math completes that entity
 * instead of adding a second one.
 */
export function sharesProviderEntity(org, page, provider = 'rank_math') {
  if ((org?.sources || [org?.source]).includes(provider)) return true;
  return provider === 'rank_math' && !!org?.id && org.id === rankMathOrganizationId(page?.url);
}

/** Copies printed by something other than the SEO plugin / Odito (theme, code snippet, another plugin). */
const otherSources = (org, provider) => (org?.sources || [org?.source]).filter((s) => s && s !== provider && s !== 'odito');

/** Entities the SEO plugin cannot reach: printed only by something else, under another @id. */
export function foreignOrganizations(page, provider = 'rank_math') {
  return (page?.organizations || []).filter((o) => otherSources(o, provider).length && !sharesProviderEntity(o, page, provider));
}

/** Entities the SEO plugin completes, but that a theme / snippet ALSO prints under the same @id. */
export function sharedOrganizations(page, provider = 'rank_math') {
  return (page?.organizations || []).filter((o) => otherSources(o, provider).length && sharesProviderEntity(o, page, provider));
}

export default { detectOrganizationEntities, entitySourceLabel, foreignOrganizations, sharedOrganizations, sharesProviderEntity, rankMathOrganizationId, ENTITY_SOURCE_LABELS };
