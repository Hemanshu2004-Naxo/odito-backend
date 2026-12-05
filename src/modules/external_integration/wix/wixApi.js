/**
 * wixApi: the ONLY place Odito's backend talks to the Wix REST API.
 *
 * Auth is a Wix API key sent raw in `Authorization` plus the site in `wix-site-id` (Wix "API keys" auth). The key is
 * passed in per call from the decrypted WixConnection and is never logged, never put into an error, never returned.
 *
 * Endpoints (Wix Item SEO Tags v1, Published Site URLs v2):
 *   GET   /seo-metatags-server/v1/item-seo-tags/{itemType}                 List Item SEO Tags (saved revision only)
 *   GET   /seo-metatags-server/v1/item-seo-tags/{itemType}/{itemId}        Get Item SEO Tags   (saved revision only)
 *   PATCH /seo-metatags-server/v1/item-seo-tags/{itemType}/{itemId}        Set Item SEO Tags   (replaces `tags` in full)
 *   POST  /seo-metatags-server/v1/item-seo-tags/{itemType}/{itemId}/reset-to-default
 *   GET   /urls-server/v2/published-site-urls
 *
 * Every failure becomes a WixApiError with a stable `code` and a `kind`:
 *   refused    a definite answer: nothing was changed (4xx, validation, permission)
 *   partial    Set saved the draft but did not publish (DRAFT_SAVED_NOT_PUBLISHED / publication failure)
 *   uncertain  the outcome of a write is unknown (timeout, dropped connection, 5xx)
 */
import axios from 'axios';

export const WIX_API_BASE_DEFAULT = 'https://www.wixapis.com';
const READ_TIMEOUT_MS = 10000;
const WRITE_TIMEOUT_MS = 20000;
const MAX_LIST_PAGES = 10;

export class WixApiError extends Error {
  constructor(code, message, { status = null, kind = 'refused', wixCode = null, details = null } = {}) {
    super(message);
    this.name = 'WixApiError';
    this.code = code;
    this.status = status;
    this.kind = kind;
    this.wixCode = wixCode;   // Wix's own application error code, e.g. DRAFT_SAVED_NOT_PUBLISHED (a short token)
    this.details = details;   // safe, non-secret extras only
  }
}

/** Dev/test escape hatch, ignored in production: talk to a local fake Wix API instead of www.wixapis.com. */
export function wixApiBase(env = process.env) {
  const override = String(env.WIX_API_BASE || '').trim();
  if (override && env.NODE_ENV !== 'production') return override.replace(/\/+$/, '');
  return WIX_API_BASE_DEFAULT;
}

const SAFE_TOKEN = /^[A-Z0-9_.-]{1,80}$/i;

/** Wix's application error code from a response body ({ details: { applicationError: { code } } }), if safe. */
export function wixApplicationCode(body) {
  const code = body?.details?.applicationError?.code ?? body?.details?.validationError?.fieldViolations?.[0]?.ruleName ?? null;
  return typeof code === 'string' && SAFE_TOKEN.test(code) ? code : null;
}

const PUBLICATION_FAILURE = /publish/i;

/** Classifies a failed request. Never includes headers, the key, or a raw response body. */
export function classifyWixError(error, { write = false } = {}) {
  if (error instanceof WixApiError) return error;
  const status = error?.response?.status ?? null;
  const body = error?.response?.data;
  const wixCode = wixApplicationCode(body);

  if (!error?.response) {
    if (error?.code === 'ECONNABORTED' || error?.code === 'ETIMEDOUT') {
      return new WixApiError('WIX_TIMEOUT', 'Wix took too long to answer.', { kind: write ? 'uncertain' : 'refused' });
    }
    return new WixApiError('WIX_UNREACHABLE', 'Could not reach the Wix API.', { kind: write ? 'uncertain' : 'refused' });
  }

  if (wixCode === 'DRAFT_SAVED_NOT_PUBLISHED' || (write && body?.details?.applicationError?.data?.draftSaved === true)) {
    return new WixApiError('DRAFT_SAVED_NOT_PUBLISHED',
      'Wix saved the change to the page draft but did not publish it, so the live homepage is unchanged. This happens when the page has no published revision yet: publish the site in Wix, then try again.',
      { status, kind: 'partial', wixCode: wixCode || 'DRAFT_SAVED_NOT_PUBLISHED' });
  }
  if (status === 401) {
    return new WixApiError('WIX_UNAUTHORIZED', 'Wix rejected the API key. Check that it is correct and has not been deleted.', { status, wixCode });
  }
  if (status === 403) {
    return new WixApiError('WIX_PERMISSION_DENIED',
      'The Wix API key is valid but does not have permission for this. In the Wix API Keys Manager, give the key the "Manage SEO Settings" (Promote - SEO) permission and access to this site.',
      { status, wixCode });
  }
  if (status === 404) {
    return new WixApiError(wixCode === 'ITEM_NOT_FOUND' ? 'WIX_PAGE_NOT_FOUND' : 'WIX_NOT_FOUND',
      wixCode === 'ITEM_NOT_FOUND' ? 'Wix could not find this page.' : 'Wix could not find this site or resource. Check the Site ID.', { status, wixCode });
  }
  if (status === 429) return new WixApiError('WIX_RATE_LIMITED', 'Wix is rate-limiting requests. Try again shortly.', { status, wixCode });
  if (status === 400 && /site|ms_id|identity/i.test(wixCode || '')) {
    return new WixApiError('WIX_INVALID_SITE', 'Wix could not identify the site. Check the Wix Site ID.', { status, wixCode });
  }
  if (write && status >= 400 && status < 500 && PUBLICATION_FAILURE.test(wixCode || '')) {
    return new WixApiError('DRAFT_SAVED_NOT_PUBLISHED', 'Wix saved the draft but could not publish it, so the live homepage is unchanged.', { status, kind: 'partial', wixCode });
  }
  if (status >= 400 && status < 500) {
    return new WixApiError('WIX_REJECTED', `Wix rejected the request${wixCode ? ` (${wixCode})` : ''}.`, { status, wixCode });
  }
  // 5xx: a read simply failed; a write's outcome is unknown (the draft may already be saved).
  return new WixApiError('WIX_SERVER_ERROR', 'Wix returned a server error.', { status, wixCode, kind: write ? 'uncertain' : 'refused' });
}

function headers(credentials) {
  if (!credentials?.apiKey || !credentials?.siteId) throw new WixApiError('WIX_NOT_CONFIGURED', 'The Wix Site ID and API key are both required.');
  return { Authorization: credentials.apiKey, 'wix-site-id': credentials.siteId, 'Content-Type': 'application/json', Accept: 'application/json' };
}

/**
 * @param {{ http?: Function, base?: string }} [deps] http(config) -> axios-like response; injectable for tests
 */
export function createWixApi({ http = (config) => axios.request(config), base = null } = {}) {
  async function call(credentials, { method = 'GET', path, params, data, write = false }) {
    const url = `${base || wixApiBase()}${path}`;
    try {
      const response = await http({
        method, url, params, data,
        headers: headers(credentials),
        timeout: write ? WRITE_TIMEOUT_MS : READ_TIMEOUT_MS,
        maxRedirects: 0,
        proxy: false,
        validateStatus: (s) => s >= 200 && s < 300,
      });
      return response?.data ?? {};
    } catch (error) {
      throw classifyWixError(error, { write });
    }
  }

  const enc = encodeURIComponent;

  return {
    /** Every STATIC_PAGE item (follows cursors, capped). */
    async listStaticPageSeoTags(credentials) {
      return this.listItemSeoTags(credentials, 'STATIC_PAGE');
    },

    /** Every item of one type (STATIC_PAGE, BLOG_POST, STORES_PRODUCT ...), following cursors, capped at 1,000. */
    async listItemSeoTags(credentials, itemType) {
      const items = [];
      let cursor = null;
      for (let page = 0; page < MAX_LIST_PAGES; page += 1) {
        const params = { 'paging.limit': 100, ...(cursor ? { 'paging.cursor': cursor } : {}) };
        const data = await call(credentials, { path: `/seo-metatags-server/v1/item-seo-tags/${enc(itemType)}`, params });
        items.push(...(Array.isArray(data.itemSeoTags) ? data.itemSeoTags : []));
        cursor = data.pagingMetadata?.hasNext ? data.pagingMetadata?.cursors?.next : null;
        if (!cursor) break;
      }
      return items;
    },

    /** One item's saved (draft) overrides + resolved tags. */
    async getItemSeoTags(credentials, itemId, itemType = 'STATIC_PAGE') {
      const data = await call(credentials, { path: `/seo-metatags-server/v1/item-seo-tags/${enc(itemType)}/${enc(itemId)}` });
      // The REST response wraps the item; tolerate both shapes.
      const item = data.itemSeoTags && !Array.isArray(data.itemSeoTags) ? data.itemSeoTags : data;
      return {
        itemId: item.itemId ?? itemId,
        tags: Array.isArray(item.tags) ? item.tags : [],
        hasOverride: item.hasOverride === true,
        resolvedTags: Array.isArray(item.resolvedTags) ? item.resolvedTags : (Array.isArray(data.resolvedTags) ? data.resolvedTags : null),
      };
    },

    /** Replaces the item's tags in full. publish=true also updates the published revision of a static page. */
    async setItemSeoTags(credentials, itemId, tags, { publish = true, itemType = 'STATIC_PAGE' } = {}) {
      return call(credentials, {
        method: 'PATCH',
        path: `/seo-metatags-server/v1/item-seo-tags/${enc(itemType)}/${enc(itemId)}`,
        data: { itemSeoTags: { tags }, fieldMask: 'tags', publish: publish === true },
        write: true,
      });
    },

    /** Removes the item's own tags so it inherits again. */
    async resetItemSeoTagsToDefault(credentials, itemId, itemType = 'STATIC_PAGE') {
      return call(credentials, {
        method: 'POST',
        path: `/seo-metatags-server/v1/item-seo-tags/${enc(itemType)}/${enc(itemId)}/reset-to-default`,
        data: {},
        write: true,
      });
    },

    /** The site's published URLs; empty when the site is not published. */
    async listPublishedSiteUrls(credentials) {
      const data = await call(credentials, { path: '/urls-server/v2/published-site-urls' });
      return Array.isArray(data.urls) ? data.urls : [];
    },
  };
}

export const wixApi = createWixApi();
export default wixApi;
