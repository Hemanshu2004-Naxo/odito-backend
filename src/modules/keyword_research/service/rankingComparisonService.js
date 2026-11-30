import mongoose from 'mongoose';
import KeywordRankingHistory from '../../app_user/model/KeywordRankingHistory.js';
import SeoRankingCurrent from '../../app_user/model/SeoRankingCurrent.js';
import { REPORT_RANGES, comparisonDateOf } from '../../dataforseo-api/seo_data/service/reportComparisonService.js';

/**
 * Tracked keyword positions now vs. the start of a range, from the saved ranking history (keyword_ranking_history). Reads MongoDB only.
 *
 * Per keyword and device the baseline is the last check AT OR BEFORE the comparison day (a check where the site was not found is a real answer:
 * rank null, and it is never averaged). A keyword with no check that old has no baseline. `points` = the average position after each day that
 * had a check inside the range, each keyword counting with its latest known check that day, so the line ends at the current positions.
 */

const DAY_MS = 86_400_000;
const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
const dayOf = (d) => new Date(d).toISOString().slice(0, 10);
const deviceOf = (row) => (row.device === 'mobile' ? 'mobile' : 'desktop');

const average = (values) => {
  const known = values.filter(isNum);
  return known.length ? known.reduce((a, b) => a + b, 0) / known.length : null;
};

/**
 * Pure: history rows (any order) of the tracked keywords -> baselines and daily points.
 * @param {{ rows: object[], keywords: string[], cutoff: Date }} input `cutoff` = the end of the comparison day
 */
export function buildRankingComparison({ rows, keywords, cutoff }) {
  const tracked = new Set(keywords);
  const sorted = rows.filter((r) => tracked.has(r.keyword_normalized)).sort((a, b) => new Date(a.scanned_at) - new Date(b.scanned_at));
  const baselines = {};
  const state = { desktop: new Map(), mobile: new Map() };
  const points = [];
  let baselineAt = null;
  let i = 0;
  for (; i < sorted.length && new Date(sorted[i].scanned_at) <= cutoff; i += 1) {
    const r = sorted[i];
    const device = deviceOf(r);
    (baselines[r.keyword_normalized] ??= {})[device] = { rank: isNum(r.current_rank) ? r.current_rank : null, at: r.scanned_at };
    state[device].set(r.keyword_normalized, r.current_rank);
    baselineAt = r.scanned_at;
  }
  const point = (date) => ({ date, desktop: average([...state.desktop.values()]), mobile: average([...state.mobile.values()]) });
  if (baselineAt) points.push(point(dayOf(baselineAt)));
  for (; i < sorted.length; i += 1) {
    const r = sorted[i];
    state[deviceOf(r)].set(r.keyword_normalized, r.current_rank);
    const day = dayOf(r.scanned_at);
    const nextDay = i + 1 < sorted.length ? dayOf(sorted[i + 1].scanned_at) : null;
    if (day !== nextDay) points.push(point(day));
  }
  return { baselines, baselineAt, points };
}

/** @returns {Promise<{ range: string, comparisonDate: Date|null, baselineAt: Date|null, baselines: object, points: object[] }>} */
export async function getRankingComparison({ projectId, userId, range, now = new Date() }) {
  if (!Object.hasOwn(REPORT_RANGES, range)) throw new RangeError(`range must be one of ${Object.keys(REPORT_RANGES).join(', ')}`);
  const empty = { range, comparisonDate: null, baselineAt: null, baselines: {}, points: [] };
  const canonical = await SeoRankingCurrent.findOne({ project_id: projectId, user_id: userId }).select('keywords.keyword').lean();
  const keywords = (canonical?.keywords ?? []).map((k) => String(k.keyword ?? '').toLowerCase().trim()).filter(Boolean);
  if (!keywords.length) return empty;

  const project = new mongoose.Types.ObjectId(String(projectId));
  const last = await KeywordRankingHistory.findOne({ project_id: project, keyword_normalized: { $in: keywords } }).sort({ scanned_at: -1 }).select('scanned_at').lean();
  if (!last) return empty;
  // Anchored to today, like the cards' "vs. 7 days ago".
  const comparisonDate = comparisonDateOf(now, range);
  const cutoff = new Date(Date.UTC(comparisonDate.getUTCFullYear(), comparisonDate.getUTCMonth(), comparisonDate.getUTCDate()) + DAY_MS - 1);

  const match = { project_id: project, keyword_normalized: { $in: keywords } };
  const [before, inside] = await Promise.all([
    // The last check per keyword and device at or before the comparison day.
    KeywordRankingHistory.aggregate([
      { $match: { ...match, scanned_at: { $lte: cutoff } } },
      { $sort: { keyword_normalized: 1, scanned_at: -1, _id: -1 } },
      { $group: { _id: { k: '$keyword_normalized', m: { $eq: ['$device', 'mobile'] } }, rank: { $first: '$current_rank' }, at: { $first: '$scanned_at' } } },
    ]),
    KeywordRankingHistory.find({ ...match, scanned_at: { $gt: cutoff, $lte: now } }).select('keyword_normalized device scanned_at current_rank').lean(),
  ]);
  const rows = [
    ...before.map((b) => ({ keyword_normalized: b._id.k, device: b._id.m ? 'mobile' : undefined, scanned_at: b.at, current_rank: b.rank })),
    ...inside,
  ];
  return { range, comparisonDate, ...buildRankingComparison({ rows, keywords, cutoff }) };
}
