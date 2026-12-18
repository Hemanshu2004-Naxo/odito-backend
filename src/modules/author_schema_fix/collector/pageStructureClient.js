/**
 * Calls the python worker's POST /api/page-structure-signals: the auditor's own extractor run on
 * the live page (cache-bypassed), plus load/noindex checks for up to 3 extra URLs (author archives).
 * The URLs come from a customer's WordPress and are untrusted; the worker fetches them through
 * its SSRF-safe fetcher, this side only refuses non-public URLs early.
 */
import axios from 'axios';
import { workerAuthHeaders } from '../../../middleware/workerAuth.js';
import { checkPublicWebsiteUrl } from '../../../utils/publicWebsiteUrl.js';

const REQUEST_TIMEOUT_MS = 90_000; // page (25 s) + up to 3 checks (25 s each) on the worker

export class PageStructureError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'PageStructureError';
    this.code = code;
  }
}

/**
 * @param {{ url: string, checkUrls?: string[], bypassCache?: boolean }} req
 * @param {{ post?: Function, workerUrl?: string }} [deps]
 * @returns {Promise<{ signals: object, graph: object[], meta_description: string|null, robots: string|null,
 *   canonical: string|null, title: string|null, fetched_url: string, checks: object[] }>}
 */
export async function fetchPageStructure({ url, checkUrls = [], bypassCache = true }, { post = axios.post, workerUrl = process.env.PYTHON_WORKER_URL } = {}) {
  if (!workerUrl) throw new PageStructureError('WORKER_UNAVAILABLE', 'Page analysis is not configured (PYTHON_WORKER_URL).');
  const pageCheck = checkPublicWebsiteUrl(url);
  if (!pageCheck.ok) throw new PageStructureError('URL_NOT_PUBLIC', 'The page address is not a public website URL.');
  const checks = checkUrls.filter((u) => typeof u === 'string' && checkPublicWebsiteUrl(u).ok).slice(0, 3);

  let res;
  try {
    res = await post(`${workerUrl}/api/page-structure-signals`, { url, check_urls: checks, bypass_cache: bypassCache },
      { timeout: REQUEST_TIMEOUT_MS, headers: { 'Content-Type': 'application/json', ...workerAuthHeaders() } });
  } catch (err) {
    throw new PageStructureError('WORKER_UNAVAILABLE', `Page analysis failed: ${err.message}`);
  }
  const body = res?.data || {};
  if (!body.success || !body.data) throw new PageStructureError(body.error || 'ANALYSIS_FAILED', body.message || 'The page could not be analyzed.');
  return body.data;
}
