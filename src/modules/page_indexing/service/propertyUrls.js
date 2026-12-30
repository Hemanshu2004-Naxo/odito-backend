import crypto from 'node:crypto';

const MAX_URL_LENGTH = 4096;

/**
 * The address exactly as Google would know it, or null when it is not a web address. Query strings and trailing slashes are kept:
 * Google treats those as different URLs. Only the #fragment goes, because it is never sent to a server.
 */
export function cleanUrl(raw, base) {
  const text = String(raw ?? '').trim();
  if (!text || text.length > MAX_URL_LENGTH) return null;
  let u;
  try { u = new URL(text, base); } catch { return null; }
  if (!/^https?:$/.test(u.protocol) || u.username || u.password) return null;
  u.hash = '';
  return u.href.length > MAX_URL_LENGTH ? null : u.href;
}

/** Is this (cleaned) URL inside the property? "https://example.com/blog/" = that prefix; "sc-domain:example.com" = the domain, its subdomains, http and https. */
export function inProperty(url, siteUrl) {
  if (siteUrl.startsWith('sc-domain:')) {
    const domain = siteUrl.slice('sc-domain:'.length).toLowerCase();
    const host = new URL(url).hostname;
    return !!domain && (host === domain || host.endsWith(`.${domain}`));
  }
  const prefix = cleanUrl(siteUrl);
  return !!prefix && url.startsWith(prefix);
}

export const urlHash = (url) => crypto.createHash('sha256').update(url).digest('hex');

/** Where to look for robots.txt and the usual sitemap addresses. */
export function originOf(siteUrl, projectUrl) {
  if (!siteUrl.startsWith('sc-domain:')) return new URL(siteUrl).origin;
  const main = cleanUrl(projectUrl);
  if (main && inProperty(main, siteUrl)) return new URL(main).origin;
  return `https://${siteUrl.slice('sc-domain:'.length)}`;
}
