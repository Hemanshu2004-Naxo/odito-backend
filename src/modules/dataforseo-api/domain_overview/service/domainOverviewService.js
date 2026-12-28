import { getOrFetch, getCachedOnly, getStored, getNewestStoredVariant } from '../../shared/apiCache.js';
import { recordSectionSnapshot } from '../../seo_data/service/snapshotService.js';
import { readFromDatabase } from '../../seo_data/datasets/datasetReader.js';
import { recordProviderRequest, returnedRecordsOf } from '../../seo_data/service/providerLedger.js';
import { normalizeTargetDomain, ValidationFailure } from '../../shared/targetDomain.js';
import { windowStartDay } from '../../shared/dates.js';
import { DataForSeoApiError, hasCredentials, DATAFORSEO_ERROR } from '../../shared/providerErrors.js';
import { fetchSection } from '../provider/domainOverviewProvider.js';
import { buildHistoryRange, resolveMarket } from '../validator/domainOverviewValidation.js';
import { parseRankedKeywordsQuery } from '../validator/rankedKeywordsQuery.js';
import { parseCompetitorsQuery, withExcludedList } from '../validator/competitorsQuery.js';
import { parseBacklinksQuery } from '../validator/backlinksQuery.js';
import { parseBacklinksListQuery } from '../validator/backlinksListQuery.js';
import { parseAnchorsQuery } from '../validator/anchorsQuery.js';
import { parseReferringDomainsQuery } from '../validator/referringDomainsQuery.js';
import { parseDomainPagesQuery } from '../validator/domainPagesQuery.js';
import { buildTrafficByUrl } from '../provider/pageMetrics.js';
import { takeProviderCalls } from './providerBudget.js';
import { getExcludedCompetitors } from './competitorSettingsService.js';
import {
  SECTIONS, HISTORY_MONTHS, ANCHORS_QUERY, ANCHOR_PROFILE, REFERRING_DOMAINS_QUERY, RANK_BUCKETS, RD_COUNT_BUDGET, TOXIC_SPAM_ABOVE,
  HEAD_TO_HEAD, DOMAIN_PAGES_QUERY, TOP_PAGES_FIX_FIRST, TOP_PAGES_TRAFFIC, TP_PROFILE_BUDGET, RD_LAST_30, PEEKABLE_SECTIONS,
} from '../config.js';
import { LoggerUtil } from '../../../../utils/LoggerUtil.js';
import { withLlmContext } from '../../../../services/ai/llm.js';

/**
 * One Domain Overview section for a project. The target and the market come from the project, never from the request.
 *
 *  - providerAllowed (default): from the cache when it is fresh, otherwise one billed provider call whose (slimmed) response is cached.
 *    A real call also appends a snapshot (seo_snapshots) for the sections that have one.
 *  - providerAllowed: false (a normal page view): NEVER a provider call. The last stored answer is returned, fresh or `stale`; nothing stored
 *    comes back as `missing: true` with `result: null`. The page then offers an explicit scan.
 * `scanId` ties a snapshot to the scan that bought it.
 */
export async function getDomainOverviewSection({ project, section, refresh = false, peek = false, months, query, userId = null, now = new Date(), providerAllowed = true, scanId = null }) {
  if (peek && (refresh || !PEEKABLE_SECTIONS.includes(section))) {
    throw new ValidationFailure('peek', refresh ? 'peek cannot be combined with refresh' : `peek applies to ${PEEKABLE_SECTIONS.join(', ')} only`);
  }
  const target = normalizeTargetDomain(project.main_url);
  const market = resolveMarket(project);
  const config = SECTIONS[section];
  // Backlink data is about the domain, not a market: the three backlinks-family sections that never took one stay market-free.
  const marketSpecific = !['backlinks', 'anchors', 'anchor-profile', 'referring-domains', 'rd-rank-buckets', 'rd-toxic-count', 'rd-last-30', 'domain-pages', 'tp-counts', 'tp-fix-first'].includes(section);
  // The historical window is anchored to the current month and sized by `months`, so BOTH dates are part of the key: a new month
  // must not be served the old window, and a 24-month response must never be handed to a 12-month request (or the reverse).
  const range = section === 'history' ? buildHistoryRange(now, months) : null;
  // Ranked keywords: the page of rows depends on limit / offset / order / filters, so all four are part of the key (`query` is the
  // validator's canonical form; absent = the dashboard's top-5 call, which gets the same key as an explicit default query).
  const rankedQuery = section === 'ranked-keywords' ? (query ?? parseRankedKeywordsQuery({})) : null;
  // Competitors: the same idea, plus the project's own exclude list (read here from the project, never from the request). It is part of
  // the provider's question, so it is part of the key: changing the list can never be answered from the old list's entry. The default
  // view (no `query`) is exactly what the Competitors page asks first, so the dashboard card and the page share one entry.
  const competitorsQuery = section === 'competitors' ? (query ?? parseCompetitorsQuery({})) : null;
  const excludeDomains = competitorsQuery ? await getExcludedCompetitors(project._id) : [];
  // Bulk traffic: `query` = { targets (the project first), variant } from the validator; there is no default (it always has targets).
  const bulkQuery = section === 'bulk-traffic' ? query : null;
  // Backlinks: status (live / lost / all) and the dofollow filter. No parameters = the default view the dashboard's cards and the
  // Backlink Overview page both ask for, so they share one entry.
  // Backlinks list (the Backlinks page): status, mode, page / token, sort and filters, all in the validator's canonical form.
  const listQuery = section === 'backlinks-list' ? (query ?? parseBacklinksListQuery({})) : null;
  const backlinksQuery = section === 'backlinks' ? (query ?? parseBacklinksQuery({})) : null;
  // Anchors (the Anchors page): status / page / sort / filters in the validator's canonical form. The profile is ONE fixed request (7 days):
  // its key carries the request's own parameters, so changing them in config can never be answered from an old entry.
  const anchorsQuery = section === 'anchors' ? (query ?? parseAnchorsQuery({})) : null;
  const profileVariant = section === 'anchor-profile' ? `${ANCHOR_PROFILE.status}|l${ANCHOR_PROFILE.limit}|${ANCHOR_PROFILE.orderBy}|i${ANCHOR_PROFILE.internalListLimit}` : null;
  // Referring domains (the Referring Domains page): status, dofollow (the request's backlinks_filters), page, sort and filters. The two count
  // cards are PROFILE-LEVEL — fixed requests (live links, no filters, no dofollow): their key carries the request's own parameters, so a
  // change in config can never be answered from an old entry, and nothing the user toggles on the page can touch them.
  const rdQuery = section === 'referring-domains' ? (query ?? parseReferringDomainsQuery({})) : null;
  const rdCountVariant = section === 'rd-rank-buckets'
    ? `live|buckets:${RANK_BUCKETS.map((b) => b.key).join(',')}|i1`
    : section === 'rd-toxic-count' ? `live|spam>${TOXIC_SPAM_ABOVE}|i1`
      // The window starts on a Monday, so the key (and its 7-day entry) is the same all week.
      : section === 'rd-last-30' ? `new+lost|since${windowStartDay(now, RD_LAST_30.days)}|i1` : null;
  // Top pages (the Top Pages page): the table is the validator's canonical form (24 h). The headline counts, the "Fix first" list and the traffic per
  // page are PROFILE-LEVEL fixed requests (7 days), keyed by their own parameters; only the traffic is market-specific (it is Organic Keywords data).
  const dpQuery = section === 'domain-pages' ? (query ?? parseDomainPagesQuery({})) : null;
  const tpVariant = section === 'tp-counts'
    ? 'live|bl>=1|pages,errors,redirects|i1'
    : section === 'tp-fix-first' ? `live|status>=400|bl>=1|l${TOP_PAGES_FIX_FIRST.limit}|${TOP_PAGES_FIX_FIRST.orderBy}|i${DOMAIN_PAGES_QUERY.internalListLimit}`
      : section === 'top-pages-traffic' ? `etv|l${TOP_PAGES_TRAFFIC.limit}|v1` : null;
  const tpCalls = { 'tp-counts': 3, 'tp-fix-first': 1, 'top-pages-traffic': 1 }[section] ?? 0;
  let variant = '';
  if (range) variant = `${range.date_from}..${range.date_to}`;
  else if (competitorsQuery) variant = withExcludedList(competitorsQuery.variant, excludeDomains);
  else variant = rankedQuery?.variant ?? bulkQuery?.variant ?? backlinksQuery?.variant ?? listQuery?.variant ?? anchorsQuery?.variant ?? profileVariant ?? rdQuery?.variant ?? rdCountVariant ?? dpQuery?.variant ?? tpVariant ?? '';

  const cacheArgs = { endpoint: config.endpoint, target, location: marketSpecific ? market.location_name : '', language: marketSpecific ? market.language_name : '', variant };
  // A peek is answered from the cache alone: no credentials needed, no provider call, no budget used. A miss says so (`result: null`).
  // A stored (stale) answer is still an answer: it is shown with its age.
  const peeked = peek ? await getCachedOnly(cacheArgs, { allowStale: true }) : null;
  // A read-only view (no provider allowed) is answered from what is stored, fresh or stale; nothing stored = `missing`.
  const readOnly = !peek && !providerAllowed;
  // The exact question first; else the newest saved answer to the same question with an older moving part (month window, week, exclude list):
  // older saved results stay visible (as stale, with their own date) instead of the page going empty when the window moves.
  const cached = readOnly ? (await getStored(cacheArgs)) ?? (await getOlderSavedAnswer({ section, cacheArgs, months, competitorsQuery, excludeDomains })) : null;
  // The row-level sections (keywords, backlinks, referring domains) are answered from their stored row sets in MongoDB when one exists:
  // paging, sorting, filtering and search are database queries. The NEWEST stored answer wins, so a user's own refresh (which buys a
  // cache entry) is not hidden behind an older collected set.
  const fromDb = readOnly ? await readDatasetSafely({ project, section, query: rankedQuery ?? listQuery ?? rdQuery ?? anchorsQuery ?? dpQuery, now }) : null;
  // A rolled-up view (anchors / top pages from stored backlinks) lacks the provider-only values (rank, spam, breakdowns), so a provider-shaped
  // answer collected in the same scan is preferred; row sets simply use the newest.
  const useDb = Boolean(fromDb) && (!cached || cached.fetchedAt.getTime() <= fromDb.capturedAt.getTime() - (fromDb.preferCacheWithinMs ?? 0));
  const stored = useDb ? { payload: fromDb.payload, fetchedAt: fromDb.capturedAt, expiresAt: fromDb.expiresAt, cached: true, stale: fromDb.stale, refreshThrottled: false, dataset: fromDb.dataset } : cached;
  if (!peek && !readOnly && !hasCredentials()) throw new DataForSeoApiError(DATAFORSEO_ERROR.NOT_CONFIGURED);

  const result = peek ? (peeked ?? { payload: null, fetchedAt: null, cached: false, stale: false, refreshThrottled: false })
    : readOnly ? (stored ?? { payload: null, fetchedAt: null, expiresAt: null, cached: false, stale: false, missing: true, refreshThrottled: false })
      : await getOrFetch({
    endpoint: config.endpoint,
    target,
    location: marketSpecific ? market.location_name : '',
    language: marketSpecific ? market.language_name : '',
    variant,
    ttlMs: config.ttlMs,
    refresh,
    fetcher: async () => {
      // Only a REAL call is counted against the user's budget (this function does not run on a cache hit).
      if (rdCountVariant) takeProviderCalls(userId, section === 'rd-rank-buckets' ? RANK_BUCKETS.length : section === 'rd-last-30' ? 2 : 1, { bucket: 'rd-counts', ...RD_COUNT_BUDGET });
      if (tpCalls) takeProviderCalls(userId, tpCalls, { bucket: 'tp-profile', ...TP_PROFILE_BUDGET });
      if (section === 'top-pages-traffic') return buildTrafficPayload({ project, userId, target });
      // Every REAL purchase passes through here, so this is where it is accounted for (project, scan, dataset, timing, counts, reported cost).
      const startedAt = new Date();
      const ledger = { projectId: project._id, scanId, trigger: scanId ? 'scan' : refresh ? 'refresh' : 'read', dataset: section, endpoint: config.endpoint, target, startedAt, requestedRecords: (rankedQuery ?? listQuery ?? rdQuery ?? anchorsQuery ?? dpQuery ?? competitorsQuery)?.limit ?? null };
      try {
        // usage log: charged to this project (and the asking user; a scan without one falls back to the project's owner)
        const out = await withLlmContext({ userId, projectId: project._id }, () => fetchSection(section, { target, market, now, months, query: rankedQuery ?? competitorsQuery ?? bulkQuery ?? backlinksQuery ?? listQuery ?? anchorsQuery ?? rdQuery ?? dpQuery, excludeDomains }));
        LoggerUtil.info('Domain overview: provider call completed', { section, target, cost: out.cost });
        await recordProviderRequest({ ...ledger, success: true, durationMs: Date.now() - startedAt.getTime(), returnedRecords: returnedRecordsOf(out.payload), cost: out.cost });
        return out;
      } catch (err) {
        LoggerUtil.warn('Domain overview: provider call failed', {
          section, target, code: err.code, httpStatus: err.httpStatus ?? null, providerCode: err.providerCode ?? null,
        });
        await recordProviderRequest({ ...ledger, success: false, durationMs: Date.now() - startedAt.getTime(), errorCode: err.code });
        throw err;
      }
    },
  });

  // A REAL purchase (not a cache hit) is appended to the history. Best effort: a failed snapshot never loses the answer just bought.
  if (!peek && !readOnly && !result.cached) {
    await recordSectionSnapshot({
      project, section, target, market, variant, payload: result.payload, fetchedAt: result.fetchedAt, cost: result.cost ?? null, scanId,
      isDefaultView: isDefaultSectionView(section, query),
    });
  }

  return {
    section,
    target,
    market: { location: market.location_name, language: market.language_name },
    fetchedAt: result.fetchedAt ? result.fetchedAt.toISOString() : null,
    cached: result.cached,
    // The provider's reported charge, for a scan's audit trail only (never sent to a browser: the controller does not pass a scanId).
    ...(scanId ? { cost: result.cost ?? null } : {}),
    // Freshness: `stale` = the stored answer is past its freshness deadline (still shown); `missing` = nothing was ever collected.
    stale: Boolean(result.stale),
    missing: Boolean(result.missing),
    expiresAt: result.expiresAt ? new Date(result.expiresAt).toISOString() : null,
    // Which stored row set answered (database-first sections only): its scan, how many rows it holds, the provider's total, and whether it is capped.
    ...(result.dataset ? { source: 'database', dataset: result.dataset } : {}),
    ...(peek ? { peek: true } : {}),
    refreshThrottled: result.refreshThrottled,
    ttlSeconds: Math.round(config.ttlMs / 1000),
    // The window the history covers, so the page knows exactly how much data it was handed (history only).
    ...(range ? { range: { ...(result.savedRange ?? range), months: months ?? HISTORY_MONTHS } } : {}),
    // The page of ranked keywords this response is, as validated (echoed so the browser can check it against what it asked for).
    ...(rankedQuery ? { query: { limit: rankedQuery.limit, offset: rankedQuery.offset, order_by: rankedQuery.orderBy } } : {}),
    // The same for competitors (+ the toggles and how many domains the project excludes), and the domains compared for bulk traffic.
    ...(competitorsQuery ? {
      query: {
        limit: competitorsQuery.limit, offset: competitorsQuery.offset, order_by: competitorsQuery.orderBy,
        exclude_top_domains: competitorsQuery.excludeTopDomains, max_rank_group: competitorsQuery.maxRankGroup, excluded_count: excludeDomains.length,
      },
    } : {}),
    ...(bulkQuery ? { query: { targets: bulkQuery.targets } } : {}),
    ...(listQuery ? { query: { status: listQuery.status, mode: listQuery.mode, limit: listQuery.limit, offset: listQuery.offset, order_by: listQuery.orderBy } } : {}),
    ...(anchorsQuery ? { query: { status: anchorsQuery.status, limit: anchorsQuery.limit, offset: anchorsQuery.offset, order_by: anchorsQuery.orderBy, internal_list_limit: ANCHORS_QUERY.internalListLimit } } : {}),
    ...(rdQuery ? { query: { status: rdQuery.status, dofollow: rdQuery.dofollow, limit: rdQuery.limit, offset: rdQuery.offset, order_by: rdQuery.orderBy, internal_list_limit: REFERRING_DOMAINS_QUERY.internalListLimit } } : {}),
    ...(dpQuery ? { query: { status: DOMAIN_PAGES_QUERY.status, limit: dpQuery.limit, offset: dpQuery.offset, order_by: dpQuery.orderBy, internal_list_limit: DOMAIN_PAGES_QUERY.internalListLimit } } : {}),
    ...(backlinksQuery ? { query: { status: backlinksQuery.status, dofollow: backlinksQuery.dofollow } } : {}),
    result: result.payload,
  };
}

const HISTORY_VARIANT = /^(\d{4})-(\d{2})-01\.\.(\d{4})-(\d{2})-01$/;
const windowMonths = (variant) => {
  const m = HISTORY_VARIANT.exec(variant);
  return m ? (Number(m[3]) - Number(m[1])) * 12 + Number(m[4]) - Number(m[2]) : null;
};

/** The newest saved answer whose key differs only in the part that moves by itself; null when there is none. Reads MongoDB only. */
async function getOlderSavedAnswer({ section, cacheArgs, months, competitorsQuery, excludeDomains }) {
  if (section === 'history') {
    // A window at least as long as the one asked for (the page slices it), else the longest that is saved.
    const wanted = months ?? HISTORY_MONTHS;
    const hit = (await getNewestStoredVariant(cacheArgs, (v) => (windowMonths(v) ?? 0) >= wanted)) ?? (await getNewestStoredVariant(cacheArgs, (v) => windowMonths(v) !== null));
    if (!hit) return null;
    const [date_from, date_to] = hit.variant.split('..');
    return { ...hit, savedRange: { date_from, date_to } };
  }
  if (section === 'rd-last-30') return getNewestStoredVariant(cacheArgs, (v) => /^new\+lost\|since/i.test(v));
  if (section === 'competitors') {
    // Same view, saved with an earlier exclude list: the domains excluded since then are taken out here.
    const prefix = `${competitorsQuery.variant}|x:`.toLowerCase();
    const hit = await getNewestStoredVariant(cacheArgs, (v) => v.toLowerCase().startsWith(prefix));
    if (!hit) return null;
    const excluded = new Set(excludeDomains.map((d) => String(d).toLowerCase()));
    const items = (hit.payload?.items ?? []).filter((i) => !excluded.has(String(i?.domain ?? '').toLowerCase()));
    const removed = (hit.payload?.items ?? []).length - items.length;
    const total = hit.payload?.totalCount;
    return { ...hit, payload: { ...hit.payload, items, totalCount: typeof total === 'number' ? Math.max(0, total - removed) : total } };
  }
  return null;
}

/** A stored-dataset read that fails (database hiccup, a request shape the stored rows cannot represent) falls back to the cache path instead of failing the page. */
async function readDatasetSafely(args) {
  try {
    return await readFromDatabase(args);
  } catch (err) {
    LoggerUtil.warn('Stored dataset read failed; falling back to the cache', { section: args.section, error: err?.message });
    return null;
  }
}

/** Is `query` the section's default view (the one a scan collects and the dashboard shows)? Sections without a query have one view only. */
function isDefaultSectionView(section, query) {
  if (!query) return true;
  if (section === 'ranked-keywords') return query.variant === parseRankedKeywordsQuery({}).variant;
  if (section === 'competitors') return query.variant === parseCompetitorsQuery({}).variant;
  if (section === 'backlinks') return query.variant === parseBacklinksQuery({}).variant;
  return false;
}

/** The sections My Competitors enrichment may ask for about ANY domain (a competitor). Both are plain, one-call sections. */
export const DOMAIN_SECTIONS = Object.freeze(['rank-overview', 'backlinks']);

/**
 * One Domain Overview section for an ARBITRARY clean domain (a competitor), through exactly the same cache, provider code and cache
 * keys as getDomainOverviewSection - so the Domain Overview, the Competitors page and enrichment never buy the same answer twice. The
 * market is passed in (the project's, see resolveMarket). `onProviderCall` runs only when a REAL call is about to be bought (inside the
 * cache's fetcher, which does not run on a hit): that is where a caller reserves budget. A throw there cancels the call.
 * Resolves to { payload, fetchedAt, cached, cost } - `cost` is the provider's charge for THIS call, null on a cache hit.
 */
export async function getSectionForDomain({ domain, market, section, refresh = false, onProviderCall = null }) {
  if (!DOMAIN_SECTIONS.includes(section)) throw new ValidationFailure('section', `getSectionForDomain supports ${DOMAIN_SECTIONS.join(', ')} only`);
  if (!hasCredentials()) throw new DataForSeoApiError(DATAFORSEO_ERROR.NOT_CONFIGURED);
  const config = SECTIONS[section];
  const marketSpecific = section === 'rank-overview';
  const query = section === 'backlinks' ? parseBacklinksQuery({}) : undefined;
  let cost = null;
  const result = await getOrFetch({
    endpoint: config.endpoint,
    target: domain,
    location: marketSpecific ? market.location_name : '',
    language: marketSpecific ? market.language_name : '',
    variant: query?.variant ?? '',
    ttlMs: config.ttlMs,
    refresh,
    fetcher: async () => {
      if (onProviderCall) await onProviderCall();
      try {
        const out = await fetchSection(section, { target: domain, market, now: new Date(), query });
        cost = out.cost ?? null;
        LoggerUtil.info('Domain overview: provider call completed', { section, target: domain, cost, purpose: 'competitor-enrichment' });
        return out;
      } catch (err) {
        LoggerUtil.warn('Domain overview: provider call failed', { section, target: domain, code: err.code, httpStatus: err.httpStatus ?? null, providerCode: err.providerCode ?? null, purpose: 'competitor-enrichment' });
        throw err;
      }
    },
  });
  return { payload: result.payload, fetchedAt: result.fetchedAt, cached: result.cached, cost };
}

/** The Quick Audit's "Keywords on page 1" request: the top 10 keywords in positions 1-10, most traffic first (owner, 2026-12-18). */
export const QUICK_AUDIT_KEYWORDS_LIMIT = 10;
const quickAuditKeywordsQuery = () => parseRankedKeywordsQuery({
  limit: String(QUICK_AUDIT_KEYWORDS_LIMIT),
  filters: JSON.stringify([['ranked_serp_element.serp_item.rank_group', '<=', 10]]),
});

/**
 * The keywords a domain ranks for on Google's page 1 (positions 1-10), for the public Quick Audit. Same cache, provider code and
 * cache key as the Organic Keywords page asking the same question, so the same domain is never bought twice within the TTL.
 * The payload is the ranked-keywords one: { totalCount, metrics (totals of the PAGE-1 rows), items }.
 * Resolves to { payload, fetchedAt, cached, cost } - `cost` null on a cache hit.
 */
export async function getPageOneKeywords({ domain, market, refresh = false }) {
  if (!hasCredentials()) throw new DataForSeoApiError(DATAFORSEO_ERROR.NOT_CONFIGURED);
  const config = SECTIONS['ranked-keywords'];
  const query = quickAuditKeywordsQuery();
  let cost = null;
  const result = await getOrFetch({
    endpoint: config.endpoint,
    target: domain,
    location: market.location_name,
    language: market.language_name,
    variant: query.variant,
    ttlMs: config.ttlMs,
    refresh,
    fetcher: async () => {
      try {
        const out = await fetchSection('ranked-keywords', { target: domain, market, now: new Date(), query });
        cost = out.cost ?? null;
        LoggerUtil.info('Domain overview: provider call completed', { section: 'ranked-keywords', target: domain, cost, purpose: 'quick-audit-keywords' });
        return out;
      } catch (err) {
        LoggerUtil.warn('Domain overview: provider call failed', { section: 'ranked-keywords', target: domain, code: err.code, httpStatus: err.httpStatus ?? null, providerCode: err.providerCode ?? null, purpose: 'quick-audit-keywords' });
        throw err;
      }
    },
  });
  return { payload: result.payload, fetchedAt: result.fetchedAt, cached: result.cached, cost };
}

/**
 * The keywords the PROJECT and ONE competitor both rank for (My Competitors enrichment), through the same cache and provider code. Cached
 * per (competitor, project, market): the market is part of the key because rankings differ per country / language. `onProviderCall` runs
 * only when a real call is about to be bought. Resolves to { payload: { sharedTotal, keywords }, fetchedAt, cached, cost }.
 */
export async function getHeadToHead({ projectDomain, domain, market, refresh = false, onProviderCall = null }) {
  if (!projectDomain || !domain || projectDomain === domain) throw new ValidationFailure('domain', 'A head-to-head needs two different domains.');
  if (!hasCredentials()) throw new DataForSeoApiError(DATAFORSEO_ERROR.NOT_CONFIGURED);
  const config = SECTIONS['head-to-head'];
  let cost = null;
  const result = await getOrFetch({
    endpoint: config.endpoint,
    target: domain,
    location: market.location_name,
    language: market.language_name,
    variant: `vs:${projectDomain}:k${HEAD_TO_HEAD.keywordLimit}`,
    ttlMs: config.ttlMs,
    refresh,
    fetcher: async () => {
      if (onProviderCall) await onProviderCall();
      try {
        const out = await fetchSection('head-to-head', { target: domain, market, now: new Date(), query: { projectDomain } });
        cost = out.cost ?? null;
        LoggerUtil.info('Domain overview: provider call completed', { section: 'head-to-head', target: domain, cost, purpose: 'competitor-enrichment' });
        return out;
      } catch (err) {
        LoggerUtil.warn('Domain overview: provider call failed', { section: 'head-to-head', target: domain, code: err.code, httpStatus: err.httpStatus ?? null, providerCode: err.providerCode ?? null, purpose: 'competitor-enrichment' });
        throw err;
      }
    },
  });
  return { payload: result.payload, fetchedAt: result.fetchedAt, cached: result.cached, cost };
}

/**
 * The traffic per page, built from ONE ranked-keywords call (the Organic Keywords section: the same cached entry its "export all" uses, so
 * a project that has already looked at its keywords buys nothing). Keywords are grouped by NORMALISED url; the answer says how many keywords
 * the domain has in all and whether the 1,000 that were read are all of them. Resolves to the { payload, cost } the cache stores.
 */
async function buildTrafficPayload({ project, userId, target }) {
  const keywords = await getDomainOverviewSection({
    project,
    section: 'ranked-keywords',
    query: parseRankedKeywordsQuery({ limit: String(TOP_PAGES_TRAFFIC.limit), order_by: TOP_PAGES_TRAFFIC.orderBy }),
    userId,
  });
  const items = keywords.result?.items ?? [];
  const keywordsTotal = typeof keywords.result?.totalCount === 'number' ? keywords.result.totalCount : null;
  return {
    payload: {
      byUrl: buildTrafficByUrl(items, target),
      meta: { rows: items.length, keywordsTotal, truncated: keywordsTotal !== null && keywordsTotal > items.length },
    },
    cost: null,
  };
}
