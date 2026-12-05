/**
 * DIY-RANK-DROP (design §1.2). Pure: (context) -> { candidates, notes }.
 *
 * Tracked keywords (desktop) whose current rank is at least 3 places worse than about a week ago, where the rank is a
 * real observation: desktop scan status success | partial_success, rank_stale not true, and the last successful scan
 * within the freshness limit (default 8 days). Keywords with no recorded scan state (legacy) are skipped. A keyword
 * that fell out of the range checked is NOT treated as a drop (depth may have been reduced, see the 40101 step-down).
 * The ranking page must be known. One task per keyword.
 */
import { normalizeUrlKey } from './urlKey.js';

export const CATALOG_ID = 'DIY-RANK-DROP';
export const MIN_DROP = 3;

export function diyRankDropRule(ctx) {
  const notes = [];
  if (!ctx.rankings?.keywords?.length) return { candidates: [], notes };
  const maxAge = ctx.config?.freshness?.ranksDays ?? 8;
  const candidates = [];
  let stale = 0;
  for (const kw of ctx.rankings.keywords) {
    const scan = kw.desktopScan;
    if (!scan || !['success', 'partial_success'].includes(scan.status) || scan.rankStale === true) continue;
    const at = scan.lastSuccessfulScanAt ? new Date(scan.lastSuccessfulScanAt) : null;
    if (!at || (ctx.now - at) / 86400000 > maxAge) { stale += 1; continue; }
    const now = kw.currentRank;
    const before = kw.prevWeekRank;
    if (!Number.isInteger(now) || !Number.isInteger(before) || now - before < MIN_DROP) continue;
    const url = kw.rankingUrl;
    if (!url) continue;
    const key = normalizeUrlKey(url);
    candidates.push({
      catalogId: CATALOG_ID,
      type: 'diy',
      dedupeKey: `${CATALOG_ID}:${kw.keyword.toLowerCase()}`,
      targets: [{ kind: 'keyword', keyword: kw.keyword, url }],
      impact: before <= 10 ? 5 : 4,
      effort: 3,
      freshnessSource: 'ranks',
      manualFallback: false,
      suggestions: null,
      evidence: {
        rule: CATALOG_ID,
        values: { keyword: kw.keyword, currentRank: now, weekAgoRank: before, drop: now - before, rankingUrl: url, pageKey: key, checkedAt: at.toISOString(), device: 'desktop' },
        sources: [{ source: 'rank_tracker', collection: 'seo_rankings_current', at }],
      },
    });
  }
  if (stale && !candidates.length) notes.push({ code: 'RANKS_STALE', text: `Not checked: ranking drops for ${stale} keyword${stale > 1 ? 's' : ''} — their last successful scan is older than ${maxAge} days.` });
  return { candidates, notes };
}

export default diyRankDropRule;
