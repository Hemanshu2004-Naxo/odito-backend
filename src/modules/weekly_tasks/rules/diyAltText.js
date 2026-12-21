/**
 * DIY-ALT-TEXT. Pure: (context) -> { candidates, notes }.
 *
 * The do-it-yourself twin of AUTO-ALT: open `images_missing_alt_text` findings of the latest fresh crawl for images that
 * AUTO-ALT cannot write (no WordPress media-library id, e.g. a custom-built, Webflow or Shopify site, or a theme image).
 * Same safety filters as AUTO-ALT: served from the project's own host (CDN / third-party / tracking images are left
 * out), not inside <noscript>, and NOT decorative on its own evidence (mediaFix/altText.classifyImage). An image AUTO-ALT
 * can write never appears here, so the two tasks never ask for the same image.
 * One task = up to 10 images, best pages first. Suggestions only from text the site already published about the image.
 */
import { classifyImage, suggestionsFromEvidence } from '../../external_integration/mediaFix/altText.js';
import { eligibleImage as autoAltEligible } from './autoAlt.js';
import { normalizeUrlKey } from './urlKey.js';
import { pageImpact } from './pageFieldRule.js';

export const CATALOG_ID = 'DIY-ALT-TEXT';
export const IMAGES_PER_TASK = 10;

const hostKey = (u) => { try { return new URL(u).hostname.toLowerCase().replace(/^www\./, ''); } catch { return null; } };

/** An image the owner should describe by hand: on the site's own host, not decorative, and not one AUTO-ALT can write. */
export function diyEligibleImage(snapshot, siteHost) {
  if (!snapshot || autoAltEligible(snapshot, siteHost)) return false;
  const src = snapshot.src || snapshot.imageUrl;
  if (!src || !siteHost || hostKey(src) !== siteHost) return false;
  if (snapshot.inNoscript) return false;
  return !classifyImage(snapshot).decorative;
}

export function diyAltTextRule(ctx) {
  const notes = [];
  if (!ctx.crawl?.used) return { candidates: [], notes };
  const siteHost = hostKey(ctx.project?.mainUrl);
  const covered = ctx.openAltChangeSrcs || new Set();
  const seen = new Set();
  const images = [];
  for (const issue of ctx.altIssues || []) {
    const s = issue.snapshot;
    if (!diyEligibleImage(s, siteHost)) continue;
    const src = s.src || s.imageUrl;
    if (seen.has(src) || covered.has(src)) continue;
    seen.add(src);
    const pageKey = normalizeUrlKey(issue.pageUrl);
    const suggestion = suggestionsFromEvidence(s, null)[0] || null;
    images.push({ src, pageUrl: issue.pageUrl, pageKey: pageKey || '', altState: s.altState || 'unknown', suggestion, impact: pageImpact(pageKey, ctx, 2) });
  }
  if (!images.length) return { candidates: [], notes };
  images.sort((a, b) => (b.impact - a.impact) || a.pageKey.localeCompare(b.pageKey) || a.src.localeCompare(b.src));
  const candidates = [];
  for (let i = 0; i < images.length; i += IMAGES_PER_TASK) {
    const batch = images.slice(i, i + IMAGES_PER_TASK);
    candidates.push({
      catalogId: CATALOG_ID,
      type: 'diy',
      dedupeKey: `${CATALOG_ID}:${batch.map((x) => x.src).sort().join(',')}`,
      targets: batch.map((x) => ({ kind: 'image', url: x.src, pageUrl: x.pageUrl })),
      impact: Math.max(...batch.map((x) => x.impact)),
      effort: 2,
      freshnessSource: 'crawl',
      manualFallback: false,
      suggestions: Object.fromEntries(batch.map((x) => [x.src, x.suggestion ? { value: x.suggestion.text, source: x.suggestion.source } : null])),
      evidence: {
        rule: CATALOG_ID,
        values: { field: 'image_alt', images: batch.map((x) => ({ src: x.src, pageUrl: x.pageUrl, altState: x.altState })), imageCount: images.length },
        sources: [{ source: 'site_audit', collection: 'seo_page_issues', at: ctx.crawl.at }],
      },
    });
  }
  return { candidates, notes };
}

export default diyAltTextRule;
