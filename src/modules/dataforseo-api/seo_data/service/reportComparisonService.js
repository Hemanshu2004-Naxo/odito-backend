import SeoSnapshot from '../model/SeoSnapshot.js';
import { normalizeTargetDomain, ValidationFailure } from '../../shared/targetDomain.js';
import { resolveMarket } from '../../domain_overview/validator/domainOverviewValidation.js';

/**
 * "Now vs. N days ago" for the report cards and their chart, from what Odito saved (seo_snapshots). Reads MongoDB only.
 *
 *  - The comparison date is the newest snapshot's date minus the selected range, as a calendar day (UTC): two scans a week apart compare even
 *    when the second ran a few minutes earlier in the day. The baseline is the closest snapshot AT OR BEFORE that day.
 *  - No snapshot that old = `baseline: null`. Never a younger snapshot, never a zero.
 *  - Only snapshots of the same question count: same domain, same market (for market data), same request variant. Changing the project's website
 *    or country must not show the old site's figures as "before".
 *  - `series` = the saved points from the baseline (or the start of the window) to now, one per day (the last of that day).
 */

export const REPORT_RANGES = Object.freeze({
  '7d': Object.freeze({ days: 7 }),
  '30d': Object.freeze({ days: 30 }),
  '90d': Object.freeze({ days: 90 }),
  '12m': Object.freeze({ months: 12 }),
});

const DAY_MS = 86_400_000;
const MAX_POINTS = 400;
const ORGANIC = ['etv', 'count', 'estimated_paid_traffic_cost', 'pos_1', 'pos_2_3', 'pos_4_10', 'pos_11_20', 'pos_21_30', 'pos_31_40', 'pos_41_50', 'pos_51_60', 'pos_61_70', 'pos_71_80', 'pos_81_90', 'pos_91_100', 'is_new', 'is_up', 'is_down', 'is_lost'];
const numbersOf = (obj, keys) => Object.fromEntries((keys ?? Object.keys(obj ?? {})).map((k) => [k, obj?.[k]]).filter(([, v]) => typeof v === 'number' && Number.isFinite(v)));

/** What can be compared. `values` keeps only the figures a card shows; `fields` is what is read from the database. */
export const REPORT_PARTS = Object.freeze({
  'rank-overview': { datasetType: 'domain_overview', market: true, fields: { 'data.organic': 1 }, values: (d) => numbersOf(d?.organic, ORGANIC), series: true },
  'backlinks': { datasetType: 'backlink_summary', market: false, fields: { data: 1 }, values: (d) => numbersOf(d), series: true },
  'ranked-keywords': { datasetType: 'organic_keyword_summary', market: true, fields: { 'data.metrics': 1, 'data.totalCount': 1 }, values: (d) => ({ ...numbersOf(d?.metrics), ...numbersOf(d, ['totalCount']) }) },
  'dataset:keywords': { datasetType: 'organic_keyword_dataset', market: true, fields: { 'data.metrics': 1, 'data.totalCount': 1 }, values: (d) => ({ ...numbersOf(d?.metrics), ...numbersOf(d, ['totalCount']) }) },
  'competitors': { datasetType: 'competitor_summary', market: true, fields: { 'data.totalCount': 1 }, values: (d) => numbersOf(d, ['totalCount']), ignoreVariant: true },
  'tp-counts': { datasetType: 'top_linked_pages_summary', market: false, fields: { data: 1 }, values: (d) => numbersOf(d) },
  'rd-toxic-count': { datasetType: 'referring_domain_summary', market: false, fields: { data: 1 }, values: (d) => numbersOf(d) },
});

/** The day (UTC) to compare with: `date` minus the range. Twelve months is a calendar year (29 Feb -> 28 Feb). */
export function comparisonDateOf(date, range) {
  const r = REPORT_RANGES[range];
  const d = new Date(date);
  if (r.days) return new Date(d.getTime() - r.days * DAY_MS);
  const day = d.getUTCDate();
  const target = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - r.months, 1, d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds()));
  const lastDay = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  target.setUTCDate(Math.min(day, lastDay));
  return target;
}

const startOfDay = (d) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
const endOfDay = (d) => new Date(startOfDay(d).getTime() + DAY_MS - 1);

export function parseRange(raw) {
  if (typeof raw !== 'string' || !Object.hasOwn(REPORT_RANGES, raw)) throw new ValidationFailure('range', `range must be one of ${Object.keys(REPORT_RANGES).join(', ')}`);
  return raw;
}

export function parseParts(raw) {
  const parts = [...new Set(String(raw ?? '').split(',').map((p) => p.trim()).filter(Boolean))];
  if (!parts.length || parts.length > Object.keys(REPORT_PARTS).length) throw new ValidationFailure('parts', 'parts must list at least one dataset');
  const unknown = parts.find((p) => !Object.hasOwn(REPORT_PARTS, p));
  if (unknown) throw new ValidationFailure('parts', `parts must be among ${Object.keys(REPORT_PARTS).join(', ')}`);
  return parts;
}

/** Saved points -> one per UTC day, the last one of each day, oldest first. */
export function onePerDay(points) {
  const byDay = new Map();
  for (const p of points) {
    const day = new Date(p.capturedAt).toISOString().slice(0, 10);
    const prev = byDay.get(day);
    if (!prev || new Date(prev.capturedAt) <= new Date(p.capturedAt)) byDay.set(day, p);
  }
  return [...byDay.values()].sort((a, b) => new Date(a.capturedAt) - new Date(b.capturedAt));
}

async function comparePart({ projectId, domain, market, part, range }, { model }) {
  const def = REPORT_PARTS[part];
  const base = {
    projectId, datasetType: def.datasetType, part, domain,
    ...(def.market ? { 'market.location': market.location_name, 'market.language': market.language_name } : {}),
  };
  const projection = { capturedAt: 1, variant: 1, ...def.fields };
  const shape = (s) => ({ capturedAt: s.capturedAt, values: def.values(s.data) });

  const latest = await model.findOne(base).sort({ capturedAt: -1 }).select(projection).lean();
  if (!latest) return { latest: null, comparisonDate: null, baseline: null, series: [], history: 0 };
  // The same question only: another request variant is another set of figures (the first-page variants differ; the counts do not).
  const same = def.ignoreVariant ? base : { ...base, variant: latest.variant ?? '' };
  const comparisonDate = comparisonDateOf(latest.capturedAt, range);
  const cutoff = endOfDay(comparisonDate);

  const [baseline, history] = await Promise.all([
    model.findOne({ ...same, capturedAt: { $lte: cutoff, $lt: latest.capturedAt } }).sort({ capturedAt: -1 }).select(projection).lean(),
    // 1 = nothing to compare with yet, 2 = some history (it is only used as a yes / no).
    model.countDocuments(same).limit(2),
  ]);
  let series = [];
  if (def.series) {
    const from = baseline ? baseline.capturedAt : startOfDay(comparisonDate);
    const rows = await model.find({ ...same, capturedAt: { $gte: from, $lte: latest.capturedAt } }).sort({ capturedAt: -1 }).limit(MAX_POINTS).select(projection).lean();
    series = onePerDay(rows.map(shape));
  }
  return { latest: shape(latest), comparisonDate, baseline: baseline ? shape(baseline) : null, series, history };
}

/**
 * @param {{ project: object, parts: string[], range: string }} input
 * @returns {Promise<{ range: string, parts: Record<string, { latest: object|null, comparisonDate: Date|null, baseline: object|null, series: object[] }> }>}
 */
export async function compareReport({ project, parts, range }, { model = SeoSnapshot } = {}) {
  const domain = normalizeTargetDomain(project.main_url);
  const market = resolveMarket(project);
  const entries = await Promise.all(parts.map(async (part) => [part, await comparePart({ projectId: project._id, domain, market, part, range }, { model })]));
  return { range, parts: Object.fromEntries(entries) };
}
