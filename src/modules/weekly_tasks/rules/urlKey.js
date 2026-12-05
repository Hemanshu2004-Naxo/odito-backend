/**
 * Comparison key for page URLs across collections (seo_page_issues.page_url, seo_page_data.url, ranking_urls[].url):
 * lower-case host without "www.", path without a trailing slash, no query or fragment. A key, never a URL to publish.
 */
export function normalizeUrlKey(url) {
  if (typeof url !== 'string' || !url) return null;
  try {
    const u = new URL(url);
    const host = u.hostname.toLowerCase().replace(/^www\./, '');
    const path = u.pathname.replace(/\/+$/, '') || '/';
    return `${host}${path}`;
  } catch {
    return null;
  }
}

export default normalizeUrlKey;
