/**
 * DIY-REVIEW-REPLY (design §1.2). Pure: (context) -> { candidates, notes }.
 *
 * Reviews of the connected Business Profile location that are not deleted, have no reply, and were written in the
 * last 90 days; the task covers up to 10 (oldest first, so nothing waits forever). Needs reviews synced recently
 * (default ≤ 3 days). Evidence holds Odito review ids, stars and dates only — never review text or reviewer names.
 */
export const CATALOG_ID = 'DIY-REVIEW-REPLY';
export const MAX_REVIEWS = 10;
export const WINDOW_DAYS = 90;

export function diyReviewReplyRule(ctx) {
  const notes = [];
  const gbp = ctx.gbp;
  if (!gbp?.connected) return { candidates: [], notes };
  if (!ctx.reviewsFresh?.used) {
    notes.push({
      code: 'GBP_REVIEWS_STALE',
      text: ctx.reviewsFresh?.at
        ? `Not checked: review replies — reviews were last synced ${ctx.reviewsFresh.ageDays} days ago. Open Business Profile → Reviews and sync.`
        : 'Not checked: review replies — reviews have never been synced.',
    });
    return { candidates: [], notes };
  }
  const list = (ctx.unrepliedReviews || []).slice(0, MAX_REVIEWS);
  if (!list.length) return { candidates: [], notes };
  const low = list.filter((r) => r.stars && r.stars <= 2).length;
  return {
    candidates: [{
      catalogId: CATALOG_ID,
      type: 'diy',
      dedupeKey: `${CATALOG_ID}:${gbp.locationId || 'location'}`,
      targets: list.map((r) => ({ kind: 'review', refId: r.id })),
      impact: low ? 4 : 3,
      effort: 1,
      freshnessSource: 'reviews',
      manualFallback: false,
      suggestions: null,
      evidence: {
        rule: CATALOG_ID,
        values: {
          locationId: gbp.locationId || null, count: list.length, totalUnreplied: (ctx.unrepliedReviews || []).length, lowRated: low, windowDays: WINDOW_DAYS,
          reviews: list.map((r) => ({ id: r.id, stars: r.stars ?? null, createdAt: r.createdAt })),
        },
        sources: [{ source: 'business_profile', collection: 'business_profile_reviews', at: ctx.reviewsFresh.at }],
      },
    }],
    notes,
  };
}

export default diyReviewReplyRule;
