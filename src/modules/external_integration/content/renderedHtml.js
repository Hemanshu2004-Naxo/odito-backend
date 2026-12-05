import * as cheerio from 'cheerio';
import { wordPressHttp, SafeFetchError, SSRF_ERROR } from '../net/wordPressHttp.js';

/**
 * Reads what a visitor (and a crawler) actually receives for a page and counts its H1s.
 *
 * This is deliberately separate from the WordPress REST read: post_content is the SOURCE, the
 * rendered page is the RESULT, and they can disagree (a theme/template adds or removes headings,
 * dynamic content resolves to different text, a builder module is hidden). "HTTP 200 from
 * WordPress" proves neither.
 *
 * Safety: only ever fetches a URL on the connected site's own host (never an arbitrary URL from
 * a request), refuses redirects that leave that host, and caps the response size.
 */

const MAX_BYTES = 6 * 1024 * 1024;
const TIMEOUT_MS = 20_000;

export class RenderedHtmlError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'RenderedHtmlError';
    this.code = code;
  }
}

const sameHost = (a, b) => new URL(a).host.toLowerCase() === new URL(b).host.toLowerCase();

/** Parses HTML into the H1 facts every caller needs. Pure. */
export function inspectHtml(html) {
  const $ = cheerio.load(html);
  const h1s = $('h1').map((_, el) => $(el).text().replace(/\s+/g, ' ').trim()).get();
  return {
    h1Count: h1s.length,
    h1NonEmpty: h1s.filter(Boolean).length,
    h1Texts: h1s.filter(Boolean),
    bodyClass: ($('body').attr('class') || '').slice(0, 500),
    title: $('title').first().text().trim() || null,
  };
}

/**
 * @param {string} pageUrl
 * @param {{ siteUrl: string, cacheBust?: boolean }} options
 */
export async function fetchRenderedHtml(pageUrl, { siteUrl, cacheBust = false } = {}) {
  let target;
  try {
    target = new URL(pageUrl);
  } catch {
    throw new RenderedHtmlError('INVALID_URL', 'The page URL is not valid.');
  }
  if (!['http:', 'https:'].includes(target.protocol)) throw new RenderedHtmlError('INVALID_URL', 'Only http(s) pages can be checked.');
  if (!siteUrl || !sameHost(pageUrl, siteUrl)) {
    throw new RenderedHtmlError('CROSS_SITE', 'The page is not on the connected WordPress site.');
  }
  // A throwaway query parameter asks caches for a fresh copy; it never changes the page.
  if (cacheBust) target.searchParams.set('odito_verify', String(Date.now()));

  const siteHost = new URL(siteUrl).hostname.toLowerCase();
  let response;
  try {
    // SSRF-guarded (net/wordPressHttp.js): up to 3 redirects, each hop re-validated and kept on the site's host.
    response = await wordPressHttp('GET', target.toString(), {
      timeout: TIMEOUT_MS,
      maxContentLength: MAX_BYTES,
      responseType: 'text',
      transformResponse: (data) => data,
      validateStatus: () => true,
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; OditoContentCheck/1.0)', 'Cache-Control': 'no-cache', Pragma: 'no-cache' },
    }, { maxRedirects: 3, allowRedirect: (to) => to.hostname.toLowerCase() === siteHost });
  } catch (error) {
    if (error instanceof RenderedHtmlError) throw error;
    if (error instanceof SafeFetchError && error.code === SSRF_ERROR.CROSS_HOST) {
      throw new RenderedHtmlError('CROSS_SITE_REDIRECT', 'The page redirected to a different site.');
    }
    throw new RenderedHtmlError('FETCH_FAILED', `The public page could not be fetched (${error.code || error.message}).`);
  }

  if (response.status < 200 || response.status >= 300) {
    throw new RenderedHtmlError('BAD_STATUS', `The public page returned HTTP ${response.status}.`);
  }
  return { status: response.status, html: String(response.data || ''), headers: plainHeaders(response.headers) };
}

/** Response headers as a plain object with lower-case names (callers read e.g. headers['x-robots-tag']). */
function plainHeaders(headers) {
  const out = {};
  if (!headers) return out;
  const entries = typeof headers.toJSON === 'function' ? Object.entries(headers.toJSON()) : Object.entries(headers);
  for (const [name, value] of entries) {
    if (value == null) continue;
    out[String(name).toLowerCase()] = Array.isArray(value) ? value.join(', ') : String(value);
  }
  return out;
}

/** The H1 facts of a page's rendered HTML (same safe fetch). */
export async function fetchRenderedPage(pageUrl, options = {}) {
  const { status, html } = await fetchRenderedHtml(pageUrl, options);
  return { status, ...inspectHtml(html) };
}

export default { fetchRenderedPage, fetchRenderedHtml, inspectHtml, RenderedHtmlError };
