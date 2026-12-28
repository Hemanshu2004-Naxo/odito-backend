/**
 * Site host and page URL identity, shared by the WordPress plugin pairing check and the plugin's issue lookups.
 *
 * normalizeSiteHost(): "is this the same website?" Lowercase, punycode for IDN names (the WHATWG URL parser does that), no
 * trailing dot, no leading "www.", and protocol, port, path, query and fragment ignored. Any other sub-domain difference
 * (blog.example.com vs example.com) is a different site.
 *
 * pageUrlKey(): "is this the same page?" Built on websiteExtractionService.normalizeUrl() (the normaliser
 * urlVerificationService.normalizeForComparison() uses), plus what that one does not do: "www." is stripped and a trailing
 * slash is removed even when a query string follows. The query string itself is kept as is (two queries are two pages).
 */
import { normalizeUrl } from '../services/website/websiteExtractionService.js';

const HTTP_PROTOCOLS = new Set(['http:', 'https:']);

function parseHttpUrl(input) {
  if (typeof input !== 'string') return null;
  let s = input.trim();
  if (!s) return null;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) s = `https://${s}`;
  let url;
  try { url = new URL(s); } catch { return null; }
  return HTTP_PROTOCOLS.has(url.protocol) ? url : null;
}

/** A URL or a bare host name -> its site host ("https://WWW.Example.com:8080/x/" -> "example.com"), or null. */
export function normalizeSiteHost(input) {
  const url = parseHttpUrl(input);
  if (!url) return null;
  let host = url.hostname.toLowerCase().replace(/\.+$/, '');
  if (host.startsWith('www.')) host = host.slice(4);
  return host || null;
}

/** True when both are parseable and are the same site (www and non-www count as the same). */
export function isSameSiteHost(a, b) {
  const x = normalizeSiteHost(a);
  return x !== null && x === normalizeSiteHost(b);
}

function pageParts(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const url = parseHttpUrl(normalizeUrl(raw.trim().split('#')[0]));
  if (!url || url.username || url.password) return null;
  const host = normalizeSiteHost(url.hostname);
  if (!host) return null;
  let path = url.pathname.replace(/\/{2,}/g, '/');
  if (path.length > 1) path = path.replace(/\/+$/, '');
  if (path === '/') path = '';
  return { host, port: url.port ? `:${url.port}` : '', path, search: url.search };
}

/** Page identity: "http://www.Example.com/about/?a=1#x" and "https://example.com/about?a=1" -> "example.com/about?a=1". */
export function pageUrlKey(raw) {
  const p = pageParts(raw);
  return p ? `${p.host}${p.port}${p.path}${p.search}` : null;
}

/**
 * The spellings a crawled page_url can have for one page: http/https x www/non-www x with/without trailing slash. Used as a
 * `page_url: { $in }` filter so the lookup still uses the index; callers then keep only rows whose pageUrlKey() matches.
 */
export function pageUrlVariants(raw) {
  const p = pageParts(raw);
  if (!p) return [];
  const paths = p.path ? [p.path, `${p.path}/`] : ['', '/'];
  const out = new Set();
  for (const scheme of ['https', 'http']) {
    for (const host of [p.host, `www.${p.host}`]) {
      for (const path of paths) out.add(`${scheme}://${host}${p.port}${path}${p.search}`);
    }
  }
  return [...out];
}

export default { normalizeSiteHost, isSameSiteHost, pageUrlKey, pageUrlVariants };
