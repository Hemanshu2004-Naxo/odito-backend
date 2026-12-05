/**
 * Scoring and selection (design §2.2 steps 5 and 7). Pure.
 *
 *   score = impact × ease × freshness, ease = 6 − effort, freshness by source age band:
 *     age ≤ 50 % of the source's limit -> 1.0, ≤ 75 % -> 0.8, otherwise (still within the limit) -> 0.5
 *
 * Selection: carried tasks first (none in Step 1), then greedy by score with the mix constraints:
 *   ≥ 1 auto and ≥ 1 diy when such candidates exist, dev only if includeDev (≤ 2, else 0), ≤ 2 per catalogId,
 *   ≤ 1 task per page, total ≤ maxTasks. Ties are broken by dedupeKey so a re-run picks the same tasks.
 * Candidates within 10 % of the cut-off score are marked `borderline` (the later LLM step may reorder those only).
 */
const BORDERLINE_BAND = 0.1;

export function freshnessFactor(ageDaysValue, limitDays) {
  if (ageDaysValue === null || ageDaysValue === undefined || !(limitDays > 0)) return 0.5;
  const r = ageDaysValue / limitDays;
  if (r <= 0.5) return 1;
  if (r <= 0.75) return 0.8;
  return 0.5;
}

export function scoreCandidate(c, freshnessBySource, limitsBySource) {
  const impact = Math.min(5, Math.max(1, Math.round(c.impact)));
  const effort = Math.min(5, Math.max(1, Math.round(c.effort)));
  const ease = 6 - effort;
  const fresh = freshnessFactor(freshnessBySource?.[c.freshnessSource]?.ageDays ?? null, limitsBySource?.[c.freshnessSource]);
  return { impact, effort, ease, freshness: fresh, total: Math.round(impact * ease * fresh * 100) / 100, borderline: false, llmRank: null };
}

/**
 * What a task "occupies" on a page: the field it writes (title / meta_description) for auto page tasks, else its own
 * catalog id. Two tasks collide only when they would work on the SAME thing on the same page (e.g. AUTO-TITLE and
 * AUTO-CTR both rewrite the title); a title batch and a meta batch on the same pages are both allowed (dev run 2026-11-30:
 * with 10-page batches the old "one task per page" rule hid every meta task).
 */
const SLOTS = { 'AUTO-TITLE': ['title'], 'AUTO-META': ['meta_description'], 'AUTO-CTR': ['title', 'meta_description'] };
export const pagesOf = (c) => (c.targets || []).filter((t) => (t.kind === 'page' || t.kind === 'keyword') && t.url)
  .flatMap((t) => (SLOTS[c.catalogId] || [c.catalogId]).map((slot) => `${t.url}|${slot}`));

/** usedPages: slots already taken by carried-over tasks (pagesOf of those tasks). */
export function selectCandidates(scored, { maxTasks = 7, includeDev = false, perCatalog = 2, usedPages: preUsed = [] } = {}) {
  // Claude may only reorder the borderline group (score.llmRank set by the generator): those keep their place as a
  // block at the top of their band and are ordered among themselves by llmRank. Everything else is score order.
  const ranked = scored.filter((c) => c.score.borderline && Number.isInteger(c.score.llmRank));
  const bandTop = ranked.length ? Math.max(...ranked.map((c) => c.score.total)) : null;
  const eff = (c) => (c.score.borderline && Number.isInteger(c.score.llmRank) ? bandTop - c.score.llmRank * 1e-4 : c.score.total);
  const sorted = [...scored].sort((a, b) => (eff(b) - eff(a)) || a.dedupeKey.localeCompare(b.dedupeKey));
  const devCap = includeDev ? 2 : 0;
  const picked = [];
  const usedPages = new Set(preUsed); // pages already taken by carried-over tasks
  const perCat = new Map();
  const counts = { auto: 0, diy: 0, dev: 0 };

  const fits = (c) => {
    if (c.type === 'dev' && counts.dev >= devCap) return false;
    if ((perCat.get(c.catalogId) || 0) >= perCatalog) return false;
    return !pagesOf(c).some((u) => usedPages.has(u));
  };
  const take = (c) => {
    picked.push(c);
    counts[c.type] += 1;
    perCat.set(c.catalogId, (perCat.get(c.catalogId) || 0) + 1);
    for (const u of pagesOf(c)) usedPages.add(u);
  };

  // Reserve the mix first: the best auto and the best diy candidate.
  for (const type of ['auto', 'diy']) {
    if (maxTasks <= 0) break;
    const best = sorted.find((c) => c.type === type && fits(c));
    if (best && picked.length < maxTasks) take(best);
  }
  for (const c of sorted) {
    if (picked.length >= maxTasks) break;
    if (picked.includes(c) || !fits(c)) continue;
    take(c);
  }

  // Borderline: within 10 % of the cut-off score, on either side.
  const cutoff = picked.length ? Math.min(...picked.map((c) => c.score.total)) : null;
  if (cutoff !== null) {
    for (const c of sorted) {
      if (Math.abs(c.score.total - cutoff) <= cutoff * BORDERLINE_BAND) c.score.borderline = true;
    }
  }
  // Display order: score, then type (auto before diy before dev) for a stable board.
  const typeOrder = { auto: 0, diy: 1, dev: 2 };
  picked.sort((a, b) => (b.score.total - a.score.total) || (typeOrder[a.type] - typeOrder[b.type]) || a.dedupeKey.localeCompare(b.dedupeKey));
  return picked;
}

export default { scoreCandidate, selectCandidates, freshnessFactor };
