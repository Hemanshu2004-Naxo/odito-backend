/**
 * Which platform a project's website is built on, decided from evidence Odito already has: no network call.
 *
 *   1. A working connection is the strongest signal (a tested Wix connection -> wix; a WordPress connection -> wordpress).
 *   2. The site's address (*.wixsite.com, *.wixstudio.io, *.editorx.io -> wix; *.wordpress.com -> wordpress).
 *   3. The newest crawl of the site: its <meta name="generator"> ("Wix.com Website Builder", "WordPress 6.x") and the
 *      crawler's own `cms` guess.
 *
 * The answer drives which connection Odito offers ("Connect Wix" vs "Connect WordPress") and where an approved change
 * can be applied. 'unknown' means no evidence: the UI then offers both.
 */
import mongoose from 'mongoose';

export const PLATFORMS = Object.freeze(['wix', 'wordpress', 'shopify', 'squarespace', 'webflow', 'unknown']);

const WIX_HOSTS = /(^|\.)(wixsite\.com|wixstudio\.io|wixstudio\.com|editorx\.io)$/i;
const WP_HOSTS = /(^|\.)wordpress\.com$/i;

function fromGenerator(text) {
  const g = String(text || '').toLowerCase();
  if (!g) return null;
  if (g.includes('wix.com') || /\bwix\b/.test(g)) return 'wix';
  if (g.includes('wordpress')) return 'wordpress';
  if (g.includes('shopify')) return 'shopify';
  if (g.includes('squarespace')) return 'squarespace';
  if (g.includes('webflow')) return 'webflow';
  return null;
}

const hostOf = (url) => { try { return new URL(url).hostname.toLowerCase(); } catch { return null; } };

/**
 * Pure: the platform and the reason for it.
 * @param {{ wixConnected?: boolean, wordpressConnected?: boolean, mainUrl?: string|null, generators?: string[], cms?: string|null }} e
 * @returns {{ platform: string, source: 'connection'|'address'|'crawl'|'none', evidence: string|null }}
 */
export function classifyPlatform({ wixConnected = false, wordpressConnected = false, mainUrl = null, generators = [], cms = null } = {}) {
  if (wixConnected) return { platform: 'wix', source: 'connection', evidence: 'Wix is connected to this project.' };
  if (wordpressConnected) return { platform: 'wordpress', source: 'connection', evidence: 'WordPress is connected to this project.' };
  const host = hostOf(mainUrl);
  if (host && WIX_HOSTS.test(host)) return { platform: 'wix', source: 'address', evidence: `The site address (${host}) is a Wix address.` };
  if (host && WP_HOSTS.test(host)) return { platform: 'wordpress', source: 'address', evidence: `The site address (${host}) is a WordPress.com address.` };
  for (const g of generators || []) {
    const p = fromGenerator(g);
    if (p) return { platform: p, source: 'crawl', evidence: `The site's pages say they were made with "${String(g).slice(0, 60)}".` };
  }
  const c = String(cms || '').toLowerCase();
  if (PLATFORMS.includes(c) && c !== 'unknown') return { platform: c, source: 'crawl', evidence: `Odito's crawl detected ${c}.` };
  return { platform: 'unknown', source: 'none', evidence: null };
}

/** The newest crawled page's generator meta + cms guess (projection only; never the HTML). */
async function defaultLoadCrawlSignals(projectId) {
  if (!mongoose.isValidObjectId(projectId) || !mongoose.connection?.db) return { generators: [], cms: null };
  const doc = await mongoose.connection.db.collection('seo_page_data').findOne(
    { projectId: new mongoose.Types.ObjectId(String(projectId)) },
    { sort: { _id: -1 }, projection: { 'meta_tags.generator': 1, cms: 1 } },
  );
  const g = doc?.meta_tags?.generator;
  return { generators: Array.isArray(g) ? g.map(String) : g ? [String(g)] : [], cms: typeof doc?.cms === 'string' ? doc.cms : null };
}

/** Async: classifyPlatform with the crawl signals loaded (a failed read only drops that signal). */
export async function detectSitePlatform({ projectId, mainUrl, wixConnected, wordpressConnected, loadCrawlSignals = defaultLoadCrawlSignals }) {
  const quick = classifyPlatform({ wixConnected, wordpressConnected, mainUrl });
  if (quick.platform !== 'unknown') return quick;
  let crawl = { generators: [], cms: null };
  try { crawl = await loadCrawlSignals(projectId); } catch { /* no crawl signal */ }
  return classifyPlatform({ mainUrl, ...crawl });
}

export default { classifyPlatform, detectSitePlatform, PLATFORMS };
