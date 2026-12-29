import { safeFetch, SafeFetchError, SSRF_ERROR } from '../../../utils/ssrfGuard.js';
import { readPage, looksLikeChallenge } from './pageText.js';
import { splitSpam } from './spamCheck.js';
import { getAutoConfig } from './config.js';

/**
 * Reads a few pages of the customer's own website: the home page, then up to five pages that say who the business is, where it is and
 * what it sells. Every request goes through ssrfGuard.safeFetch: public http(s) addresses only, each redirect checked again, the socket
 * pinned to the checked address, and a size limit. A page gets 15 s and the whole site 60 s.
 *
 * A site that refuses us is reported as `blocked`. It is never retried in another way: the customer is asked instead.
 */
export const SITE_STATUS = Object.freeze({ OK: 'ok', BLOCKED: 'blocked', UNREACHABLE: 'unreachable', EMPTY: 'empty', SPAM: 'spam', NOT_ALLOWED: 'not_allowed' });

const KINDS = [
  ['about', /(about|who-we-are|our-story|our_story|company|nosotros|quienes|qui[eé]nes|sobre|empresa|ueber|über|uber-uns|a-propos|qui-sommes|chi-siamo|over-ons|om-oss|hakkimizda|tentang)/i],
  ['contact', /(contact|kontakt|contacto|contatti|contato|find-us|get-in-touch|iletisim|hubungi)/i],
  ['services', /(services?|solutions?|products?|treatments?|what-we-do|servicios|tratamientos|productos|leistungen|produkte|prestations|produits|servizi|prodotti|servicos|produtos|diensten|collections?|shop|menu|practice-areas|courses|departments)/i],
  ['locations', /(locations?|stores?|branches|clinics|clinicas|cl[ií]nicas|centros|sucursales|tiendas|standorte|filialen|agences|sedi|areas?-(we-)?serve)/i],
  ['buying', /(pricing|prices?|plans|shipping|delivery|precios|tarifas|envios|preise|versand|tarifs|livraison|prezzi|faq|help|insurance|financing)/i],
  ['legal', /(impressum|imprint|aviso-legal|mentions-legales|legal-notice|note-legali)/i],
];
const SKIP = /\.(pdf|jpe?g|png|gif|webp|svg|zip|docx?|xlsx?|mp4|xml|ics)$|\/(cart|checkout|login|signin|register|account|wp-admin|wp-login|tag|author|feed|search)(\/|$)/i;
const hostKey = (h) => h.toLowerCase().replace(/^www\./, '');

/** The pages worth reading after the home page: one of each kind first, then further service pages. Short addresses win. */
export function choosePages(home, max) {
  const base = new URL(home.url);
  const seen = new Set([base.pathname.replace(/\/+$/, '')]);
  const candidates = [];
  for (const { href, text } of home.links) {
    let u;
    try { u = new URL(href, base); } catch { continue; }
    if (!/^https?:$/.test(u.protocol) || hostKey(u.hostname) !== hostKey(base.hostname)) continue;
    const path = u.pathname.replace(/\/+$/, '');
    if (seen.has(path) || SKIP.test(u.pathname)) continue;
    seen.add(path);
    const last = decodeURIComponentSafe(path.split('/').pop());
    const kinds = KINDS.filter(([, re]) => re.test(last) || re.test(text.replace(/\s+/g, '-'))).map(([k]) => k);
    const inPath = KINDS.filter(([, re]) => re.test(path)).map(([k]) => k);
    candidates.push({ url: `${u.origin}${u.pathname}`, kinds: kinds.length ? kinds : inPath, exact: kinds.length > 0, depth: path.split('/').length, len: path.length });
  }
  candidates.sort((a, b) => Number(b.exact) - Number(a.exact) || a.depth - b.depth || a.len - b.len);
  const out = [];
  const take = (kind) => { const c = candidates.find((x) => x.kinds.includes(kind) && !out.includes(x)); if (c && out.length < max) out.push(c); };
  for (const [kind] of KINDS) take(kind);
  while (out.length < max) { const n = out.length; take('services'); if (out.length === n) break; }
  return out.map((c) => c.url);
}
function decodeURIComponentSafe(s) { try { return decodeURIComponent(s || ''); } catch { return s || ''; } }

const BLOCKED_HTTP = new Set([401, 403, 405, 406, 409, 429, 451, 503]);
const NOT_ALLOWED = new Set([SSRF_ERROR.INVALID_URL, SSRF_ERROR.BLOCKED_SCHEME, SSRF_ERROR.BLOCKED_PORT, SSRF_ERROR.BLOCKED_CREDENTIALS, SSRF_ERROR.BLOCKED_HOST, SSRF_ERROR.BLOCKED_ADDRESS]);

/** One page: { page } or { failure: { status, code } }. Never throws. */
async function getPage(url, { fetchPage, limits, signal }) {
  const timer = AbortSignal.timeout(limits.pageTimeoutMs);
  const both = AbortSignal.any([timer, signal]);
  try {
    // The race also ends what a signal cannot stop, such as a name server that never answers.
    const work = fetchPage(url, { timeoutMs: limits.pageTimeoutMs, maxBytes: limits.maxBytes, signal: both });
    work.catch(() => {});
    const res = await Promise.race([work, new Promise((_, reject) => { const end = () => reject(new SafeFetchError(SSRF_ERROR.TIMEOUT, 'time limit')); if (both.aborted) end(); else both.addEventListener('abort', end, { once: true }); })]);
    if (res.status !== 200) return { failure: { status: BLOCKED_HTTP.has(res.status) ? SITE_STATUS.BLOCKED : SITE_STATUS.UNREACHABLE, code: `HTTP_${res.status}` } };
    const page = readPage(res.body, res.finalUrl);
    if (looksLikeChallenge(page)) return { failure: { status: SITE_STATUS.BLOCKED, code: 'CHALLENGE_PAGE' } };
    return { page };
  } catch (error) {
    const code = error instanceof SafeFetchError ? error.code : 'NETWORK';
    return { failure: { status: NOT_ALLOWED.has(code) ? SITE_STATUS.NOT_ALLOWED : SITE_STATUS.UNREACHABLE, code: code === SSRF_ERROR.ABORTED ? SSRF_ERROR.TIMEOUT : code } };
  }
}

const MIN_TEXT = 250;

/**
 * @param {string} url the project's address
 * @param {{ fetchPage?: Function, render?: (url, {signal}) => Promise<{html,finalUrl}>, limits?: object }} [deps]
 *   render: one browser attempt for a site that is empty without JavaScript (under its own address checks); omitted = none
 * @returns {Promise<{ status, code: string|null, pages: object[], spam: string[], rendered: boolean, ms: number }>}
 */
export async function readSite(url, { fetchPage = safeFetch, render = null, limits = getAutoConfig().reader } = {}) {
  const started = Date.now();
  const signal = AbortSignal.timeout(limits.siteTimeoutMs);
  const result = (status, o = {}) => ({ status, code: null, pages: [], spam: [], rendered: false, ms: Date.now() - started, ...o });
  const first = await getPage(url, { fetchPage, limits, signal });
  if (first.failure) return result(first.failure.status, { code: first.failure.code });
  let home = first.page;
  let rendered = false;
  if (home.text.length < MIN_TEXT && render && !signal.aborted) {
    try {
      const out = await render(home.url, { signal });
      const page = readPage(out.html, out.finalUrl || home.url);
      if (looksLikeChallenge(page)) return result(SITE_STATUS.BLOCKED, { code: 'CHALLENGE_PAGE' });
      if (page.text.length > home.text.length) { home = page; rendered = true; }
    } catch { /* the plain page is all there is */ }
  }
  const more = await Promise.all(choosePages(home, limits.maxPages - 1).map((u) => getPage(u, { fetchPage, limits, signal })));
  // Two addresses can end on the same page after a redirect.
  const seen = new Set([home.url]);
  const pages = [home, ...more.filter((m) => m.page && !seen.has(m.page.url) && seen.add(m.page.url)).map((m) => m.page)];
  const { clean, spam, homeSpam } = splitSpam(pages);
  if (homeSpam) return result(SITE_STATUS.SPAM, { spam, rendered });
  if (clean.every((p) => p.text.length < MIN_TEXT && !p.schema.length)) return result(SITE_STATUS.EMPTY, { spam, rendered });
  return result(SITE_STATUS.OK, { pages: clean, spam, rendered });
}

/** The shared Chromium under the same address checks: navigationPolicy decides each request, and pinnedProxy checks and pins every connection. */
export async function renderWithBrowser(url, { signal, service = null, guard } = {}) {
  const [{ getPdfBrowserService }, { createNavigationPolicy }] = await Promise.all([
    import('../../pdf/render/pdfBrowserService.js'), import('../../ai-investigation/render/navigationPolicy.js'),
  ]);
  const policy = createNavigationPolicy({ siteUrl: url, ...(guard ? { guard } : {}), maxRequests: 150, maxBytes: 8 * 1024 * 1024 });
  return (service || getPdfBrowserService()).inspectPage(url, { policy, signal, timeoutMs: 20_000, settleMs: 3_000, maxHtmlBytes: 2 * 1024 * 1024 });
}

export default { readSite, choosePages, renderWithBrowser, SITE_STATUS };
