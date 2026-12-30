import zlib from 'node:zlib';
import { safeFetch } from '../../../utils/ssrfGuard.js';
import { cleanUrl } from './propertyUrls.js';

const MAX_BYTES = 50 * 1024 * 1024; // the sitemap protocol's own limit for one file
const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const unescapeXml = (s) => s.replace(/&(?:#x([0-9a-f]{1,6})|#(\d{1,7})|(amp|lt|gt|quot|apos));/gi, (m, hex, dec, name) => {
  if (name) return ENTITIES[name.toLowerCase()];
  const n = hex ? Number.parseInt(hex, 16) : Number(dec);
  return n <= 0x10ffff ? String.fromCodePoint(n) : m;
});

/** @returns {{ index: boolean, urls: string[] }|null} null = not a sitemap. <image:loc> and <video:...> are not pages and do not match. */
export function parseSitemap(xml) {
  const index = /<sitemapindex[\s>]/i.test(xml);
  if (!index && !/<urlset[\s>]/i.test(xml)) return null;
  const urls = [];
  for (const [, inner] of xml.matchAll(/<loc(?:\s[^>]*)?>([^<]*(?:<!\[CDATA\[[^\]]*\]\]>)?[^<]*)<\/loc>/gi)) {
    const text = inner.replace(/<!\[CDATA\[([^\]]*)\]\]>/, '$1').trim();
    if (text) urls.push(unescapeXml(text));
  }
  return { index, urls };
}

const toText = (body) => {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(String(body ?? ''));
  return (buf[0] === 0x1f && buf[1] === 0x8b ? zlib.gunzipSync(buf, { maxOutputLength: MAX_BYTES }) : buf).toString('utf8');
};

/**
 * Follows the sitemaps submitted in Search Console, those named in robots.txt and the usual addresses, including sitemap indexes.
 * @returns {Promise<{ urls: Set<string>, read: number, failed: string[] }>}
 */
export async function collectSitemapUrls({ origin, submitted = [], maxSitemaps, maxUrls, fetchImpl = safeFetch, shouldStop = () => false }) {
  const get = async (url) => {
    const res = await fetchImpl(url, { binary: true, maxBytes: MAX_BYTES, timeoutMs: 30_000 });
    if (res.status !== 200) throw new Error(`HTTP ${res.status}`);
    return toText(res.body);
  };
  let named = [];
  try {
    named = [...(await get(`${origin}/robots.txt`)).matchAll(/^\s*sitemap\s*:\s*(\S+)/gim)].map((m) => m[1]);
  } catch { /* no robots.txt: the other addresses are still tried */ }
  const guesses = ['/sitemap.xml', '/sitemap_index.xml', '/wp-sitemap.xml'].map((p) => origin + p);
  const expected = new Set([...submitted, ...named].map((u) => cleanUrl(u, origin)).filter(Boolean));
  const queue = [...expected, ...guesses.filter((g) => !expected.has(g))];
  const seen = new Set(queue);
  const urls = new Set();
  const failed = [];
  let read = 0;
  for (let i = 0; i < queue.length && i < maxSitemaps && urls.size < maxUrls && !shouldStop(); i += 1) {
    const address = queue[i];
    try {
      const parsed = parseSitemap(await get(address));
      if (!parsed) throw new Error('not a sitemap');
      read += 1;
      for (const loc of parsed.urls) {
        if (!parsed.index) { urls.add(loc); continue; }
        const child = cleanUrl(loc, address);
        if (child && !seen.has(child)) { seen.add(child); expected.add(child); queue.push(child); }
      }
    } catch (error) {
      if (expected.has(address)) failed.push(`${address} (${String(error?.message).slice(0, 80)})`);
    }
  }
  return { urls, read, failed };
}
