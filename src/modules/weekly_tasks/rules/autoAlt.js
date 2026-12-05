/**
 * AUTO-ALT (design §1.1). Pure: (context) -> { candidates, notes }.
 *
 * Fires for open `images_missing_alt_text` findings of the latest crawl whose snapshot identifies a WordPress
 * media-library image: `wpAttachmentId` present, resourceKind wp_media (when recorded), served from the project's own
 * host (CDN / third-party images such as tracking pixels are excluded — the agent writer refuses them too), and NOT
 * decorative on its own evidence (mediaFix/altText.classifyImage). One task = up to 10 images, best pages first.
 * Suggestions only from text the site already published about the image (figcaption, link title/text).
 */
import { canApply } from '../service/sitePlatform.js';
import { classifyImage, suggestionsFromEvidence } from '../../external_integration/mediaFix/altText.js';
import { normalizeUrlKey } from './urlKey.js';
import { pageImpact } from './pageFieldRule.js';

export const CATALOG_ID = 'AUTO-ALT';
export const IMAGES_PER_TASK = 10;

const hostKey = (u) => { try { return new URL(u).hostname.toLowerCase().replace(/^www\./, ''); } catch { return null; } };

export function eligibleImage(snapshot, siteHost) {
  if (!snapshot || !Number.isInteger(Number(snapshot.wpAttachmentId)) || Number(snapshot.wpAttachmentId) <= 0) return false;
  if (snapshot.resourceKind && snapshot.resourceKind !== 'wp_media') return false;
  const src = snapshot.src || snapshot.imageUrl;
  if (!src || !siteHost || hostKey(src) !== siteHost) return false;
  if (snapshot.inNoscript) return false;
  return !classifyImage(snapshot).decorative;
}

export function autoAltRule(ctx) {
  const notes = [];
  if (!ctx.crawl?.used) return { candidates: [], notes }; // AUTO-TITLE already reports the stale crawl
  const siteHost = hostKey(ctx.project?.mainUrl);
  const covered = ctx.openAltChangeSrcs || new Set();
  const seen = new Set();
  const images = [];
  for (const issue of ctx.altIssues || []) {
    const s = issue.snapshot;
    if (!eligibleImage(s, siteHost)) continue;
    const src = s.src || s.imageUrl;
    const id = Number(s.wpAttachmentId);
    if (seen.has(id) || covered.has(src)) continue;
    seen.add(id);
    const pageKey = normalizeUrlKey(issue.pageUrl);
    const suggestion = suggestionsFromEvidence(s, null)[0] || null;
    images.push({ src, attachmentId: id, pageUrl: issue.pageUrl, pageKey, altState: s.altState || 'unknown', suggestion, impact: pageImpact(pageKey, ctx, 2) });
  }
  if (!images.length) return { candidates: [], notes };
  images.sort((a, b) => (b.impact - a.impact) || a.pageKey.localeCompare(b.pageKey) || a.attachmentId - b.attachmentId);
  const candidates = [];
  for (let i = 0; i < images.length; i += IMAGES_PER_TASK) {
    const batch = images.slice(i, i + IMAGES_PER_TASK);
    candidates.push({
      catalogId: CATALOG_ID,
      type: 'auto',
      dedupeKey: `${CATALOG_ID}:${batch.map((x) => x.attachmentId).sort((a, b) => a - b).join(',')}`,
      targets: batch.map((x) => ({ kind: 'image', url: x.src, refId: String(x.attachmentId), pageUrl: x.pageUrl })),
      impact: Math.max(...batch.map((x) => x.impact)),
      effort: 1,
      freshnessSource: 'crawl',
      manualFallback: !canApply(ctx, CATALOG_ID),
      suggestions: Object.fromEntries(batch.map((x) => [x.src, x.suggestion ? { value: x.suggestion.text, source: x.suggestion.source } : null])),
      evidence: {
        rule: CATALOG_ID,
        values: { field: 'image_alt', images: batch.map((x) => ({ src: x.src, attachmentId: x.attachmentId, pageUrl: x.pageUrl, altState: x.altState })) },
        sources: [{ source: 'site_audit', collection: 'seo_page_issues', at: ctx.crawl.at }],
      },
    });
  }
  return { candidates, notes };
}

export default autoAltRule;
