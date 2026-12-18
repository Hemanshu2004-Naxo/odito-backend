/**
 * wixService: a project's Wix connection (connect / status / test / disconnect) and the homepage SEO editor's reads.
 * Writes never happen here: an edit becomes an AgentChange through the shared change service (propose -> the person
 * approves it in the approval card -> execute -> verify -> undo), with the Wix writer
 * (agent/tools/writers/wixHomepageSeoWriter.js).
 *
 * Secrets: the API key is accepted once (connect), stored encrypted (WixConnection), decrypted only to build the
 * request headers in wixApi.js, and never returned, logged or placed in an error. Status responses carry only the
 * last 4 characters.
 */
import WixConnection from '../model/WixConnection.js';
import { wixApi as defaultApi } from './wixApi.js';
import {
  matchHomepage, parseHead, reconcileDraftAndLive, explainConflicts, titleAndDescription, normText, WixTagError,
  WIX_ITEM_TYPES, buildPageIndex, findInIndex, sameUrl,
  canonicalAndRobots, robotsFlags, effectiveRobots, indexingNotes,
} from './wixSeoTags.js';
import { fetchRenderedHtml } from '../content/renderedHtml.js';

export const WIX_TOOL = 'wix_homepage_seo';
/** Any other page Odito can write on Wix: a static page, a blog post or a store product (by its Wix item). */
export const WIX_PAGE_TOOL = 'wix_page_seo';
export const WIX_TOOLS = Object.freeze([WIX_TOOL, WIX_PAGE_TOOL]);
// The page index is rebuilt for an unknown page at most this often (each rebuild lists every item type).
const INDEX_REFRESH_MS = 5 * 60 * 1000;
const MAX_GET_FALLBACK = 60;

export class WixServiceError extends Error {
  constructor(code, message, statusCode = 400, details = null) {
    super(message);
    this.name = 'WixServiceError';
    this.code = code;
    this.statusCode = statusCode;
    this.details = details;
  }
}

// A Wix site ID is a GUID (Dashboard URL: manage.wix.com/dashboard/<site-id>/...).
const SITE_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const API_KEY_RE = /^[\x21-\x7e]{20,4000}$/; // printable, no whitespace

function fromWixError(error) {
  if (error instanceof WixServiceError) return error;
  if (error instanceof WixTagError) return new WixServiceError(error.code, error.message, 422, error.details);
  if (error?.name === 'WixApiError') {
    const status = { WIX_UNAUTHORIZED: 401, WIX_PERMISSION_DENIED: 403, WIX_NOT_FOUND: 404, WIX_PAGE_NOT_FOUND: 404, WIX_RATE_LIMITED: 429, WIX_TIMEOUT: 504 }[error.code] || 502;
    return new WixServiceError(error.code, error.message, status, error.wixCode ? { wixCode: error.wixCode } : null);
  }
  if (error?.name === 'RenderedHtmlError') {
    return new WixServiceError('PUBLIC_PAGE_UNREADABLE', `Odito could not read the public homepage (${error.code}). ${error.message}`, 502);
  }
  return new WixServiceError('UNKNOWN_ERROR', 'Something went wrong while talking to Wix.', 502);
}

function toStatusShape(c) {
  if (!c) return { connected: false, status: 'not_connected' };
  return {
    connected: c.status === 'connected',
    saved: true,
    status: c.status,
    siteId: c.site_id,
    apiKeyLast4: c.api_key_last4 || null,
    siteUrl: c.site_url || null,
    homepage: c.homepage?.item_id ? {
      itemId: c.homepage.item_id, url: c.homepage.url, evidence: c.homepage.evidence || [], matchedAt: c.homepage.matched_at || null,
    } : null,
    staticPageCount: c.static_page_count ?? null,
    pageCounts: c.page_counts || null,
    pagesIndexedAt: c.pages_indexed_at || null,
    connectedAt: c.connected_at || null,
    lastTestedAt: c.last_tested_at || null,
    lastError: c.last_error || null,
    lastErrorCode: c.last_error_code || null,
  };
}

const credentialsOf = (connection) => ({ siteId: connection.site_id, apiKey: connection.api_key });

/**
 * @param {{ api?: object, fetchHtml?: Function, Model?: object, changeService?: () => Promise<object>, ChangeModel?: () => Promise<object> }} [deps]
 */
export function createWixService({
  api = defaultApi,
  fetchHtml = (url) => fetchRenderedHtml(url, { siteUrl: url, cacheBust: true }),
  Model = WixConnection,
  changeService = async () => (await import('../../agent/service/changeService.js')).getChangeService(),
  ChangeModel = async () => (await import('../../agent/model/AgentChange.js')).default,
} = {}) {
  async function hydrated(projectId) {
    const connection = await Model.findOne({ project_id: projectId });
    if (!connection) throw new WixServiceError('NOT_CONNECTED', 'No Wix connection exists for this project.', 404);
    if (!connection.api_key) throw new WixServiceError('KEY_UNREADABLE', 'The stored Wix API key could not be decrypted. Connect Wix again.', 409);
    return connection;
  }

  async function connect({ projectId, userId, siteId, apiKey }) {
    const id = String(siteId || '').trim();
    const key = String(apiKey || '').trim();
    if (!SITE_ID_RE.test(id)) throw new WixServiceError('INVALID_SITE_ID', 'The Wix Site ID should look like 1a2b3c4d-1234-5678-9abc-1234567890ab (it is in your Wix dashboard URL).', 400);
    if (!API_KEY_RE.test(key)) throw new WixServiceError('INVALID_API_KEY', 'The Wix API key looks incomplete. Paste the whole key from the Wix API Keys Manager.', 400);
    const now = new Date();
    const connection = await Model.findOneAndUpdate(
      { project_id: projectId },
      { $set: {
        user_id: userId, project_id: projectId, site_id: id, api_key: key, api_key_last4: key.slice(-4),
        status: 'not_tested', site_url: null, homepage: { item_id: null, url: null, evidence: [], matched_at: null },
        static_page_count: null, connected_at: now, last_tested_at: null, last_error: null, last_error_code: null,
      } },
      { returnDocument: 'after', upsert: true, runValidators: true, setDefaultsOnInsert: true },
    );
    return toStatusShape(connection);
  }

  async function getStatus(projectId) {
    return toStatusShape(await Model.findOne({ project_id: projectId }).select('-api_key').lean());
  }

  async function disconnect(projectId) {
    const result = await Model.deleteOne({ project_id: projectId });
    return { deleted: result.deletedCount > 0 };
  }

  /** Items of a static-page list that carry resolved tags; fills them with Get when List did not return any. */
  async function withResolvedTags(credentials, items, itemType = 'STATIC_PAGE', cap = MAX_GET_FALLBACK) {
    if (items.some((i) => Array.isArray(i.resolvedTags) && i.resolvedTags.length)) return items;
    const capped = items.slice(0, cap);
    const out = [];
    for (let i = 0; i < capped.length; i += 5) {
      const batch = await Promise.all(capped.slice(i, i + 5).map(async (item) => {
        try { return { ...item, resolvedTags: (await api.getItemSeoTags(credentials, item.itemId, itemType)).resolvedTags || [] }; } catch { return item; }
      }));
      out.push(...batch);
    }
    return out;
  }

  /**
   * Test Connection: List Item SEO Tags (STATIC_PAGE) with the stored key, find the published homepage URL, fetch the
   * public homepage, and match it to one Wix item id. Saves the match (or the failure) on the connection.
   */
  async function testConnection(projectId) {
    const connection = await hydrated(projectId);
    const credentials = credentialsOf(connection);
    try {
      const items = await api.listStaticPageSeoTags(credentials);
      if (!items.length) throw new WixServiceError('NO_STATIC_PAGES', 'Wix returned no pages for this site. Check the Site ID.', 422);
      const urls = await api.listPublishedSiteUrls(credentials);
      const primary = urls.find((u) => u.primary === true && !u.multilingualInfo?.languageCode) || urls.find((u) => u.primary === true) || urls[0];
      if (!primary?.url) throw new WixServiceError('SITE_NOT_PUBLISHED', 'This Wix site has no published URL yet. Publish it in Wix first.', 422);
      const homeUrl = String(primary.url).replace(/\/+$/, '');
      let html;
      try { ({ html } = await fetchHtml(homeUrl)); } catch (error) { throw fromWixError(error); }
      const staticItems = await withResolvedTags(credentials, items);
      const match = matchHomepage({ items: staticItems, homeUrl, html });
      const t = new Date();
      // Best effort: the other pages Odito can write (a failure here never fails Test Connection).
      try { await indexPages(connection, credentials, { STATIC_PAGE: staticItems }); } catch { /* indexed on first use */ }
      connection.status = 'connected';
      connection.site_url = homeUrl;
      connection.homepage = { item_id: match.itemId, url: homeUrl, evidence: match.evidence, matched_at: t };
      connection.static_page_count = items.length;
      connection.last_tested_at = t;
      connection.last_error = null;
      connection.last_error_code = null;
      await connection.save();
      return toStatusShape(connection);
    } catch (error) {
      const failure = fromWixError(error);
      connection.status = 'test_failed';
      connection.last_tested_at = new Date();
      connection.last_error = failure.message;
      connection.last_error_code = failure.code;
      await connection.save();
      throw failure;
    }
  }

  /**
   * Lists every writable item type and stores the URL -> item index on the connection (not saved here). A type the
   * site does not have returns an empty list; a type that fails is skipped (its pages stay unknown).
   */
  async function indexPages(connection, credentials, known = {}) {
    const itemsByType = {};
    const counts = {};
    for (const itemType of WIX_ITEM_TYPES) {
      try {
        const items = known[itemType] || await withResolvedTags(credentials, await api.listItemSeoTags(credentials, itemType), itemType);
        itemsByType[itemType] = items;
        counts[itemType] = items.length;
      } catch (error) {
        counts[itemType] = null;
        if (error?.code === 'WIX_UNAUTHORIZED' || error?.code === 'WIX_PERMISSION_DENIED') throw error;
      }
    }
    const { pages } = buildPageIndex(itemsByType);
    connection.pages = pages.slice(0, 5000);
    connection.page_counts = counts;
    connection.pages_indexed_at = new Date();
    return connection.pages;
  }

  /**
   * The Wix item behind a public page URL: the matched homepage, else the stored index, else a fresh index (rate
   * limited). Throws WIX_PAGE_NOT_MATCHED when Wix reports no item with that canonical URL.
   * @returns {Promise<{ url: string, itemType: string, itemId: string, homepage: boolean }>}
   */
  async function findPageIn(connection, pageUrl) {
    if (connection.status !== 'connected' || !connection.homepage?.item_id) {
      throw new WixServiceError('WIX_NOT_TESTED', 'Run Test Connection for Wix first.', 409);
    }
    if (sameUrl(pageUrl, connection.homepage.url)) {
      return { url: connection.homepage.url, itemType: 'STATIC_PAGE', itemId: connection.homepage.item_id, homepage: true };
    }
    let row = findInIndex(connection.pages, pageUrl);
    const stale = !connection.pages_indexed_at || Date.now() - new Date(connection.pages_indexed_at).getTime() > INDEX_REFRESH_MS;
    if (!row && stale) {
      try {
        await indexPages(connection, credentialsOf(connection));
        await connection.save();
      } catch (error) { throw fromWixError(error); }
      row = findInIndex(connection.pages, pageUrl);
    }
    if (!row) {
      throw new WixServiceError('WIX_PAGE_NOT_MATCHED', 'Odito could not find this page in your Wix site\'s SEO settings (no Wix page, blog post or product has this URL), so it cannot change it on Wix. Paste the value in the Wix editor instead.', 404);
    }
    return { url: row.url, itemType: row.item_type, itemId: row.item_id, homepage: false };
  }

  async function findPage(projectId, pageUrl) {
    return findPageIn(await hydrated(projectId), pageUrl);
  }

  /** The change-service site context for the Wix writers (decrypted credentials stay inside this object). */
  async function getSiteContext(projectId) {
    const connection = await hydrated(projectId);
    return {
      projectId: String(projectId), platform: 'wix', connection, credentials: credentialsOf(connection), bridge: null,
      findPage: (pageUrl) => findPageIn(connection, pageUrl),
    };
  }

  const publicChangeFields = async (projectId) => {
    const Change = await ChangeModel();
    const [open, last] = await Promise.all([
      Change.findOne({ projectId, tool: WIX_TOOL, status: { $in: ['proposed', 'approved'] } }).sort({ createdAt: -1 }),
      Change.findOne({ projectId, tool: WIX_TOOL }).sort({ createdAt: -1 }),
    ]);
    return { openChangeId: open ? String(open._id) : null, lastChangeId: last ? String(last._id) : null };
  };

  /**
   * What the editor shows: the homepage's current LIVE title + description (public <head>), what Wix has saved
   * (draft), whether the page has its own tags or inherits, and whether draft and live can be reconciled safely.
   */
  async function readHomepageSeo(projectId) {
    const connection = await hydrated(projectId);
    if (connection.status !== 'connected' || !connection.homepage?.item_id) {
      throw new WixServiceError('WIX_NOT_TESTED', 'Run Test Connection first, so Odito knows which Wix page is the homepage.', 409);
    }
    const credentials = credentialsOf(connection);
    const url = connection.homepage.url;
    try {
      const [item, page] = await Promise.all([api.getItemSeoTags(credentials, connection.homepage.item_id), fetchHtml(url)]);
      const head = parseHead(page.html);
      const own = titleAndDescription(item.tags);
      const inherited = titleAndDescription(item.resolvedTags || []);
      const draft = { title: own.title ?? inherited.title ?? null, description: own.description ?? inherited.description ?? null };
      const savedIndexing = canonicalAndRobots(item.tags, item.resolvedTags || []);
      const savedFlags = robotsFlags(savedIndexing.robots);
      const liveRobots = effectiveRobots(head, page.headers || {});
      const indexingLive = { canonical: head.canonical, canonicalCount: head.count('link:canonical'), robots: liveRobots };
      const indexing = {
        // What the page tells search engines now (public page: robots meta tags + X-Robots-Tag header).
        live: {
          canonical: head.canonical,
          robots: liveRobots.meta.join(' | ') || null,
          xRobotsTag: liveRobots.header,
          noindex: liveRobots.noindex,
          nofollow: liveRobots.nofollow,
          metaNoindex: liveRobots.metaNoindex,
          metaNofollow: liveRobots.metaNofollow,
        },
        // What Wix has saved, and whether it is the page's own tag or inherited from the site's defaults.
        saved: {
          canonical: savedIndexing.canonical,
          canonicalSource: savedIndexing.canonicalSource,
          robots: savedIndexing.robots,
          robotsSource: savedIndexing.robotsSource,
          noindex: savedFlags.noindex,
          nofollow: savedFlags.nofollow,
        },
        notes: indexingNotes({ homeUrl: url, draft: savedIndexing, live: indexingLive }),
      };
      const result = reconcileDraftAndLive(item, head);
      const conflicts = [...result.conflicts];
      if (normText(draft.title) !== normText(head.title)) conflicts.unshift({ key: 'title', reason: 'draft_live_differ', draft: draft.title, live: head.title });
      if (normText(draft.description) !== normText(head.description)) conflicts.unshift({ key: 'meta:name:description', reason: 'draft_live_differ', draft: draft.description, live: head.description });
      return {
        homepage: { itemId: connection.homepage.item_id, url },
        live: { title: head.title, description: head.description },
        draft,
        source: { title: own.title != null ? 'page' : 'inherited', description: own.description != null ? 'page' : 'inherited' },
        indexing,
        hasOverride: item.hasOverride === true || item.tags.length > 0,
        overrideCount: item.tags.length,
        reconcile: {
          safe: conflicts.length === 0 && !result.limited,
          limited: result.limited,
          checked: result.checked,
          conflicts,
          explanation: conflicts.length ? explainConflicts(conflicts) : (result.limited ? 'Wix did not return the tags this page inherits, so live-only tags cannot be checked.' : null),
        },
        ...(await publicChangeFields(projectId)),
        readAt: new Date(),
      };
    } catch (error) {
      throw fromWixError(error);
    }
  }

  /** Turns the person's edit into a proposal for the approval card (nothing is written to Wix here). */
  async function proposeHomepageSeo({ projectId, title, description, canonical, noindex, nofollow, reason = null }) {
    const connection = await hydrated(projectId);
    if (connection.status !== 'connected' || !connection.homepage?.url) {
      throw new WixServiceError('WIX_NOT_TESTED', 'Run Test Connection first, so Odito knows which Wix page is the homepage.', 409);
    }
    // Only the controls the person changed are sent; one left alone keeps its value and its inheritance.
    const after = {
      ...(title != null ? { title } : {}),
      ...(description != null ? { description } : {}),
      ...(canonical != null ? { canonical } : {}),
      ...(typeof noindex === 'boolean' ? { noindex } : {}),
      ...(typeof nofollow === 'boolean' ? { nofollow } : {}),
    };
    const indexing = canonical != null || typeof noindex === 'boolean' || typeof nofollow === 'boolean';
    const service = await changeService();
    const { change, created } = await service.propose({
      projectId, tool: WIX_TOOL, target: { url: connection.homepage.url },
      after,
      proposedBy: { kind: 'user' },
      reason: reason || (indexing
        ? 'Edited in Odito: new SEO settings for the Wix homepage.'
        : 'Edited in Odito: new SEO title and meta description for the Wix homepage.'),
    });
    return { change, created };
  }

  /**
   * Any page: a proposal for the approval card. Pass only the field(s) to change; the other one is left exactly as
   * Wix has it (an inherited title stays inherited). The homepage keeps its own tool, so the Settings editor sees it.
   */
  async function proposePageSeo({ projectId, pageUrl, title, description, reason = null }) {
    const connection = await hydrated(projectId);
    const page = await findPageIn(connection, pageUrl);
    const after = { ...(title !== undefined ? { title } : {}), ...(description !== undefined ? { description } : {}) };
    const service = await changeService();
    const { change, created } = await service.propose({
      projectId, tool: page.homepage ? WIX_TOOL : WIX_PAGE_TOOL, target: { url: page.url },
      after,
      proposedBy: { kind: 'user' },
      reason: reason || 'Chosen in Odito: a new SEO title or meta description for this Wix page.',
    });
    return { change, created, page };
  }

  return { connect, getStatus, disconnect, testConnection, getSiteContext, readHomepageSeo, proposeHomepageSeo, proposePageSeo, findPage };
}

const wixService = createWixService();
export default wixService;
