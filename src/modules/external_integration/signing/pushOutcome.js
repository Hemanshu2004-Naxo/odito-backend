import { SafeFetchError, SSRF_ERROR } from '../net/wordPressHttp.js';
import { PLUGIN_MARKER_HEADER } from './requestSignature.js';

/**
 * What happened to one signed request: did the plugin answer it and, if not, why not.
 *
 * reachedPlugin: true  - the plugin answered (its marker header is on the response), whatever the answer was
 *                false - the request certainly never reached it, so nothing was read or written
 *                null  - unknown (timeout, dropped connection, a server error or an unmarked success): a write may have landed
 *
 * BLOCKING_REASONS are the sites that would need the pull queue (Odito cannot get in, the site could still call out).
 */
export const PUSH_REASONS = Object.freeze({
  OK: 'ok',
  PLUGIN_ERROR: 'plugin_error',             // the plugin answered with an error of its own
  CLOCK_SKEW: 'clock_skew',                 // the plugin refused the timestamp
  UNKNOWN_KEY: 'unknown_key',               // the plugin does not hold the key this was signed with
  RECONNECT_REQUIRED: 'reconnect_required', // the WordPress admin who allowed fixes is gone or lost the permission
  BLOCKED: 'blocked',                       // 401/403/406/429/451... from a firewall or security plugin
  REST_DISABLED: 'rest_disabled',
  PLUGIN_MISSING: 'plugin_missing',         // WordPress answered "no such route"
  TIMEOUT: 'timeout',
  CONNECTION_REFUSED: 'connection_refused',
  CONNECTION_FAILED: 'connection_failed',   // DNS, unreachable, dropped
  SSL_ERROR: 'ssl_error',
  REDIRECTED: 'redirected',
  SERVER_ERROR: 'server_error',
  UNEXPECTED_RESPONSE: 'unexpected_response',
  URL_BLOCKED: 'url_blocked',               // refused by Odito's own address check; nothing was sent
  RATE_LIMITED: 'rate_limited',             // Odito's own limit; nothing was sent
});

export const BLOCKING_REASONS = Object.freeze([
  PUSH_REASONS.BLOCKED, PUSH_REASONS.REST_DISABLED, PUSH_REASONS.TIMEOUT, PUSH_REASONS.CONNECTION_REFUSED,
]);

const PLUGIN_CODES = Object.freeze({
  odito_timestamp_invalid: PUSH_REASONS.CLOCK_SKEW,
  odito_unknown_key: PUSH_REASONS.UNKNOWN_KEY,
  odito_reconnect_required: PUSH_REASONS.RECONNECT_REQUIRED,
  odito_unknown_plugin: PUSH_REASONS.RECONNECT_REQUIRED, // disconnected in WordPress, or connected to another project
});
const NOT_SENT = new Set(['ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH']);
const REST_OFF_CODES = /^(rest_disabled|rest_api_disabled|rest_login_required|rest_not_logged_in|rest_cannot_access|rest_forbidden_context)$/;

const codeOf = (data) => (typeof data?.code === 'string' && /^[a-z0-9_-]{1,64}$/i.test(data.code) ? data.code : null);
const headerOf = (headers, name) => (typeof headers?.get === 'function' ? headers.get(name) : headers?.[name]) ?? null;

export function outcomeOfError(error) {
  const out = (reason, reachedPlugin) => ({ ok: false, reason, reachedPlugin, status: null, code: null, skewSeconds: null });
  if (error instanceof SafeFetchError) return out(error.code === SSRF_ERROR.DNS_FAILED ? PUSH_REASONS.CONNECTION_FAILED : PUSH_REASONS.URL_BLOCKED, false);
  const code = error?.code;
  if (code === 'ECONNABORTED' || code === 'ETIMEDOUT' || code === 'ERR_CANCELED') return out(PUSH_REASONS.TIMEOUT, null);
  if (code === 'ECONNREFUSED') return out(PUSH_REASONS.CONNECTION_REFUSED, false);
  if (NOT_SENT.has(code)) return out(PUSH_REASONS.CONNECTION_FAILED, false);
  if (code === 'EPROTO' || /CERT|SSL|TLS/i.test(String(code || '')) || /ssl|certificate/i.test(error?.message || '')) return out(PUSH_REASONS.SSL_ERROR, false);
  return out(PUSH_REASONS.CONNECTION_FAILED, null); // reset or closed mid-way: it may have been processed
}

/** @param {{ status: number, headers?: object, data?: any }} response  @param {{ now?: number }} [options] now in ms */
export function outcomeOfResponse(response, { now = Date.now() } = {}) {
  const { status, data } = response;
  const code = codeOf(data);
  const out = (reason, reachedPlugin, extra = {}) => ({ ok: reason === PUSH_REASONS.OK, reason, reachedPlugin, status, code, skewSeconds: null, ...extra });

  if (headerOf(response.headers, PLUGIN_MARKER_HEADER)) {
    if (status >= 200 && status < 300) return out(PUSH_REASONS.OK, true);
    const reason = PLUGIN_CODES[code] || PUSH_REASONS.PLUGIN_ERROR;
    if (reason !== PUSH_REASONS.CLOCK_SKEW) return out(reason, true);
    const serverTime = Number(data?.data?.server_time);
    // Positive: the site's clock is ahead of Odito's.
    return out(reason, true, { skewSeconds: Number.isFinite(serverTime) && serverTime > 0 ? Math.round(serverTime - now / 1000) : null });
  }

  if (status === 404) return out(code === 'rest_no_route' ? PUSH_REASONS.PLUGIN_MISSING : PUSH_REASONS.REST_DISABLED, false);
  if ((status === 401 || status === 403) && code && REST_OFF_CODES.test(code)) return out(PUSH_REASONS.REST_DISABLED, false);
  if (status >= 300 && status < 400) return out(PUSH_REASONS.REDIRECTED, false);
  if (status >= 400 && status < 500) return out(PUSH_REASONS.BLOCKED, false);
  if (status >= 500) return out(PUSH_REASONS.SERVER_ERROR, null);
  return out(PUSH_REASONS.UNEXPECTED_RESPONSE, null); // e.g. a "checking your browser" page answered with 200
}

export default { PUSH_REASONS, BLOCKING_REASONS, outcomeOfError, outcomeOfResponse };
