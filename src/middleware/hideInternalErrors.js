/**
 * Keeps internal details out of error responses in production.
 *
 * Many handlers answer a failure with the raw `error.message`. For a 5xx that can name files, hosts, database keys or code.
 * This wraps res.json for 5xx answers only: `stack` is dropped, and a text that looks internal is replaced by a general one.
 * Messages written for the user, error codes and every 2xx-4xx answer stay exactly as they are.
 * The original text goes to the server log.
 */
export const GENERIC_ERROR = 'Something went wrong. Please try again later.';

const INTERNAL = new RegExp([
  '[a-z]:\\\\', '/(?:home|root|var|usr|opt|etc|tmp|srv|app|node_modules)/', 'node_modules', '\\bat .+:\\d+:\\d+',  // paths, stack lines
  'mongo(?:db|ose|server)?(?:\\+srv)?://', 'mongo(?:server|network)error', 'E11000', 'Cast to \\w+ failed', 'validation failed:', 'buffering timed out',
  '\\bE(?:CONNREFUSED|CONNRESET|NOTFOUND|TIMEDOUT|NOENT|ACCES|PERM|AI_AGAIN|PIPE)\\b', 'getaddrinfo',
  '\\b\\d{1,3}(?:\\.\\d{1,3}){3}\\b', 'localhost:\\d+',
  'Cannot (?:read|set|destructure) propert', 'is not (?:a function|defined|iterable|a constructor)', 'Unexpected (?:token|end of)',
  'Cannot find (?:module|package)', 'environment variable', '[A-Z0-9]+_(?:KEY|SECRET|TOKEN|URI)\\b',
].join('|'), 'i');

export const looksInternal = (text) => INTERNAL.test(text);

const FIELDS = new Set(['message', 'error', 'details', 'detail', 'reason', 'cause', 'errorMessage']);

function clean(value, key, depth = 0) {
  if (typeof value === 'string') return FIELDS.has(key) && looksInternal(value) ? GENERIC_ERROR : value;
  if (!value || typeof value !== 'object' || depth > 4) return value;
  if (Array.isArray(value)) return value.map((item) => clean(item, key, depth + 1));
  if (Object.getPrototypeOf(value) !== Object.prototype) return value;
  return Object.fromEntries(Object.entries(value).filter(([k]) => k !== 'stack').map(([k, v]) => [k, clean(v, k, depth + 1)]));
}

export default function hideInternalErrors(req, res, next) {
  if (process.env.NODE_ENV !== 'production') return next();
  const json = res.json.bind(res);
  res.json = (body) => {
    if (res.statusCode < 500) return json(body);
    const safe = clean(body, '');
    if (JSON.stringify(safe) !== JSON.stringify(body)) {
      console.error(`[INTERNAL_ERROR] ${req.method} ${req.baseUrl}${req.path} ${res.statusCode}:`, body?.message, body?.error);
    }
    return json(safe);
  };
  return next();
}
