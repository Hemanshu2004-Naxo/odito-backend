import crypto from 'node:crypto';

/**
 * Signs Odito's requests to a paired WordPress site (HMAC-SHA256), instead of sending an Application Password.
 *
 * What is signed is the request WordPress DISPATCHES (WP_REST_Request: method, get_route(), query parameters, raw body),
 * not the raw address line, so the same signature is valid for both /wp-json/odito/v1/status and ?rest_route=/odito/v1/status,
 * and no path trick can make the plugin check one route and run another. The string to sign, joined with "\n":
 *
 *   ODITO-HMAC-SHA256-V1
 *   plugin id
 *   key id
 *   METHOD
 *   /odito/v1/seo/12               the route: a-z A-Z 0-9 _ - / only, one leading slash, no "//", no trailing slash
 *   context=edit&per_page=20       query sorted by name, RFC 3986 encoded; without rest_route; plain values, or lists
 *                                  written as name[]=a&name[]=b, which keep their order
 *   1766400000                     unix time in seconds
 *   32 hex characters              nonce, never used twice
 *   sha256 of the body in hex      of the exact bytes sent (of nothing for a request without a body)
 *
 * The HMAC key is the signing key's own text (not decoded). The PHP side of this contract is tested against the same
 * examples (signatureVectors.json).
 */
export const SIGNATURE_VERSION = 'ODITO-HMAC-SHA256-V1';
/** Set by the plugin on every answer to a signed request. A 401/403/404 without it did not come from the plugin. */
export const PLUGIN_MARKER_HEADER = 'x-odito-plugin';

const ROUTE = /^(?:\/[A-Za-z0-9_-]+)+$/;
const QUERY_NAME = /^([A-Za-z0-9_]{1,64})(\[\])?$/; // PHP would rename anything else ("a.b" becomes "a_b"), so it is never signed
const METHODS = new Set(['GET', 'POST', 'PUT', 'DELETE']);

export class SignatureInputError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SignatureInputError';
    this.code = 'UNSIGNABLE_REQUEST';
  }
}

export const sha256Hex = (value) => crypto.createHash('sha256').update(value ?? '').digest('hex');

/** RFC 3986, the same result as PHP's rawurlencode(). */
const encode = (value) => encodeURIComponent(value).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

/** @param {Array<[string, string]>} pairs */
export function canonicalQuery(pairs) {
  const values = new Map(); // name -> { list, items }
  for (const [name, value] of pairs) {
    const [, base, brackets] = QUERY_NAME.exec(name) || [];
    if (!base || base === 'rest_route' || base === '_method') throw new SignatureInputError(`The query parameter "${String(name).slice(0, 40)}" cannot be signed.`);
    const list = Boolean(brackets);
    const known = values.get(base);
    if (known && !(known.list && list)) throw new SignatureInputError(`The query parameter "${base}" is repeated.`);
    if (known) known.items.push(value);
    else values.set(base, { list, items: [value] });
  }
  // Names are plain ASCII, so this comparison is the same byte order PHP's ksort(SORT_STRING) uses.
  return [...values].sort(([a], [b]) => (a < b ? -1 : 1))
    .flatMap(([name, { list, items }]) => items.map((v) => `${encode(list ? `${name}[]` : name)}=${encode(v)}`)).join('&');
}

/** '/wp-json/odito/v1/seo/12?context=edit' -> { route: '/odito/v1/seo/12', pairs: [['context', 'edit']] } */
export function parseApiPath(path) {
  const text = String(path);
  const at = text.indexOf('?');
  const pathname = at === -1 ? text : text.slice(0, at);
  const route = pathname.startsWith('/wp-json/') ? pathname.slice('/wp-json'.length) : null;
  if (!route || !ROUTE.test(route)) throw new SignatureInputError('This WordPress address cannot be signed.');
  return { route, pairs: at === -1 ? [] : [...new URLSearchParams(text.slice(at + 1))] };
}

export function stringToSign({ pluginId, keyId, method, route, query, timestamp, nonce, bodySha256 }) {
  return [SIGNATURE_VERSION, pluginId, keyId, method, route, query, String(timestamp), nonce, bodySha256].join('\n');
}

export const hmacHex = (key, text) => crypto.createHmac('sha256', key).update(text).digest('hex');

/**
 * @param {{ pluginId: string, keyId: string, key: string, method: string, path: string, body?: Buffer|string|null, timestamp?: number, nonce?: string }} input
 *   path: the /wp-json/... path as every caller in Odito writes it; body: the exact bytes that will be sent
 * @returns {{ headers: Record<string, string>, route: string }}
 */
export function signRequest({ pluginId, keyId, key, method, path, body = null, timestamp = Math.floor(Date.now() / 1000), nonce = crypto.randomBytes(16).toString('hex') }) {
  const verb = String(method || '').toUpperCase();
  if (!METHODS.has(verb)) throw new SignatureInputError(`The method ${verb || '(none)'} cannot be signed.`);
  if (!key || !keyId || !pluginId) throw new SignatureInputError('A plugin id and a signing key are required.');
  const { route, pairs } = parseApiPath(path);
  const signature = hmacHex(key, stringToSign({ pluginId, keyId, method: verb, route, query: canonicalQuery(pairs), timestamp, nonce, bodySha256: sha256Hex(body) }));
  return {
    route,
    headers: {
      'X-Odito-Plugin-Id': pluginId,
      'X-Odito-Key-Id': keyId,
      'X-Odito-Timestamp': String(timestamp),
      'X-Odito-Nonce': nonce,
      'X-Odito-Signature': signature,
    },
  };
}

export default signRequest;
