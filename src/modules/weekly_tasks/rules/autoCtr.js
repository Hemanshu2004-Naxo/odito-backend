/**
 * AUTO-CTR (design §1.1). Pure: (context) -> { candidates, notes }.
 *
 * Search Console page rows (newest fetch per page, on the project's own host): impressions ≥ 200, average position
 * ≤ 10, and CTR below half of the expected CTR for that position (fixed table below — an industry-style curve, used
 * only as a threshold, never shown as a promise). Runs only when Search Console data is fresh (default ≤ 7 days).
 * The fix is a new title and/or meta description for the page (owner writes them in Step 2A; Claude drafts in 2B).
 */
import { canApply } from '../service/sitePlatform.js';
import { normalizeUrlKey } from './urlKey.js';
import { isPageUrl, pageImpact } from './pageFieldRule.js';

export const CATALOG_ID = 'AUTO-CTR';
export const MIN_IMPRESSIONS = 200;
export const MAX_POSITION = 10;
/** Expected organic CTR by rounded position 1..10. Threshold only (CTR < 0.5 × expected). */
export const EXPECTED_CTR = Object.freeze([0.28, 0.15, 0.1, 0.07, 0.05, 0.04, 0.03, 0.025, 0.02, 0.018]);

export function expectedCtr(position) {
  const p = Math.min(10, Math.max(1, Math.round(position)));
  return EXPECTED_CTR[p - 1];
}

const hostKey = (u) => { try { return new URL(u).hostname.toLowerCase().replace(/^www\./, ''); } catch { return null; } };

export function autoCtrRule(ctx) {
  const notes = [];
  const sc = ctx.searchConsole;
  if (!sc?.connected) return { candidates: [], notes };
  if (!ctx.scFresh?.used) {
    notes.push({ code: 'SC_STALE', text: ctx.scFresh?.at ? `Not checked: click-through rates — Search Console data is ${ctx.scFresh.ageDays} days old. Open Search Console in Odito to sync it.` : 'Not checked: click-through rates — Search Console has not been synced yet.' });
    return { candidates: [], notes };
  }
  const siteHost = hostKey(ctx.project?.mainUrl);
  const covered = new Set([...(ctx.openTitleChangeUrls || []), ...(ctx.openMetaChangeUrls || [])]);
  const candidates = [];
  for (const row of sc.pages || []) {
    if (!row.pageUrl || hostKey(row.pageUrl) !== siteHost || !isPageUrl(row.pageUrl)) continue;
    const key = normalizeUrlKey(row.pageUrl);
    if (covered.has(key)) continue;
    if (!(row.impressions >= MIN_IMPRESSIONS) || !(row.position > 0 && row.position <= MAX_POSITION)) continue;
    const exp = expectedCtr(row.position);
    if (!(row.ctr < exp * 0.5)) continue;
    candidates.push({
      catalogId: CATALOG_ID,
      type: 'auto',
      dedupeKey: `${CATALOG_ID}:${key}`,
      targets: [{ kind: 'page', url: row.pageUrl }],
      impact: Math.min(5, pageImpact(key, ctx, 4)),
      effort: 1,
      freshnessSource: 'searchConsole',
      manualFallback: !canApply(ctx, CATALOG_ID),
      suggestions: null,
      evidence: {
        rule: CATALOG_ID,
        values: {
          pageUrl: row.pageUrl, impressions: row.impressions, clicks: row.clicks ?? null,
          ctr: Math.round(row.ctr * 10000) / 10000, position: Math.round(row.position * 10) / 10, expectedCtr: exp,
          periodStart: row.periodStart ?? null, periodEnd: row.periodEnd ?? null,
          currentTitle: ctx.pages?.get(key)?.title ?? null, currentMeta: ctx.pages?.get(key)?.metaDescription ?? null,
        },
        sources: [{ source: 'search_console', collection: 'search_console_data', at: ctx.scFresh.at }],
      },
    });
  }
  return { candidates, notes };
}

export default autoCtrRule;
