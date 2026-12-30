import PageIndexScan from '../model/PageIndexScan.js';
import PageIndexUrl from '../model/PageIndexUrl.js';
import PageIndexDaily from '../model/PageIndexDaily.js';
import { REASONS, INDEXED, OTHER } from '../classify.js';
import { countReasons, utcDay } from './snapshot.js';
import { isOpen, pendingFilter } from './scanStore.js';
import { usedToday } from './propertyStore.js';
import { getPageIndexingConfig } from '../config.js';

const TREND_DAYS = 90;
const labelOf = (reason, coverage) => (reason === OTHER ? coverage || REASONS.other : REASONS[reason]);

export async function getProgress(projectId, siteUrl) {
  const config = getPageIndexingConfig();
  const scope = { project_id: projectId, site_url: siteUrl };
  const [scan, used, total] = await Promise.all([PageIndexScan.findOne(scope).lean(), usedToday(siteUrl), PageIndexUrl.countDocuments(scope)]);
  const open = isOpen(scan);
  const remaining = open ? await PageIndexUrl.countDocuments(pendingFilter(scan)) : 0;
  return {
    status: scan?.status ?? 'idle',
    open,
    message: scan?.pause_message ?? null,
    startedAt: scan?.started_at ?? null,
    finishedAt: scan?.finished_at ?? null,
    resumeAt: scan?.resume_at ?? null,
    recheckPending: !!scan?.recheck_pending,
    total,
    done: scan?.started_at ? total - remaining : 0,
    remaining,
    quotaUsedToday: used,
    quotaLimit: config.dailyLimit,
    sources: scan?.sources ?? [],
  };
}

export async function getSummary(projectId, siteUrl, now = new Date()) {
  const scope = { project_id: projectId, site_url: siteUrl };
  const since = utcDay(new Date(now.getTime() - TREND_DAYS * 24 * 60 * 60_000));
  const [counts, days, last, failedChecks] = await Promise.all([
    countReasons(projectId, siteUrl),
    PageIndexDaily.find({ ...scope, day: { $gte: since } }).sort({ day: 1 }).lean(),
    PageIndexUrl.findOne({ ...scope, last_inspected_at: { $ne: null } }).sort({ last_inspected_at: -1 }).select('last_inspected_at').lean(),
    PageIndexUrl.countDocuments({ ...scope, last_error: { $ne: null } }),
  ]);
  const today = utcDay(now);
  const past = days.filter((d) => d.day !== today).map((d) => ({ day: d.day, by: new Map(d.counts.map((c) => [c.key, c.count])) }));
  const reasons = counts.filter((c) => c.reason !== INDEXED).map((c) => ({
    reason: c.reason,
    coverage: c.reason === OTHER ? c.coverage : null,
    label: labelOf(c.reason, c.coverage),
    pages: c.count,
    trend: [...past.map((d) => ({ day: d.day, pages: d.by.get(c.key) ?? 0 })), { day: today, pages: c.count }],
  })).sort((a, b) => b.pages - a.pages || a.label.localeCompare(b.label));
  return {
    reasons,
    notIndexed: reasons.reduce((n, r) => n + r.pages, 0),
    indexed: counts.find((c) => c.reason === INDEXED)?.count ?? 0,
    failedChecks,
    lastUpdated: last?.last_inspected_at ?? null,
  };
}

/** waiting = Google has not crawled the page since the owner fixed it; recrawled = it has, and this is the new answer. */
export const fixState = (d) => (!d.fixed_at ? null : d.last_crawl_time && d.last_crawl_time > d.fixed_at ? 'recrawled' : 'waiting');

export const toRow = (d) => ({
  id: String(d._id),
  url: d.url,
  reason: d.reason,
  label: d.reason ? labelOf(d.reason, d.coverage_state) : null,
  sources: d.sources ?? [],
  exportIssue: d.export_issue ?? null,
  verdict: d.verdict,
  coverageState: d.coverage_state,
  robotsTxtState: d.robots_txt_state,
  indexingState: d.indexing_state,
  pageFetchState: d.page_fetch_state,
  googleCanonical: d.google_canonical,
  userCanonical: d.user_canonical,
  lastCrawlTime: d.last_crawl_time,
  lastInspectedAt: d.last_inspected_at,
  referringUrls: d.referring_urls ?? [],
  sitemaps: d.sitemaps ?? [],
  lastError: d.last_error ? { code: d.last_error.code, message: d.last_error.message, at: d.last_error.at } : null,
  recheckPending: !!d.recheck_requested_at,
  fixedAt: d.fixed_at ?? null,
  fixState: fixState(d),
});

const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
function urlFilter(projectId, siteUrl, { reason, coverage, search }) {
  const filter = { project_id: projectId, site_url: siteUrl, reason: reason ?? { $nin: [null, INDEXED] } };
  if (reason === OTHER && coverage != null) filter.coverage_state = coverage === '' ? { $in: [null, ''] } : coverage;
  if (search) filter.url = { $regex: escapeRegex(search), $options: 'i' };
  return filter;
}

export async function listUrls(projectId, siteUrl, { page, limit, ...query }) {
  const filter = urlFilter(projectId, siteUrl, query);
  const [rows, total] = await Promise.all([
    PageIndexUrl.find(filter).select('-raw').sort({ last_crawl_time: -1, _id: 1 }).skip((page - 1) * limit).limit(limit).lean(),
    PageIndexUrl.countDocuments(filter),
  ]);
  return { rows: rows.map(toRow), total };
}

/** For the CSV: every matching URL, one at a time. */
export async function* exportRows(projectId, siteUrl, query) {
  for await (const doc of PageIndexUrl.find(urlFilter(projectId, siteUrl, query)).select('-raw').sort({ reason: 1, last_crawl_time: -1 }).lean().cursor()) yield toRow(doc);
}
