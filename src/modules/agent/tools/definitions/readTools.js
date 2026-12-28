/**
 * The v1 READ tools. They only read: Odito's own stored data (issues, crawl, reviews), the Bridge readers Phase 2's
 * writers use (GET /seo/{postId}, GET /faq-schema/{postId}), and Google Search Console (Search Analytics, URL
 * Inspection). None of them writes to a site or to Google.
 *
 * Every dependency is injectable (createReadTools(deps)) so tests run with no database, WordPress or Google. The
 * defaults import their modules lazily, on first call.
 *
 * Site text: every value that came from the site, the crawl or a reviewer is listed in siteTextFields and wrapped by
 * runTool. Structured values (detected/expected values can be objects) are serialized to text FIRST, so nothing from
 * the site reaches the model unwrapped. URLs are returned as normalized URL strings (http(s) only, percent-encoded) so
 * the model can pass them back to other tools; anything that is not a valid http(s) URL is dropped.
 */
import crypto from 'node:crypto';
import mongoose from 'mongoose';
import { refusal } from '../refusal.js';
import { toolConfig } from '../toolConfig.js';

const S = (maxLength, extra = {}) => ({ type: 'string', maxLength, ...extra });
const URL_INPUT = S(2048, { description: 'An absolute http(s) URL of a page on this project\'s website.' });
const obj = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });

const SEVERITIES = ['critical', 'high', 'medium', 'low'];
const SEVERITY_RANK = { critical: 0, high: 1, medium: 2, low: 3 };
const MAX_IMAGES = 100;
const MAX_FAQ_PAIRS = 20;
const BRIDGE_READ_MIN_VERSION = '1.5.0';

/** A normalized http(s) URL string, or null. */
export function safeUrl(value) {
  if (typeof value !== 'string' || !value || value.length > 2048) return null;
  try {
    const u = new URL(value);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.href : null;
  } catch { return null; }
}

/** Text form of a stored value (strings as they are; objects/arrays as compact JSON, capped), or null. */
export function textOf(value, max = 1000) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  try { const s = JSON.stringify(value); return s.length > max ? `${s.slice(0, max)}…` : s; } catch { return null; }
}

// Python workers write datetime.utcnow().isoformat(): UTC with NO zone suffix, which JavaScript would read as LOCAL
// time. A date-time string without a zone is therefore read as UTC.
const NAIVE_DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/;
export const isoOrNull = (d) => {
  if (!d) return null;
  const t = new Date(typeof d === 'string' && NAIVE_DATE_TIME.test(d) ? `${d}Z` : d);
  return Number.isNaN(t.getTime()) ? null : t.toISOString();
};
const num = (v, digits = null) => { const n = Number(v); if (!Number.isFinite(n)) return 0; return digits === null ? n : Number(n.toFixed(digits)); };

/** read_search_console cache key: every request parameter that changes Google's answer (the project is a separate key). */
export function searchConsoleCacheKey({ siteUrl, pageUrl, days, rowLimit }) {
  const material = JSON.stringify({ siteUrl, dimension: pageUrl ? 'query' : 'page', pageUrl: pageUrl || null, days, rowLimit });
  return crypto.createHash('sha256').update(material).digest('hex');
}

/** The same page with and without a trailing slash (crawl URLs are stored as crawled). */
export function urlVariants(url) {
  const u = new URL(url);
  const out = new Set([u.href]);
  if (u.pathname !== '/' && !u.search) out.add(u.href.endsWith('/') ? u.href.slice(0, -1) : `${u.href}/`);
  return [...out];
}

// ── default dependencies (lazy) ─────────────────────────────────────────────────────────────────────────────────────
const oid = (id) => new mongoose.Types.ObjectId(String(id));

/** "internal_pages" -> /^internal[ _-]+pages$/i, so it matches the stored "Internal Pages" (letters/underscores only). */
export function categoryMatcher(category) {
  const words = String(category).toLowerCase().split('_').filter((w) => /^[a-z]+$/.test(w));
  return words.length ? new RegExp(`^${words.join('[ _-]+')}$`, 'i') : String(category);
}

export const defaultReadDeps = Object.freeze({
  async findIssues({ projectId, severity, category, pageUrls, limit }) {
    const match = { projectId: oid(projectId), status: { $ne: 'excluded' } };
    if (severity) match.severity = severity;
    // Stored categories are words like "Content" or "Internal Pages"; the tool takes lower_snake_case (content, internal_pages).
    if (category) match.category = categoryMatcher(category);
    if (pageUrls) match.page_url = { $in: pageUrls };
    const rank = { $switch: { branches: SEVERITIES.map((s, i) => ({ case: { $eq: ['$severity', s] }, then: i })), default: 9 } };
    const coll = mongoose.connection.db.collection('seo_page_issues');
    const [docs, total] = await Promise.all([
      coll.aggregate([
        { $match: match },
        { $addFields: { _rank: rank } },
        { $sort: { _rank: 1, created_at: -1 } },
        { $limit: limit },
        { $project: { issue_code: 1, rule_id: 1, severity: 1, category: 1, page_url: 1, issue_message: 1, detected_value: 1, expected_value: 1 } },
      ]).toArray(),
      coll.countDocuments(match),
    ]);
    return { docs, total };
  },
  async findCrawledPage({ projectId, pageUrls }) {
    return mongoose.connection.db.collection('seo_page_data').findOne(
      { projectId: oid(projectId), url: { $in: pageUrls } },
      { projection: { url: 1, images: 1, scraped_at: 1, scrapedAt: 1 } },
    );
  },
  /** The newest crawl record of one page with its text (read_crawled_page). The full HTML is never read. */
  async findCrawledPageContent({ projectId, pageUrls }) {
    return mongoose.connection.db.collection('seo_page_data').findOne(
      { projectId: oid(projectId), url: { $in: pageUrls } },
      {
        sort: { _id: -1 },
        projection: { url: 1, title: 1, 'meta_tags.description': 1, canonical: 1, html_lang: 1, 'content.headings': 1, 'content.text': 1, 'content.word_count': 1, images: 1, scraped_at: 1, scrapedAt: 1 },
      },
    );
  },
  async wordPressConnection(projectId) {
    const { default: wordPressService } = await import('../../../external_integration/service/wordPressService.js');
    return wordPressService.getHydratedConnectionOrThrow(projectId);
  },
  async bridge() {
    return (await import('../../../external_integration/service/oditoSeoBridgeService.js')).default;
  },
  async bridgeAtLeast(version, min) {
    const { isVersionAtLeast } = await import('../../../external_integration/service/seoBridgeVersion.js');
    return isVersionAtLeast(version, min, { unknownIs: true });
  },
  async searchConsoleConnection(userId, projectId) {
    const { default: GoogleConnection } = await import('../../../app_user/model/GoogleConnection.js');
    return GoogleConnection.findActiveConnection(userId, projectId, 'search_console');
  },
  async searchConsole() {
    return import('../../../../services/google/search_console/searchConsoleService.js');
  },
  searchConsoleCache: Object.freeze({
    async get(projectId, key) {
      const { default: Cache } = await import('../../model/AgentSearchConsoleCache.js');
      return Cache.findOne({ projectId: oid(projectId), key }).lean();
    },
    async put(projectId, key, result, fetchedAt, expiresAt) {
      const { default: Cache } = await import('../../model/AgentSearchConsoleCache.js');
      await Cache.updateOne({ projectId: oid(projectId), key }, { $set: { result, fetchedAt, expiresAt } }, { upsert: true });
    },
  }),
  indexCache: Object.freeze({
    async get(projectId, url) {
      const { default: Cache } = await import('../../model/AgentIndexStatusCache.js');
      return Cache.findOne({ projectId: oid(projectId), url }).lean();
    },
    async put(projectId, url, result, fetchedAt) {
      const { default: Cache } = await import('../../model/AgentIndexStatusCache.js');
      await Cache.updateOne({ projectId: oid(projectId), url }, { $set: { result, fetchedAt } }, { upsert: true });
    },
    async countSince(projectId, since) {
      const { default: Cache } = await import('../../model/AgentIndexStatusCache.js');
      return Cache.countDocuments({ projectId: oid(projectId), fetchedAt: { $gte: since } });
    },
  }),
  async businessLocationId(userId, projectId) {
    const { default: GoogleConnection } = await import('../../../app_user/model/GoogleConnection.js');
    const c = await GoogleConnection.findOne({ user_id: userId, project_id: projectId, purpose: 'business_profile', status: 'active' }, { business_location_id: 1 }).lean();
    return c?.business_location_id || null;
  },
  async findReviews({ projectId, locationId, unrepliedOnly, limit }) {
    const { default: Review } = await import('../../../app_user/model/BusinessProfileReview.js');
    const filter = { project_id: oid(projectId), business_location_id: locationId, is_deleted: false };
    if (unrepliedOnly) filter.$or = [{ 'reply.comment': null }, { 'reply.comment': '' }, { reply: { $exists: false } }];
    return Review.find(filter, { star_rating: 1, comment: 1, review_create_time: 1, reply: 1 })
      .sort({ review_create_time: -1 }).limit(limit).lean();
  },
  now: () => new Date(),
});

// ── tools ───────────────────────────────────────────────────────────────────────────────────────────────────────────
export function createReadTools(overrides = {}, { config = toolConfig() } = {}) {
  const d = {
    ...defaultReadDeps, ...overrides,
    indexCache: { ...defaultReadDeps.indexCache, ...(overrides.indexCache || {}) },
    searchConsoleCache: { ...defaultReadDeps.searchConsoleCache, ...(overrides.searchConsoleCache || {}) },
  };

  const readIssues = {
    name: 'read_issues',
    description: 'Lists open SEO issues Odito found when it last crawled this project\'s site, most severe first. Filter by severity, category or one page URL. Use it to decide what to fix. It reads stored crawl results only (it does not re-crawl), and it cannot change anything.',
    kind: 'read',
    risk: 'low',
    requires: [],
    inputSchema: obj({
      severity: { type: 'string', enum: SEVERITIES },
      category: S(40, { pattern: '^[a-z_]+$', description: 'e.g. content, images, schema, eeat, accessibility, internal_pages' }),
      pageUrl: URL_INPUT,
      limit: { type: 'integer', minimum: 1, maximum: 50, default: 20 },
    }),
    urlFields: { pageUrl: 'site' },
    outputFields: ['issues', 'returned', 'total'],
    siteTextFields: ['issues[].issue_message', 'issues[].detected_value', 'issues[].expected_value'],
    maxResultChars: 16_000,
    async handler(ctx, input, call) {
      const limit = input.limit ?? 20;
      const { docs, total } = await d.findIssues({
        projectId: ctx.projectId, severity: input.severity, category: input.category,
        pageUrls: call.urls.pageUrl ? urlVariants(call.urls.pageUrl) : null, limit,
      });
      const issues = docs.map((i) => ({
        issue_code: textOf(i.issue_code, 100),
        rule_id: textOf(i.rule_id, 100),
        severity: SEVERITY_RANK[i.severity] !== undefined ? i.severity : null,
        category: textOf(i.category, 40),
        page_url: safeUrl(i.page_url),
        issue_message: textOf(i.issue_message),
        detected_value: textOf(i.detected_value),
        expected_value: textOf(i.expected_value),
      }));
      return { issues, returned: issues.length, total };
    },
  };

  const readPageSeo = {
    name: 'read_page_seo',
    description: 'Reads one page\'s current SEO values live from WordPress through the Odito plugin: meta title, meta description, canonical and the FAQ schema Odito manages. Also lists the page\'s images and their alt text as seen in Odito\'s last crawl. Use it before proposing a change, to see the current value. It cannot change anything.',
    kind: 'read',
    risk: 'low',
    requires: ['bridge'],
    inputSchema: obj({ pageUrl: URL_INPUT }, ['pageUrl']),
    urlFields: { pageUrl: 'post' },
    outputFields: ['pageUrl', 'postId', 'postType', 'seoPlugin', 'title', 'metaDescription', 'canonical', 'faqPairs', 'images', 'imagesSource', 'imagesCrawledAt'],
    siteTextFields: ['title', 'metaDescription', 'canonical', 'faqPairs[].question', 'faqPairs[].answer', 'images[].alt'],
    maxResultChars: 16_000,
    async handler(ctx, input, call) {
      const target = call.targets.pageUrl;
      const pageUrl = call.urls.pageUrl;
      // The per-post SEO reader the agent writers use exists from Bridge 1.5.0 (an unknown version is tried).
      const version = ctx.connections.wordpress?.bridgeVersion;
      if (version && !(await d.bridgeAtLeast(version, BRIDGE_READ_MIN_VERSION))) throw refusal('NOT_AVAILABLE', 'This tool needs a newer version of the Odito plugin on the site.');
      const [connection, bridge] = await Promise.all([d.wordPressConnection(ctx.projectId), d.bridge()]);
      const [seo, faq, crawled] = await Promise.all([
        bridge.readSeoData(connection, target.id),
        bridge.readFaqSchema(connection, target.id),
        d.findCrawledPage({ projectId: ctx.projectId, pageUrls: urlVariants(pageUrl) }),
      ]);
      const images = Array.isArray(crawled?.images) ? crawled.images.slice(0, MAX_IMAGES).map((img) => ({
        src: safeUrl(img?.src),
        alt: typeof img?.alt === 'string' ? img.alt : null,
        altState: textOf(img?.alt_state, 20),
        attachmentId: Number.isInteger(Number(img?.wp_attachment_id)) && img?.wp_attachment_id != null ? Number(img.wp_attachment_id) : null,
      })).filter((img) => img.src) : [];
      return {
        pageUrl,
        postId: target.id,
        postType: target.type,
        seoPlugin: textOf(seo?.provider, 40),
        title: textOf(seo?.fields?.title ?? null),
        metaDescription: textOf(seo?.fields?.meta_description ?? null),
        canonical: textOf(seo?.fields?.canonical ?? null),
        faqPairs: (faq?.pairs || []).slice(0, MAX_FAQ_PAIRS).map((p) => ({ question: textOf(p.question), answer: textOf(p.answer) })),
        images,
        imagesSource: crawled ? 'crawl' : 'not_crawled',
        // The crawler stores scraped_at (ISO string) and/or scrapedAt; partial crawl records have neither.
        imagesCrawledAt: isoOrNull(crawled?.scraped_at || crawled?.scrapedAt) || 'unknown',
      };
    },
  };

  // Needs nothing connected: Odito's own crawl. Without WordPress this is how the agent sees a page before suggesting a
  // title, meta description, alt text or FAQ (run 6b10190b… could not read the page and suggested nothing).
  const readCrawledPage = {
    name: 'read_crawled_page',
    description: 'Reads one page as Odito\'s last site crawl saw it: title, meta description, canonical, language, headings, the start of the visible text, word count and the images with their alt text. Needs no WordPress connection. Use it to understand what a page is about before suggesting a title, meta description, alt text or FAQ. The values are from the crawl date shown (crawledAt), not live. It cannot change anything.',
    kind: 'read',
    risk: 'low',
    requires: [],
    inputSchema: obj({ pageUrl: URL_INPUT }, ['pageUrl']),
    urlFields: { pageUrl: 'site' },
    outputFields: ['pageUrl', 'found', 'crawledAt', 'language', 'title', 'metaDescription', 'canonical', 'headings', 'text', 'textTruncated', 'wordCount', 'images'],
    siteTextFields: ['title', 'metaDescription', 'canonical', 'headings[]', 'text', 'images[].alt'],
    maxResultChars: 12_000,
    async handler(ctx, input, call) {
      const pageUrl = call.urls.pageUrl;
      const page = await d.findCrawledPageContent({ projectId: ctx.projectId, pageUrls: urlVariants(pageUrl) });
      if (!page) return { pageUrl, found: false, crawledAt: null, language: null, title: null, metaDescription: null, canonical: null, headings: [], text: null, textTruncated: false, wordCount: 0, images: [] };
      const md = page.meta_tags?.description;
      const rawText = typeof page.content?.text === 'string' ? page.content.text.replace(/\s+/g, ' ').trim() : '';
      const headings = (Array.isArray(page.content?.headings) ? page.content.headings : []).slice(0, 25)
        .map((h) => (typeof h === 'string' ? h : textOf(h?.text ?? h?.content ?? h, 200))).filter(Boolean).map((h) => h.slice(0, 200));
      return {
        pageUrl,
        found: true,
        crawledAt: isoOrNull(page.scraped_at || page.scrapedAt) || 'unknown',
        language: textOf(page.html_lang, 20),
        title: textOf(page.title ?? null, 300),
        metaDescription: textOf(Array.isArray(md) ? (md[0] ?? null) : (md ?? null), 500),
        canonical: textOf(page.canonical ?? null, 500),
        headings,
        text: rawText ? rawText.slice(0, config.crawledTextMaxChars || 3000) : null,
        textTruncated: rawText.length > (config.crawledTextMaxChars || 3000),
        wordCount: num(page.content?.word_count),
        images: (Array.isArray(page.images) ? page.images : []).slice(0, 30).map((img) => ({ src: safeUrl(img?.src), alt: typeof img?.alt === 'string' ? img.alt : null })).filter((img) => img.src),
      };
    },
  };

  const searchConsoleOrUnavailable = async (ctx) => {
    // The property comes from the stored connection (the one the user selected), never from input.
    const connection = await d.searchConsoleConnection(ctx.userId, ctx.projectId);
    const siteUrl = connection?.search_console_site_url || null;
    if (!connection || !siteUrl) throw refusal('NOT_AVAILABLE');
    return { connection, siteUrl };
  };

  const readSearchConsole = {
    name: 'read_search_console',
    description: 'Reads Google Search Console performance (clicks, impressions, CTR, average position) for the last 7, 28 or 90 days. With pageUrl it returns that page\'s top search queries; without it, the site\'s top pages. Google data lags 2-3 days. Use it to pick pages worth improving. It cannot change anything.',
    kind: 'read',
    risk: 'low',
    requires: ['search_console'],
    inputSchema: obj({
      pageUrl: URL_INPUT,
      days: { type: 'integer', enum: [7, 28, 90] },
      limit: { type: 'integer', minimum: 1, maximum: 50, default: 25 },
    }, ['days']),
    urlFields: { pageUrl: 'site' },
    outputFields: ['dimension', 'pageUrl', 'days', 'dateRange', 'rows', 'cached', 'fetchedAt'],
    siteTextFields: ['rows[].key'],
    maxResultChars: 12_000,
    async handler(ctx, input, call) {
      const { connection, siteUrl } = await searchConsoleOrUnavailable(ctx);
      const rowLimit = input.limit ?? 25;
      const pageUrl = call.urls.pageUrl || null;

      // Reuse a recent identical request (same project, property, dimension, page, days, limit): no Google call.
      const minutes = config.searchConsoleCacheMinutes;
      const now = d.now();
      const key = searchConsoleCacheKey({ siteUrl, pageUrl, days: input.days, rowLimit });
      if (minutes > 0) {
        const hit = await d.searchConsoleCache.get(ctx.projectId, key);
        if (hit && new Date(hit.expiresAt).getTime() > now.getTime()) return { ...hit.result, cached: true, fetchedAt: isoOrNull(hit.fetchedAt) };
      }

      const sc = await d.searchConsole();
      let rows; let dateRange;
      if (pageUrl) {
        const r = await sc.getSearchConsoleBreakdownData(connection, siteUrl, 'query', { days: input.days, rowLimit, pageUrl });
        rows = (r.data || []).map((x) => ({ key: textOf(x.dimension_value, 500), clicks: num(x.clicks), impressions: num(x.impressions), ctr: num(x.ctr, 4), position: num(x.position, 1) }));
        dateRange = r.date_range || null;
      } else {
        const r = await sc.getSearchConsolePerformanceData(connection, siteUrl, { days: input.days, dimensions: ['page'], rowLimit });
        rows = (r.data || []).map((x) => ({ key: safeUrl(x.page_url) || textOf(x.page_url, 500), clicks: num(x.clicks), impressions: num(x.impressions), ctr: num(x.ctr, 4), position: num(x.position, 1) }));
        dateRange = r.date_range || null;
      }
      const result = { dimension: pageUrl ? 'query' : 'page', pageUrl, days: input.days, dateRange, rows: rows.slice(0, rowLimit) };
      if (minutes > 0) await d.searchConsoleCache.put(ctx.projectId, key, result, now, new Date(now.getTime() + minutes * 60 * 1000));
      return { ...result, cached: false, fetchedAt: now.toISOString() };
    },
  };

  const readIndexStatus = {
    name: 'read_index_status',
    description: 'Shows whether Google has indexed one page, from the Search Console URL Inspection API: verdict, coverage state, indexing state, last crawl time and the canonical Google chose. Results are cached for 24 hours per URL and real inspections are limited per day, so do not inspect pages you do not need. It cannot request indexing or change anything.',
    kind: 'read',
    risk: 'low',
    requires: ['search_console'],
    inputSchema: obj({ pageUrl: URL_INPUT }, ['pageUrl']),
    urlFields: { pageUrl: 'site' },
    outputFields: ['pageUrl', 'verdict', 'coverageState', 'indexingState', 'pageFetchState', 'robotsTxtState', 'lastCrawlTime', 'googleCanonical', 'userCanonical', 'cached', 'fetchedAt'],
    siteTextFields: ['coverageState', 'googleCanonical', 'userCanonical'],
    maxResultChars: 4_000,
    async handler(ctx, input, call) {
      const pageUrl = call.urls.pageUrl;
      const now = d.now();
      const hit = await d.indexCache.get(ctx.projectId, pageUrl);
      const fresh = hit && now.getTime() - new Date(hit.fetchedAt).getTime() < 24 * 60 * 60 * 1000;
      if (fresh) return { pageUrl, ...hit.result, cached: true, fetchedAt: isoOrNull(hit.fetchedAt) };

      const used = await d.indexCache.countSince(ctx.projectId, new Date(now.getTime() - 24 * 60 * 60 * 1000));
      if (used >= config.maxIndexInspectionsPerDay) throw refusal('LIMIT_REACHED', undefined, { details: { limit: 'index_inspections_per_day', retryAfterSeconds: 3600 } });

      const { connection, siteUrl } = await searchConsoleOrUnavailable(ctx);
      const sc = await d.searchConsole();
      const r = await sc.inspectSearchConsoleUrl(connection, siteUrl, pageUrl);
      const result = {
        verdict: textOf(r.verdict, 40) || 'UNKNOWN',
        coverageState: textOf(r.coverage_state, 200),
        indexingState: textOf(r.indexing_state, 60),
        pageFetchState: textOf(r.page_fetch_state, 60),
        robotsTxtState: textOf(r.robots_txt_state, 60),
        lastCrawlTime: isoOrNull(r.last_crawl_time),
        googleCanonical: safeUrl(r.google_canonical) || textOf(r.google_canonical, 500),
        userCanonical: safeUrl(r.user_canonical) || textOf(r.user_canonical, 500),
      };
      await d.indexCache.put(ctx.projectId, pageUrl, result, now);
      return { pageUrl, ...result, cached: false, fetchedAt: now.toISOString() };
    },
  };

  const readReviews = {
    name: 'read_reviews',
    description: 'Lists Google Business Profile reviews for this project\'s connected location, newest first, from Odito\'s last review sync (not live from Google). Each has an id, star rating, text, date and whether the business already replied. Use it to find reviews that need a reply. It cannot post or change anything.',
    kind: 'read',
    risk: 'low',
    requires: ['business_profile'],
    inputSchema: obj({
      unrepliedOnly: { type: 'boolean', default: false },
      limit: { type: 'integer', minimum: 1, maximum: 20, default: 10 },
    }),
    outputFields: ['reviews', 'returned'],
    siteTextFields: ['reviews[].text'],
    maxResultChars: 12_000,
    async handler(ctx, input) {
      const locationId = await d.businessLocationId(ctx.userId, ctx.projectId);
      if (!locationId) throw refusal('NOT_AVAILABLE');
      const docs = await d.findReviews({ projectId: ctx.projectId, locationId, unrepliedOnly: !!input.unrepliedOnly, limit: input.limit ?? 10 });
      const reviews = docs.map((r) => ({
        reviewId: String(r._id),
        rating: Number.isInteger(r.star_rating) ? r.star_rating : null,
        text: typeof r.comment === 'string' && r.comment ? r.comment : null,
        date: isoOrNull(r.review_create_time),
        hasReply: !!(r.reply && typeof r.reply.comment === 'string' && r.reply.comment.trim()),
      }));
      return { reviews, returned: reviews.length };
    },
  };

  return Object.freeze([readIssues, readPageSeo, readCrawledPage, readSearchConsole, readIndexStatus, readReviews]);
}

export default createReadTools;
