/**
 * DIY-GBP-POST (design §1.2). Pure: (context) -> { candidates, notes }.
 *
 * Fires when the project has an active Business Profile connection with a location, the stored posts were synced
 * recently enough (freshness limit, default 3 days) and no LIVE post was created in the last 7 days. Stale or missing
 * sync data means "not checked" — never "you have not posted".
 */
export const CATALOG_ID = 'DIY-GBP-POST';
export const WINDOW_DAYS = 7;
const DAY = 24 * 60 * 60 * 1000;

export function diyGbpPostRule(ctx) {
  const notes = [];
  const gbp = ctx.gbp;
  if (!gbp?.connected) return { candidates: [], notes };
  if (!ctx.gbpPostsFresh?.used) {
    notes.push({
      code: 'GBP_POSTS_STALE',
      text: ctx.gbpPostsFresh?.at
        ? `Not checked: Business Profile posts — they were last synced ${ctx.gbpPostsFresh.ageDays} days ago. Open Business Profile → Posts and sync.`
        : 'Not checked: Business Profile posts have never been synced.',
    });
    return { candidates: [], notes };
  }
  const since = new Date(ctx.now.getTime() - WINDOW_DAYS * DAY);
  const last = gbp.lastLivePostAt ? new Date(gbp.lastLivePostAt) : null;
  if (last && last >= since) return { candidates: [], notes };
  const daysSince = last ? Math.floor((ctx.now.getTime() - last.getTime()) / DAY) : null;
  return {
    candidates: [{
      catalogId: CATALOG_ID,
      type: 'diy',
      dedupeKey: `${CATALOG_ID}:${gbp.locationId || 'location'}`,
      targets: [{ kind: 'gbp_location', refId: gbp.locationId || null }],
      impact: 3,
      effort: 2,
      freshnessSource: 'gbpPosts',
      manualFallback: false,
      suggestions: null,
      evidence: {
        rule: CATALOG_ID,
        values: { lastLivePostAt: last ? last.toISOString() : null, daysSinceLastPost: daysSince, livePostsStored: gbp.livePostCount ?? 0, windowDays: WINDOW_DAYS },
        sources: [{ source: 'business_profile', collection: 'business_profile_posts', at: ctx.gbpPostsFresh.at }],
      },
    }],
    notes,
  };
}

export default diyGbpPostRule;
