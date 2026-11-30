/**
 * wordPressHttp — the ONLY way Odito's Node code talks to a customer's WordPress site.
 *
 * Every request, and every redirect hop, goes through the same checks as the investigation engine's
 * SSRF guard (ai-investigation/net/ssrfGuard.js, reused here, not re-implemented):
 *   - http/https only, no credentials in the URL, ports 80/443 only;
 *   - the host name is resolved ONCE here and every answer must be a public unicast address
 *     (private, loopback, link-local, multicast, unique-local, cloud-metadata, IPv4-mapped IPv6... are refused);
 *   - the socket is then pinned to that address (per-request agent with a fixed `lookup`), so a second DNS
 *     answer cannot point the connection somewhere else (DNS rebinding);
 *   - axios never follows a redirect itself (maxRedirects: 0, proxy: false). A caller that wants redirects
 *     followed asks for them; each hop is validated again and must pass the caller's `allowRedirect` check,
 *     and an Authorization header is never carried to a different origin.
 * A request whose target fails validation is never sent, so the Application Password never leaves for it.
 *
 * Dev-only escape hatch: WORDPRESS_ALLOW_PRIVATE_HOSTS=true lets a developer connect to a local WordPress
 * (private/loopback addresses, local host names, custom ports). It is ignored whenever NODE_ENV is
 * "production". DNS pinning and the manual, re-validated redirect handling still apply.
 *
 * Callers keep using axios semantics (same config, same response/error shapes), so the existing error
 * classification in wordPressService keeps working; a refused target throws ssrfGuard's SafeFetchError.
 */

import dns from 'node:dns/promises';
import net from 'node:net';
import http from 'node:http';
import https from 'node:https';
import axios from 'axios';
import { resolveSafeTarget, SafeFetchError, SSRF_ERROR } from '../../ai-investigation/net/ssrfGuard.js';

export { SafeFetchError, SSRF_ERROR };

export const PRIVATE_HOSTS_ENV = 'WORDPRESS_ALLOW_PRIVATE_HOSTS';

/** True only outside production, and only when the developer explicitly turned the escape hatch on. */
export function privateHostsAllowed(env = process.env) {
  return env.NODE_ENV !== 'production' && String(env[PRIVATE_HOSTS_ENV] || '').trim().toLowerCase() === 'true';
}

const defaultResolver = (host, options) => dns.lookup(host, options);
let resolver = defaultResolver;

/** Tests only: replace DNS resolution (no real lookups in tests). Returns a function that restores the previous resolver. */
export function __setResolverForTests(fn) {
  const previous = resolver;
  resolver = fn || defaultResolver;
  return () => { resolver = previous; };
}

/**
 * Validates a WordPress URL and resolves it to the ONE address the connection will be pinned to.
 * @returns {Promise<{ url: URL, address: string, family: 4|6 }>}
 */
export async function resolveWordPressTarget(raw) {
  if (!privateHostsAllowed()) return resolveSafeTarget(raw, { resolver });

  // Dev escape hatch: same shape checks, no address/port/host-name restrictions.
  let url;
  try { url = new URL(String(raw)); } catch { throw new SafeFetchError(SSRF_ERROR.INVALID_URL, 'The URL is not valid.'); }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new SafeFetchError(SSRF_ERROR.BLOCKED_SCHEME, 'Only http(s) URLs are allowed.');
  if (url.username || url.password) throw new SafeFetchError(SSRF_ERROR.BLOCKED_CREDENTIALS, 'URLs with embedded credentials are not allowed.');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (net.isIP(host)) return { url, address: host, family: net.isIP(host) };
  let records;
  try {
    records = await resolver(host, { all: true, verbatim: true });
  } catch (error) {
    throw new SafeFetchError(SSRF_ERROR.DNS_FAILED, `The host could not be resolved (${error.code || error.message}).`);
  }
  if (!Array.isArray(records) || records.length === 0) throw new SafeFetchError(SSRF_ERROR.DNS_FAILED, 'The host did not resolve.');
  return { url, address: records[0].address, family: records[0].family };
}

/** A `lookup` that always answers with the validated address, whatever name it is asked for. */
export function pinnedLookup(address, family) {
  return (_hostname, options, callback) => {
    const cb = typeof options === 'function' ? options : callback;
    const opts = typeof options === 'function' ? {} : (options || {});
    if (opts.all) cb(null, [{ address, family }]);
    else cb(null, address, family);
  };
}

function agentConfig(target) {
  const options = { keepAlive: false, lookup: pinnedLookup(target.address, target.family) };
  return target.url.protocol === 'https:'
    ? { httpsAgent: new https.Agent(options), httpAgent: undefined }
    : { httpAgent: new http.Agent(options), httpsAgent: undefined };
}

function withoutAuthorization(headers) {
  if (!headers) return headers;
  const out = { ...headers };
  for (const key of Object.keys(out)) if (key.toLowerCase() === 'authorization') delete out[key];
  return out;
}

/**
 * One SSRF-guarded request with axios semantics.
 *
 * @param {'GET'|'HEAD'|'POST'|'PUT'|'PATCH'|'DELETE'} method
 * @param {string} rawUrl
 * @param {object} [config]   axios config (headers, data, timeout, validateStatus, responseType...). Any
 *                            maxRedirects / beforeRedirect / proxy / agents in it are ignored.
 * @param {{ maxRedirects?: number, allowRedirect?: (to: URL, from: URL) => boolean, viaRequest?: boolean }} [options]
 *   maxRedirects: how many redirects to follow (default 0 = never). Each hop is re-validated.
 *   allowRedirect: extra policy per hop (e.g. same site only); returning false throws CROSS_HOST.
 *   viaRequest: send through axios.request() for every method (what wpRequest always did), instead of
 *     axios.get()/axios.head() for GET/HEAD. Purely which axios entry point is used; the guard is identical.
 * @returns {Promise<import('axios').AxiosResponse>}
 */
export async function wordPressHttp(method, rawUrl, config = {}, { maxRedirects = 0, allowRedirect = null, viaRequest = false } = {}) {
  const verb = String(method || 'GET').toUpperCase();
  const firstOrigin = (() => { try { return new URL(String(rawUrl)).origin; } catch { return null; } })();
  const { maxRedirects: _m, beforeRedirect: _b, proxy: _p, httpAgent: _ha, httpsAgent: _hsa, ...callerConfig } = config;
  let current = String(rawUrl);

  for (let hop = 0; ; hop += 1) {
    const target = await resolveWordPressTarget(current);
    const headers = target.url.origin === firstOrigin ? callerConfig.headers : withoutAuthorization(callerConfig.headers);
    const requestConfig = {
      ...callerConfig,
      ...(headers ? { headers } : {}),
      ...agentConfig(target),
      proxy: false,
      maxRedirects: 0,
      // Redirects are handled here, so the hop's own status must reach us when we are following them.
      ...(maxRedirects > 0 ? { validateStatus: () => true } : {}),
    };

    let response;
    if (verb === 'GET' && !viaRequest) response = await axios.get(current, requestConfig);
    else if (verb === 'HEAD' && !viaRequest) response = await axios.head(current, requestConfig);
    else response = await axios.request({ ...requestConfig, method: verb, url: current });

    const location = response?.headers?.location;
    const isRedirect = response && response.status >= 300 && response.status < 400 && location;
    if (!isRedirect || hop >= maxRedirects) return response;

    let next;
    try { next = new URL(location, current); } catch { throw new SafeFetchError(SSRF_ERROR.INVALID_URL, 'The redirect target is not a valid URL.'); }
    if (allowRedirect && !allowRedirect(next, target.url)) {
      throw new SafeFetchError(SSRF_ERROR.CROSS_HOST, 'The site redirected to a different host.', { to: next.origin });
    }
    current = next.toString();
  }
}

export default { wordPressHttp, resolveWordPressTarget, privateHostsAllowed, pinnedLookup, PRIVATE_HOSTS_ENV, SafeFetchError, SSRF_ERROR };
