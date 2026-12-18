/**
 * breadcrumbOutput — the SITE-LEVEL breadcrumb fix through Odito's own BreadcrumbList output (Bridge 1.11.0, class-breadcrumbs.php).
 *
 * One switch for the whole site, so it is planned, approved, applied and verified ONCE, for every page the audit flagged:
 *   1. inspect each flagged page's LIVE html: every JSON-LD block (and @graph), and WHO printed it (the Rank Math / Yoast / AIOSEO
 *      schema script, Odito's own script, or anything else: a theme, another plugin)
 *   2. ask the Bridge which trail it would output for each page (built from WordPress itself)
 *   3. decide (planBreadcrumbOutput, pure):
 *        update_plugin    Bridge missing or older than 1.11.0
 *        already_present  every checked page already has a valid BreadcrumbList (the audit result is out of date)
 *        conflict         a page has a BreadcrumbList printed outside an SEO plugin's schema graph (theme / other plugin): the Bridge
 *                         cannot see that one at runtime, so turning the switch on could print a second one there. Manual.
 *        already_on       the switch is already on (nothing to approve; the pages are re-checked instead)
 *        nothing_to_do    no flagged page gets a trail (front page only, pages not found in WordPress), or the only problem is a
 *                         BROKEN BreadcrumbList inside the SEO plugin's own graph (page status plugin_invalid): Odito's output steps
 *                         aside wherever that graph has one, so turning it on could never fix those pages; they are fixed in the plugin
 *        ready            at least one page gets a trail; one approval turns the switch on
 *   4. after the switch: every page that should now carry the trail is fetched again (cache-busted) and must show EXACTLY ONE valid
 *      BreadcrumbList with the previewed items (verifyBreadcrumbOutput). Any page that does not prove it fails the whole change.
 *
 * Why not Rank Math's own setting when Rank Math is installed with breadcrumbs off: Odito's output is added INTO Rank Math's graph
 * (no second script), it builds exactly the previewed trail, it changes no Rank Math setting the owner chose, and undoing it is one
 * switch. It also steps aside on any page whose plugin graph already holds a BreadcrumbList.
 */

import * as cheerio from 'cheerio';
import { analyzeBreadcrumbs, flattenJsonLd, samePathIgnoringTrailingSlash } from '../../schema-evidence/schemaGraph.js';
import { breadcrumbUrlKey } from '../../schema-evidence/breadcrumbHierarchy.js';
import { verifyRenderedBreadcrumbPage } from '../../schema-evidence/breadcrumbs/breadcrumbVerification.js';
import { fetchRenderedHtml } from '../content/renderedHtml.js';
import { BRIDGE_CAPABILITY_MIN_VERSIONS, isVersionAtLeast } from '../service/seoBridgeVersion.js';

export const BREADCRUMB_OUTPUT_MIN_BRIDGE = BRIDGE_CAPABILITY_MIN_VERSIONS.breadcrumb_output;
export const BREADCRUMB_OUTPUT_ISSUE = 'breadcrumblist_schema';
export const MAX_BREADCRUMB_PAGES = 50;
export const ODITO_BREADCRUMB_ID_SUFFIX = '#odito-breadcrumb';

/** Script classes of the SEO plugins whose schema graph the Bridge can see (and step aside in) at render time. */
const PLUGIN_GRAPH = Object.freeze([
  ['rank_math', /\brank-math-schema\b/],
  ['yoast', /\byoast-schema-graph\b/],
  ['aioseo', /\baioseo-schema\b/],
  ['odito', /\bodito-breadcrumb-schema\b/],
]);

const PROVIDER_NAMES = Object.freeze({ rank_math: 'Rank Math', yoast: 'Yoast SEO', aioseo: 'All in One SEO', seopress: 'SEOPress' });

/** Every BreadcrumbList on a page, with who printed it. Pure. */
export function inspectBreadcrumbHtml(html, pageUrl) {
  const $ = cheerio.load(String(html || ''));
  const lists = [];
  let errors = 0;
  $('script[type="application/ld+json"]').each((_, el) => {
    const cls = String($(el).attr('class') || '');
    const source = (PLUGIN_GRAPH.find(([, rx]) => rx.test(cls)) || ['other'])[0];
    let value;
    try { value = JSON.parse($(el).contents().text()); } catch { errors += 1; return; }
    for (const list of analyzeBreadcrumbs(flattenJsonLd(value), { pageUrl }).lists) {
      const odito = typeof list.id === 'string' && list.id.endsWith(ODITO_BREADCRUMB_ID_SUFFIX);
      lists.push({ source: odito ? 'odito' : source, valid: !list.problems.length && list.items.length >= 2, problems: list.problems, items: list.items.map((i) => ({ name: i.name, url: i.url })) });
    }
  });
  return { lists, errors };
}

export const trailText = (trail) => (trail || []).map((i) => i.name).join(' › ');

const cleanTrail = (trail) => (Array.isArray(trail) ? trail : [])
  .filter((i) => i && typeof i.name === 'string' && typeof i.url === 'string')
  .slice(0, 12)
  .map((i) => ({ name: i.name.slice(0, 200), url: i.url.slice(0, 2048) }));

/**
 * @param {object} p
 * @param {{installed: boolean, version: string|null}|null} p.bridge
 * @param {{enabled: boolean, provider: string, seo_plugin_breadcrumbs?: object}|null} p.state      GET /breadcrumbs
 * @param {{url: string, kind: string, post_id: number|null, trail: {name: string, url: string}[]}[]} p.preview   GET /breadcrumbs/preview
 * @param {{url: string, html: string|null, error?: string|null}[]} p.live                                       the pages fetched now
 */
export function planBreadcrumbOutput({ bridge, state, preview = [], live = [] }) {
  const base = { required_bridge: BREADCRUMB_OUTPUT_MIN_BRIDGE, installed_bridge: bridge?.version || null };
  if (!bridge?.installed || !isVersionAtLeast(bridge.version, BREADCRUMB_OUTPUT_MIN_BRIDGE, { unknownIs: false })) {
    return {
      ...base, status: 'update_plugin', pages: [], counts: {},
      message: bridge?.installed
        ? `Update the Odito SEO Bridge plugin to ${BREADCRUMB_OUTPUT_MIN_BRIDGE} or newer to use this fix (this site has ${bridge.version || 'an unknown version'}). Settings → WordPress shows how.`
        : `Install the Odito SEO Bridge plugin ${BREADCRUMB_OUTPUT_MIN_BRIDGE} or newer to use this fix. Settings → WordPress shows how.`,
    };
  }

  const byUrl = new Map(preview.map((p) => [breadcrumbUrlKey(p.url) || p.url, p]));
  const pages = live.map(({ url, html, error }) => {
    const pre = byUrl.get(breadcrumbUrlKey(url) || url) || null;
    const trail = cleanTrail(pre?.trail);
    const postId = Number.isInteger(pre?.post_id) ? pre.post_id : null;
    if (html == null) return { url, status: 'unreachable', trail, postId, reason: error || 'The public page could not be fetched.' };
    const { lists } = inspectBreadcrumbHtml(html, url);
    const outside = lists.filter((l) => l.source === 'other');
    if (outside.length) {
      return { url, status: 'theme_conflict', trail, postId, reason: 'This page already prints a BreadcrumbList from the theme or another plugin. Odito cannot detect that one while the page renders, so turning breadcrumbs on could add a second one here.' };
    }
    const valid = lists.filter((l) => l.valid);
    if (valid.length >= 1) {
      const by = valid[0].source === 'odito' ? 'Odito' : (PROVIDER_NAMES[valid[0].source] || 'your SEO plugin');
      return { url, status: 'already_present', trail: valid[0].items, postId, reason: `${by} already outputs a valid BreadcrumbList here: ${trailText(valid[0].items)}.` };
    }
    if (lists.length) {
      // The SEO plugin's graph already holds a (broken) BreadcrumbList. Odito's output steps aside wherever the graph has
      // one, so turning it on would change nothing here and the check would fail: this one is fixed in the SEO plugin.
      const by = PROVIDER_NAMES[lists[0].source] || 'your SEO plugin';
      const problem = lists[0].problems?.[0] || (lists[0].items?.length < 2 ? `it has only ${lists[0].items?.length || 0} item(s)` : 'it is not a valid trail');
      return { url, status: 'plugin_invalid', trail: lists[0].items || [], postId, reason: `${by} outputs a BreadcrumbList here, but ${problem}. Odito does not add a second one next to it: fix it in ${by}'s breadcrumb settings.` };
    }
    if (trail.length < 2) {
      const why = pre?.kind === 'front_page' ? 'This is the home page: a breadcrumb trail is not needed there.'
        : 'WordPress could not match this URL to a page, post or category, so Odito has no trail to add.';
      return { url, status: 'no_trail', trail: [], postId, reason: why };
    }
    return { url, status: 'will_add', trail, postId, reason: null };
  });

  const counts = pages.reduce((c, p) => ({ ...c, [p.status]: (c[p.status] || 0) + 1 }), {});
  const provider = state?.provider || 'none';
  const choice = choiceText(provider, state?.seo_plugin_breadcrumbs || {});
  const out = { ...base, provider, choice, pages, counts };

  if (counts.theme_conflict) {
    return { ...out, status: 'conflict', message: `${counts.theme_conflict} page(s) already print their own BreadcrumbList from the theme or another plugin, so Odito will not turn its site-wide breadcrumbs on (it could print a second one there). Fix or remove that output first, or add the missing trail by hand.` };
  }
  if (state?.enabled) {
    return { ...out, status: 'already_on', message: 'Odito\'s breadcrumb output is already on for this site. Nothing to approve; the pages are checked below.' };
  }
  if (!counts.will_add) {
    if (counts.plugin_invalid) {
      return { ...out, status: 'nothing_to_do', message: `${counts.plugin_invalid} page(s) get a broken BreadcrumbList from the SEO plugin, which Odito does not overwrite. Fix it in the SEO plugin's breadcrumb settings; the other pages need nothing.` };
    }
    if (counts.already_present && !counts.unreachable) {
      return { ...out, status: 'already_present', message: 'Every checked page already has a valid BreadcrumbList, so nothing needs to change. The audit result is out of date: it clears on the next crawl.' };
    }
    if (counts.unreachable && !counts.already_present && !counts.no_trail) {
      return { ...out, status: 'unreachable', message: 'None of the pages could be fetched just now, so nothing was checked. Try again in a few minutes.' };
    }
    return { ...out, status: 'nothing_to_do', message: 'None of these pages gets a breadcrumb trail from WordPress (home page, or a URL WordPress does not know), so there is nothing to turn on.' };
  }
  return {
    ...out, status: 'ready',
    message: `Turn on breadcrumb schema for this site: ${counts.will_add} page(s) get a BreadcrumbList. One approval; every page is checked right after, and if any page does not show exactly one correct trail, the switch is turned back off.`,
  };
}

function choiceText(provider, seo) {
  if (provider === 'rank_math') {
    return seo.rank_math
      ? 'Rank Math\'s breadcrumbs are on, yet these pages show none. Odito adds its own BreadcrumbList to Rank Math\'s schema only where Rank Math\'s has none, so a page never gets two.'
      : 'Rank Math is installed with its breadcrumbs off. Odito adds its own BreadcrumbList to Rank Math\'s schema instead of changing your Rank Math settings: nothing else on the site changes, it is one switch to undo, and it steps aside on any page where Rank Math outputs one.';
  }
  if (provider === 'yoast') return 'Yoast SEO normally includes breadcrumbs in its schema; these pages show none, so Odito adds its own to Yoast\'s schema graph, only where Yoast\'s has none.';
  if (provider === 'aioseo') return 'Odito adds its own BreadcrumbList to All in One SEO\'s schema graph, only where that graph has none.';
  return 'No SEO plugin schema graph was found, so Odito prints its own BreadcrumbList in each page\'s head.';
}

/** Fetches pages with bounded concurrency; a page that cannot be fetched is {html: null, error}. */
export async function fetchPagesHtml(urls, siteUrl, { fetchHtml = fetchRenderedHtml, concurrency = 4 } = {}) {
  const out = new Array(urls.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(concurrency, urls.length) }, async () => {
    while (next < urls.length) {
      const i = next; next += 1;
      try {
        const { html } = await fetchHtml(urls[i], { siteUrl, cacheBust: true });
        out[i] = { url: urls[i], html, error: null };
      } catch (error) {
        out[i] = { url: urls[i], html: null, error: error?.message || 'The public page could not be fetched.' };
      }
    }
  }));
  return out;
}

/**
 * After the switch: each page must show EXACTLY ONE valid BreadcrumbList whose items are the previewed trail.
 * @returns {{ok: boolean, state: 'verified'|'failed', at: Date, pages: {url, status, reasons}[], failed: {url, reasons}[]}}
 */
export async function verifyBreadcrumbOutput({ pages, siteUrl }, { fetchHtml = fetchRenderedHtml, concurrency = 4, now = () => new Date() } = {}) {
  const list = (pages || []).slice(0, MAX_BREADCRUMB_PAGES);
  const results = new Array(list.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(concurrency, list.length) }, async () => {
    while (next < list.length) {
      const i = next; next += 1;
      const p = list[i];
      const r = await verifyRenderedBreadcrumbPage({ pageUrl: p.url, siteUrl, intended: p.trail }, { fetchHtml });
      // "unverifiable" (the page could not be fetched) does not prove the change: it counts as not verified.
      results[i] = { url: p.url, status: r.status, reasons: r.status === 'verified' ? [] : r.reasons };
    }
  }));
  const failed = results.filter((r) => r.status !== 'verified').map((r) => ({ url: r.url, reasons: r.reasons }));
  return { ok: list.length > 0 && failed.length === 0, state: failed.length ? 'failed' : 'verified', at: now(), pages: results, failed };
}

/** After turning it off (undo): no page may still show Odito's BreadcrumbList. A page that cannot be fetched is not counted. */
export async function verifyBreadcrumbOutputOff({ pages, siteUrl }, { fetchHtml = fetchRenderedHtml, now = () => new Date() } = {}) {
  const live = await fetchPagesHtml((pages || []).slice(0, 10).map((p) => p.url), siteUrl, { fetchHtml });
  const still = live.filter((l) => l.html != null && inspectBreadcrumbHtml(l.html, l.url).lists.some((x) => x.source === 'odito')).map((l) => l.url);
  return { ok: still.length === 0, state: still.length ? 'still_live' : 'off', at: now(), pages: live.map((l) => ({ url: l.url, status: l.html == null ? 'unverifiable' : (still.includes(l.url) ? 'still_live' : 'off') })), failed: still.map((url) => ({ url, reasons: ['Odito\'s BreadcrumbList is still on this page (a cached copy?).'] })) };
}

export const samePage = (a, b) => samePathIgnoringTrailingSlash(a, b);

export default { inspectBreadcrumbHtml, planBreadcrumbOutput, fetchPagesHtml, verifyBreadcrumbOutput, verifyBreadcrumbOutputOff, trailText };
