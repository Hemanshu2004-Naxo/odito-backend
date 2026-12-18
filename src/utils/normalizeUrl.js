/**
 * Normalize a URL to a consistent cache key.
 *
 * Rules applied:
 *   - http:  → https:
 *   - Lowercase entire URL
 *   - Strip trailing slash
 *
 * Used by: HomepageAudit snapshot save, PageSpeedCache lookup, pre-audit linking.
 */
export function normalizeUrl(url) {
  if (!url || typeof url !== 'string') return '';
  let cleanUrl = url.trim().toLowerCase();
  cleanUrl = cleanUrl.replace(/^(https?:\/\/)/, '');
  cleanUrl = cleanUrl.replace(/^(www\.)/, '');
  cleanUrl = cleanUrl.replace(/\/$/, '');
  return cleanUrl;
}

/**
 * Website input as people type it -> a fetchable URL: trims, and adds https://
 * when no scheme was given ("naxonify.in" -> "https://naxonify.in",
 * "localhost:3000" -> "https://localhost:3000"). Anything that already has a
 * scheme (http:, https:, ftp:, javascript: ...) is returned trimmed but
 * otherwise unchanged, so protocol validation still rejects the non-http ones.
 * Non-strings pass through for the validator to reject.
 */
export function withDefaultScheme(value) {
  if (typeof value !== 'string') return value;
  const trimmed = value.trim();
  if (!trimmed) return trimmed;
  const hasScheme = /^[a-z][a-z0-9+.-]*:/i.test(trimmed) && !/^[^:/]+:\d+(\/|\?|#|$)/.test(trimmed);
  if (hasScheme) return trimmed;
  return `https://${trimmed.replace(/^\/+/, '')}`;
}
