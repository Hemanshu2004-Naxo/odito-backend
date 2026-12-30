import axios from 'axios';
import GoogleConnection from '../../app_user/model/GoogleConnection.js';
import { getAccessTokenWithoutStatusChange } from '../../../services/google/shared/googleApiService.js';

/**
 * The three read-only Search Console calls this feature makes. The scope the app already asks for (webmasters.readonly) covers them.
 * Every failure is a GoogleFailure whose `kind` says what to do next. Tokens and response headers never reach a message or a log.
 *   auth       the grant is expired or revoked: only the owner can fix it (Reconnect Google)
 *   blocked    Google refuses this property or project: retrying does not help
 *   rate       429 / quota: wait
 *   transient  5xx or network: try again
 *   request    Google refuses this one request (400, 404)
 */
export class GoogleFailure extends Error {
  constructor(kind, code, message) {
    super(message);
    this.name = 'GoogleFailure';
    this.kind = kind;
    this.code = code;
  }
}

const INSPECT = 'https://searchconsole.googleapis.com/v1/urlInspection/index:inspect';
const WEBMASTERS = 'https://www.googleapis.com/webmasters/v3';
const RECONNECT = 'Google access has expired or was removed. Reconnect Google to continue.';
const TOKEN_CACHE_MS = 4 * 60_000; // the token service only hands out tokens with 5 minutes or more left
const REVOKED = /invalid_grant|unauthorized_client|invalid_client|missing credentials/i;
export const SEARCH_PAGE_SIZE = 25_000;

export function failureFor(status, data) {
  const error = data?.error ?? {};
  const reasons = [error.status, ...(error.errors ?? []).map((e) => e?.reason), ...(error.details ?? []).map((d) => d?.reason)].filter(Boolean).join(' ');
  const text = String(error.message ?? `Google answered ${status}`).slice(0, 300);
  const code = `HTTP_${status}`;
  if (status === 401) return new GoogleFailure('auth', code, RECONNECT);
  if (status === 429) return new GoogleFailure('rate', code, text);
  if (status === 403) {
    if (/quota|rateLimit/i.test(reasons)) return new GoogleFailure('rate', code, text);
    if (/SCOPE_INSUFFICIENT|insufficientPermissions/i.test(reasons)) return new GoogleFailure('auth', code, RECONNECT);
    return new GoogleFailure('blocked', code, text);
  }
  if (status >= 500) return new GoogleFailure('transient', code, text);
  return new GoogleFailure('request', code, text);
}

/** 16 months back: all that Search Console keeps. */
export function searchWindow(now = new Date()) {
  const start = new Date(now);
  start.setUTCDate(1); // so a month without a 31st cannot push the date forward
  start.setUTCMonth(start.getUTCMonth() - 16);
  start.setUTCDate(Math.min(now.getUTCDate(), 28));
  return { startDate: start.toISOString().slice(0, 10), endDate: now.toISOString().slice(0, 10) };
}

const defaultHttp = (config) => axios({ timeout: 60_000, validateStatus: () => true, ...config });
const loadConnection = ({ userId, projectId }) => GoogleConnection.findOne({ user_id: userId, project_id: projectId, purpose: 'search_console', status: 'active' });

export function createGoogleClient({ userId, projectId, siteUrl }, { http = defaultHttp, getToken = getAccessTokenWithoutStatusChange, load = loadConnection, now = Date.now } = {}) {
  let cached = null;

  async function token() {
    if (cached && cached.until > now()) return cached.promise;
    const promise = (async () => {
      const connection = await load({ userId, projectId });
      if (!connection) throw new GoogleFailure('auth', 'NOT_CONNECTED', RECONNECT);
      try {
        return await getToken(connection);
      } catch (error) {
        if (REVOKED.test(`${error?.message} ${error?.cause?.message ?? ''}`)) throw new GoogleFailure('auth', 'TOKEN_REVOKED', RECONNECT);
        throw new GoogleFailure('transient', 'TOKEN_REFRESH_FAILED', 'Google could not renew the access right now.');
      }
    })();
    cached = { promise, until: now() + TOKEN_CACHE_MS };
    promise.catch(() => { cached = null; });
    return promise;
  }

  async function call(config) {
    const accessToken = await token();
    let response;
    try {
      response = await http({ ...config, headers: { Authorization: `Bearer ${accessToken}` } });
    } catch (error) {
      throw new GoogleFailure('transient', String(error?.code || 'NETWORK'), 'Google could not be reached.');
    }
    if (response.status >= 200 && response.status < 300) return response.data ?? {};
    if (response.status === 401) cached = null;
    throw failureFor(response.status, response.data);
  }

  const site = encodeURIComponent(siteUrl);
  return {
    /** @returns the whole inspectionResult of one URL */
    async inspect(url) {
      const data = await call({ method: 'POST', url: INSPECT, data: { inspectionUrl: url, siteUrl, languageCode: 'en-US' } });
      if (!data.inspectionResult?.indexStatusResult) throw new GoogleFailure('transient', 'EMPTY_ANSWER', 'Google sent an answer without an index status.');
      return data.inspectionResult;
    },
    async submittedSitemaps() {
      const data = await call({ method: 'GET', url: `${WEBMASTERS}/sites/${site}/sitemaps` });
      return (data.sitemap ?? []).map((s) => s?.path).filter(Boolean);
    },
    /** Every page Search Analytics has for the last 16 months, page by page. */
    async* searchPages() {
      for (let startRow = 0; ; startRow += SEARCH_PAGE_SIZE) {
        const data = await call({ method: 'POST', url: `${WEBMASTERS}/sites/${site}/searchAnalytics/query`, data: { ...searchWindow(new Date(now())), dimensions: ['page'], type: 'web', rowLimit: SEARCH_PAGE_SIZE, startRow } });
        const rows = data.rows ?? [];
        if (rows.length) yield rows.map((r) => r?.keys?.[0]).filter(Boolean);
        if (rows.length < SEARCH_PAGE_SIZE) return;
      }
    },
  };
}
