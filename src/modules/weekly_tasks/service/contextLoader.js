/**
 * Read-only loader of everything the rules need for one project. It only READS Mongo (no provider, Google,
 * WordPress or DataForSEO call), so generating a plan costs nothing and never touches a site.
 *
 * Field facts (checked against odito_dev, 2026-11-30):
 *   seo_page_issues  projectId, issue_code, page_url, status 'open', severity, before_snapshot (title | metaDescription |
 *                    image snapshot: src, wpAttachmentId, altState, resourceKind, …), context.broken_links [{url,status_code}]
 *   seo_page_data    projectId, url, title, meta_tags.description (array), scraped_at (Python naive UTC ISO -> UTC),
 *                    desktop_status, meta_tags.robots (array)
 *   audit_runs       projectId, completedAt
 *   recommendations  projectId, ruleId, pageUrl, sections.contentRewrite.optimized, invalidatedAt null
 *   googleconnections project_id, purpose business_profile | search_console, status 'active', business_location_id, last_sync_at
 *   business_profile_posts / business_profile_reviews  project_id, business_location_id, is_deleted, last_seen_at (each sync)
 *   search_console_data  project_id, page_url, clicks, impressions, ctr (0-1), position, date_range, fetched_at
 *   seo_rankings_current  project_id, keywords[] { keyword, current_rank, prev_week_rank, ranking_urls[], desktop_scan }
 *   wordpressconnections  project_id, status
 *   agent_changes    projectId, tool, target.url, status
 */
import { loadSiteConnections } from './sitePlatform.js';
import mongoose from 'mongoose';
import { normalizeUrlKey } from '../rules/urlKey.js';
import { ISSUE_CODES as TITLE_ISSUE_CODES } from '../rules/autoTitle.js';
import { ISSUE_CODES as META_ISSUE_CODES } from '../rules/autoMeta.js';
import { WINDOW_DAYS as REVIEW_WINDOW_DAYS } from '../rules/diyReviewReply.js';
import { ISSUE_CODES as HEADING_CODES } from '../rules/diyHeadings.js';
import { ISSUE_CODES as SCHEMA_CODES } from '../rules/diySchema.js';
import { ageDays } from './week.js';

const OPEN_CHANGE_STATUSES = ['proposed', 'approved', 'executing', 'apply_uncertain', 'rolling_back'];
const MAX_ISSUES = 500;
const BROKEN_CODES = ['broken_links', '4xx_error_pages'];
const AUTHOR_CODES = ['author_name_bio', 'author_photo'];

/** Python writes naive UTC ISO strings ("2026-10-16T13:10:57.800293"); a string without a zone is UTC. */
export function parsePythonTime(value) {
  if (!value) return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
  if (typeof value !== 'string') return null;
  const s = /[zZ]|[+-]\d{2}:?\d{2}$/.test(value) ? value : `${value}Z`;
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? null : d;
}

const newest = (...dates) => dates.filter((d) => d instanceof Date && !Number.isNaN(d.getTime())).sort((a, b) => b - a)[0] || null;
const firstText = (v) => (Array.isArray(v) ? (v.find((x) => typeof x === 'string') ?? null) : (typeof v === 'string' ? v : null));

export function freshnessOf(at, maxDays, now) {
  const age = ageDays(at, now);
  return { at: at || null, ageDays: age, used: age !== null && age <= maxDays };
}

function isNoindex(robots) {
  const list = Array.isArray(robots) ? robots : (typeof robots === 'string' ? [robots] : []);
  return list.some((r) => typeof r === 'string' && /\bnoindex\b/i.test(r));
}

const variantsOf = (urls) => [...new Set(urls)].flatMap((u) => [u, u.endsWith('/') ? u.slice(0, -1) : `${u}/`]);

/**
 * @param {string|ObjectId} projectId
 * @param {{ db?: import('mongodb').Db, now?: Date, config: object }} opts
 */
export async function loadContext(projectId, { db = mongoose.connection.db, now = new Date(), config }) {
  const pid = new mongoose.Types.ObjectId(String(projectId));
  const col = (name) => db.collection(name);

  const project = await col('seoprojects').findOne({ _id: pid, is_deleted: { $ne: true } }, { projection: { main_url: 1, user_id: 1, project_name: 1, business_name: 1, status: 1, target_city: 1, industry: 1, 'verified_business.name': 1, 'verified_business.city': 1 } });
  if (!project) return null;
  const owner = project.user_id
    ? await col('users').findOne({ _id: project.user_id }, { projection: { timezone: 1, 'subscription.plan': 1, 'subscription.status': 1 } })
    : null;

  const [lastAudit, siteConn, gbpConn, scConn, rankDoc] = await Promise.all([
    col('audit_runs').find({ projectId: pid, completedAt: { $ne: null } }).sort({ completedAt: -1 }).limit(1).project({ completedAt: 1 }).next(),
    loadSiteConnections(pid, { db, mainUrl: project.main_url || null }),
    col('googleconnections').findOne({ project_id: pid, purpose: 'business_profile' }, { projection: { status: 1, business_location_id: 1, last_sync_at: 1 } }),
    col('googleconnections').findOne({ project_id: pid, purpose: 'search_console' }, { projection: { status: 1, last_sync_at: 1 } }),
    col('seo_rankings_current').findOne({ project_id: pid }, { projection: { 'keywords.keyword': 1, 'keywords.ranking_urls': 1, 'keywords.current_rank': 1, 'keywords.prev_week_rank': 1, 'keywords.desktop_scan': 1 } }),
  ]);

  // ── crawl + audit issues ─────────────────────────────────────────────────────────────────────────────────────────
  const crawlAt = lastAudit?.completedAt ? new Date(lastAudit.completedAt) : null;
  const crawl = freshnessOf(crawlAt, config.freshness.crawlDays, now);
  let titleIssues = [];
  let metaIssues = [];
  let altIssues = [];
  let brokenLinkIssues = [];
  const authorIssues = [];
  // Heading structure and structured data findings (DIY-HEADINGS / DIY-SCHEMA). `detail` is Odito's own finding text
  // (counts, skipped levels, missing schema fields), never page text: it is shown as evidence, never sent to a model.
  const headingIssues = [];
  const schemaIssues = [];
  const pages = new Map();
  const recommendedTitles = new Map();
  const recommendedMetas = new Map();
  if (crawl.used) {
    const issues = await col('seo_page_issues').find(
      { projectId: pid, status: 'open', issue_code: { $in: [...TITLE_ISSUE_CODES, ...META_ISSUE_CODES, 'images_missing_alt_text', ...BROKEN_CODES, ...AUTHOR_CODES, ...HEADING_CODES, ...SCHEMA_CODES] } },
      { projection: { issue_code: 1, page_url: 1, severity: 1, before_snapshot: 1, 'context.broken_links': 1, 'context.h1_count': 1, 'context.errors': 1, 'context.organization.missing': 1, 'context.organization.status': 1, 'context.logo_url': 1 } },
    ).limit(MAX_ISSUES * 2).toArray();
    for (const i of issues) {
      if (HEADING_CODES.includes(i.issue_code)) {
        headingIssues.push({ issueCode: i.issue_code, pageUrl: i.page_url, h1Count: Number.isInteger(i.context?.h1_count) ? i.context.h1_count : null, skipped: (Array.isArray(i.context?.errors) ? i.context.errors : []).filter((e) => typeof e === 'string').slice(0, 5).map((e) => e.slice(0, 80)) });
        continue;
      }
      if (SCHEMA_CODES.includes(i.issue_code)) {
        const missing = Array.isArray(i.context?.organization?.missing) ? i.context.organization.missing.filter((m) => typeof m === 'string').slice(0, 8) : [];
        schemaIssues.push({ issueCode: i.issue_code, pageUrl: i.page_url, missingFields: missing, logoUrl: typeof i.context?.logo_url === 'string' ? i.context.logo_url : null });
        continue;
      }
      if (TITLE_ISSUE_CODES.includes(i.issue_code)) titleIssues.push({ issueCode: i.issue_code, pageUrl: i.page_url, severity: i.severity || null, detectedTitle: i.before_snapshot?.title ?? null });
      else if (META_ISSUE_CODES.includes(i.issue_code)) metaIssues.push({ issueCode: i.issue_code, pageUrl: i.page_url, severity: i.severity || null, detectedMeta: i.before_snapshot?.metaDescription ?? null });
      else if (i.issue_code === 'images_missing_alt_text') altIssues.push({ pageUrl: i.page_url, snapshot: i.before_snapshot || null });
      else if (AUTHOR_CODES.includes(i.issue_code)) authorIssues.push({ issueCode: i.issue_code, pageUrl: i.page_url });
      else brokenLinkIssues.push({ issueCode: i.issue_code, pageUrl: i.page_url, links: (i.context?.broken_links || []).map((l) => ({ url: l?.url ?? null, statusCode: l?.status_code ?? null })) });
    }
    titleIssues = titleIssues.slice(0, MAX_ISSUES); metaIssues = metaIssues.slice(0, MAX_ISSUES); altIssues = altIssues.slice(0, MAX_ISSUES);
    const urls = [...titleIssues, ...metaIssues].map((i) => i.pageUrl).filter(Boolean);
    if (urls.length) {
      const variants = variantsOf(urls);
      const docs = await col('seo_page_data').find({ projectId: pid, url: { $in: variants } }, { projection: { url: 1, title: 1, scraped_at: 1, desktop_status: 1, 'meta_tags.robots': 1, 'meta_tags.description': 1 } }).toArray();
      for (const d of docs) {
        const key = normalizeUrlKey(d.url);
        if (!key) continue;
        pages.set(key, {
          url: d.url, title: d.title ?? null, metaDescription: firstText(d.meta_tags?.description), scrapedAt: parsePythonTime(d.scraped_at),
          statusCode: Number.isInteger(d.desktop_status) ? d.desktop_status : null, noindex: isNoindex(d.meta_tags?.robots),
        });
      }
      const recs = await col('recommendations').find({ projectId: pid, ruleId: { $in: [...TITLE_ISSUE_CODES, ...META_ISSUE_CODES] }, invalidatedAt: null, pageUrl: { $in: variants } }, { projection: { pageUrl: 1, ruleId: 1, 'sections.contentRewrite.optimized': 1, updatedAt: 1 } }).sort({ updatedAt: -1 }).toArray();
      for (const r of recs) {
        const key = normalizeUrlKey(r.pageUrl);
        const text = r.sections?.contentRewrite?.optimized;
        const map = TITLE_ISSUE_CODES.includes(r.ruleId) ? recommendedTitles : recommendedMetas;
        if (key && typeof text === 'string' && !map.has(key)) map.set(key, text);
      }
    }
  }

  // Author & Schema Auto-Fix plans that stopped at "needs your input" for author fields. Only the NEWEST plan of each
  // page counts: a later plan without that request means the owner completed the profile.
  const authorFixNeeds = [];
  const planSince = new Date(now.getTime() - config.freshness.crawlDays * 24 * 60 * 60 * 1000);
  const recentPlans = await col('author_schema_fix_plans').find(
    { projectId: pid, createdAt: { $gte: planSince }, status: { $nin: ['planning', 'preview_failed', 'superseded'] } },
    { projection: { pageUrl: 1, createdAt: 1, 'issues.status': 1, 'issues.ops.op': 1, 'issues.ops.fields': 1 } },
  ).sort({ createdAt: -1 }).limit(200).toArray();
  const seenPlanPages = new Set();
  for (const p of recentPlans) {
    const key = normalizeUrlKey(p.pageUrl);
    if (!key || seenPlanPages.has(key)) continue;
    seenPlanPages.add(key);
    const fields = new Set();
    for (const issue of p.issues || []) {
      if (issue.status !== 'needs_input') continue;
      for (const op of issue.ops || []) if (op.op === 'author_meta.request') for (const f of op.fields || []) fields.add(f);
    }
    if (fields.size) authorFixNeeds.push({ pageUrl: p.pageUrl, fields: [...fields], at: p.createdAt });
  }

  // Pages / images that already have an open change of that field (agent or weekly) are not proposed again.
  const open = await col('agent_changes').find({ projectId: pid, tool: { $in: ['meta_title', 'meta_description', 'image_alt'] }, status: { $in: OPEN_CHANGE_STATUSES } }, { projection: { tool: 1, 'target.url': 1 } }).toArray();
  const openTitleChangeUrls = new Set(open.filter((c) => c.tool === 'meta_title').map((c) => normalizeUrlKey(c.target?.url)).filter(Boolean));
  const openMetaChangeUrls = new Set(open.filter((c) => c.tool === 'meta_description').map((c) => normalizeUrlKey(c.target?.url)).filter(Boolean));
  const openAltChangeSrcs = new Set(open.filter((c) => c.tool === 'image_alt').map((c) => c.target?.url).filter(Boolean));

  // ── tracked keywords (desktop, successful scans only for page linking; full list for rank drops) ───────────────
  const trackedKeywordPages = new Map();
  const rankKeywords = [];
  let ranksAt = null;
  // "A week ago" from keyword_ranking_history at read time (the cached prev_week_rank on the row is anchored to the
  // last scan, not to now); falls back to the cached value when history has no row (read-only, 2 aggregations).
  let weekAgo = new Map();
  if (rankDoc?.keywords?.length) {
    try {
      const { deriveHistoricalRanksForProject } = await import('../../../services/ranking/rankingHistoryService.js');
      weekAgo = (await deriveHistoricalRanksForProject(String(pid), 'desktop')).weekByKeyword || new Map();
    } catch { /* keep the cached values */ }
  }
  for (const kw of rankDoc?.keywords || []) {
    const scan = kw.desktop_scan || null;
    const best = [...(kw.ranking_urls || [])].sort((a, b) => (a.rank ?? 999) - (b.rank ?? 999))[0] || null;
    rankKeywords.push({
      keyword: kw.keyword, currentRank: kw.current_rank ?? null,
      prevWeekRank: weekAgo.has(String(kw.keyword || '').toLowerCase().trim()) ? (weekAgo.get(String(kw.keyword || '').toLowerCase().trim()) ?? null) : (kw.prev_week_rank ?? null),
      rankingUrl: best?.url ?? null,
      desktopScan: scan ? { status: scan.status ?? null, rankStale: scan.rank_stale === true, lastSuccessfulScanAt: scan.last_successful_scan_at ?? null } : null,
    });
    if (scan?.last_successful_scan_at) ranksAt = newest(ranksAt, new Date(scan.last_successful_scan_at));
    const ok = !scan || ['success', 'partial_success'].includes(scan.status);
    if (!ok || scan?.rank_stale === true) continue;
    for (const ru of kw.ranking_urls || []) {
      const key = normalizeUrlKey(ru.url);
      if (!key) continue;
      if (!trackedKeywordPages.has(key)) trackedKeywordPages.set(key, []);
      trackedKeywordPages.get(key).push({ keyword: kw.keyword, rank: ru.rank ?? kw.current_rank ?? null, checkedAt: scan?.last_successful_scan_at ?? null });
    }
  }
  const ranksFresh = freshnessOf(ranksAt, config.freshness.ranksDays, now);

  // ── Business Profile posts + reviews ─────────────────────────────────────────────────────────────────────────────
  let gbp = { connected: false };
  let gbpPostsFresh = { at: null, ageDays: null, used: false };
  let reviewsFresh = { at: null, ageDays: null, used: false };
  let unrepliedReviews = [];
  if (gbpConn && gbpConn.status === 'active' && gbpConn.business_location_id) {
    const loc = gbpConn.business_location_id;
    const [stats] = await col('business_profile_posts').aggregate([
      { $match: { project_id: pid, business_location_id: loc, is_deleted: { $ne: true } } },
      { $group: { _id: null, lastSeen: { $max: '$last_seen_at' }, lastLive: { $max: { $cond: [{ $eq: ['$state', 'LIVE'] }, '$create_time', null] } }, live: { $sum: { $cond: [{ $eq: ['$state', 'LIVE'] }, 1, 0] } } } },
    ]).toArray();
    // A sync stamps last_seen_at on every item it sees; with nothing stored the connection's last sync is the only clue.
    const connSync = gbpConn.last_sync_at ? new Date(gbpConn.last_sync_at) : null;
    gbpPostsFresh = freshnessOf(stats ? newest(stats.lastSeen ? new Date(stats.lastSeen) : null) : connSync, config.freshness.gbpDays, now);
    const [rstats] = await col('business_profile_reviews').aggregate([
      { $match: { project_id: pid, business_location_id: loc, is_deleted: { $ne: true } } },
      { $group: { _id: null, lastSeen: { $max: '$last_seen_at' } } },
    ]).toArray();
    reviewsFresh = freshnessOf(rstats ? newest(rstats.lastSeen ? new Date(rstats.lastSeen) : null) : connSync, config.freshness.gbpDays, now);
    if (reviewsFresh.used) {
      const since = new Date(now.getTime() - REVIEW_WINDOW_DAYS * 86400000);
      const rows = await col('business_profile_reviews').find(
        { project_id: pid, business_location_id: loc, is_deleted: { $ne: true }, review_create_time: { $gte: since }, $or: [{ reply: null }, { 'reply.comment': null }, { 'reply.comment': '' }, { 'reply.comment': { $exists: false } }] },
        { projection: { star_rating: 1, review_create_time: 1 } },
      ).sort({ review_create_time: 1 }).limit(200).toArray();
      unrepliedReviews = rows.map((r) => ({ id: String(r._id), stars: Number.isFinite(r.star_rating) ? r.star_rating : null, createdAt: r.review_create_time }));
    }
    gbp = { connected: true, locationId: loc, lastLivePostAt: stats?.lastLive ? new Date(stats.lastLive) : null, livePostCount: stats?.live ?? 0 };
  }

  // ── Search Console (newest fetch per page) ───────────────────────────────────────────────────────────────────────
  let searchConsole = { connected: false };
  let scFresh = { at: null, ageDays: null, used: false };
  if (scConn && scConn.status === 'active') {
    const rows = await col('search_console_data').aggregate([
      { $match: { project_id: pid } },
      { $sort: { fetched_at: -1 } },
      { $group: { _id: '$page_url', row: { $first: '$$ROOT' } } },
      { $limit: 1000 },
    ]).toArray();
    const fetchedAt = newest(...rows.map((r) => (r.row.fetched_at ? new Date(r.row.fetched_at) : null)));
    scFresh = freshnessOf(fetchedAt, config.freshness.scDays, now);
    searchConsole = {
      connected: true,
      pages: scFresh.used ? rows.map(({ row }) => ({
        pageUrl: row.page_url, impressions: row.impressions ?? 0, clicks: row.clicks ?? 0, ctr: row.ctr ?? 0, position: row.position ?? null,
        periodStart: row.date_range?.start_date ?? null, periodEnd: row.date_range?.end_date ?? null,
      })) : [],
    };
    // CTR candidates need the page's current title/meta for the evidence: add the pages the crawl has.
    if (scFresh.used && crawl.used) {
      const scUrls = searchConsole.pages.map((p) => p.pageUrl).filter(Boolean).slice(0, 300);
      const docs = await col('seo_page_data').find({ projectId: pid, url: { $in: variantsOf(scUrls) } }, { projection: { url: 1, title: 1, scraped_at: 1, desktop_status: 1, 'meta_tags.description': 1, 'meta_tags.robots': 1 } }).toArray();
      for (const d of docs) {
        const key = normalizeUrlKey(d.url);
        if (key && !pages.has(key)) pages.set(key, { url: d.url, title: d.title ?? null, metaDescription: firstText(d.meta_tags?.description), scrapedAt: parsePythonTime(d.scraped_at), statusCode: Number.isInteger(d.desktop_status) ? d.desktop_status : null, noindex: isNoindex(d.meta_tags?.robots) });
      }
    }
  }

  const homeKey = normalizeUrlKey(project.main_url);
  return {
    now,
    config,
    project: { id: String(pid), mainUrl: project.main_url || null, name: project.verified_business?.name || project.business_name || project.project_name || null, city: project.verified_business?.city || project.target_city || null, industry: project.industry || null, ownerId: project.user_id ? String(project.user_id) : null },
    owner: { timezone: owner?.timezone ?? null, plan: owner?.subscription?.plan ?? null, subscriptionStatus: owner?.subscription?.status ?? null },
    homeKey,
    crawl,
    titleIssues, metaIssues, altIssues, brokenLinkIssues, authorIssues, authorFixNeeds,
    headingIssues: headingIssues.slice(0, MAX_ISSUES), schemaIssues: schemaIssues.slice(0, MAX_ISSUES),
    pages,
    recommendedTitles, recommendedMetas,
    openTitleChangeUrls, openMetaChangeUrls, openAltChangeSrcs,
    trackedKeywordPages,
    rankings: { keywords: rankKeywords },
    ranksFresh,
    wordpress: siteConn.wordpress,
    wix: siteConn.wix,
    site: siteConn.site,
    gbp, gbpPostsFresh, reviewsFresh, unrepliedReviews,
    searchConsole, scFresh,
  };
}

export default { loadContext, parsePythonTime, freshnessOf };
