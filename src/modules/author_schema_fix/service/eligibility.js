/**
 * "Who fixes" for the seven author & schema issues on the On-Page list, per project.
 *
 *   Site:  the WordPress connection + one live Bridge /status read (version, active SEO plugin). Cached 2 minutes.
 *   Pages: the stored crawl (seo_page_data.raw_html), matched in MongoDB so only booleans leave the database. No call to
 *          the customer's site per page: the preview re-checks everything on a fresh crawl before anything is planned.
 *
 *   Each reason Odito cannot apply is its own state with its own message and action (siteBlock): connect the plugin,
 *   update the plugin, allow fixes in WordPress, or the plugin is not answering.
 *
 *   who = 'auto'    Bridge new enough, SEO plugin and the page builder in v1 scope -> "Fix with AI"
 *         'update'  Bridge missing or older than the version the fix needs          -> "Update Odito plugin to fix automatically"
 *         'connect' no Odito plugin connected                                       -> "Connect plugin"
 *         'allow'   plugin connected, "Allow Odito to apply fixes" not clicked        -> "Allow fixes"
 *         'offline' the plugin did not answer just now                              -> "Plugin not answering"
 *         'you'     SEO plugin / builder outside v1, or a page Odito cannot change  -> "See how"
 *
 * Read-only. v1 scope: Rank Math, Yoast or no SEO plugin x the block editor, Classic or Divi.
 */
import mongoose from 'mongoose';
import { MANUAL_TEXT, SERVICE_UPDATE_TEXT, supportsServiceNode } from '../rules/pageType.js';
import { MIN_FIX_PLUGIN_VERSION } from '../../external_integration/service/seoBridgeVersion.js';
import { V1_SEO_PLUGINS } from '../collector/pageFactsCollector.js';
import { BRIDGE_CAPABILITY_MIN_VERSIONS, isVersionAtLeast } from '../../external_integration/service/seoBridgeVersion.js';
import { getDownloadableBridgeVersion } from '../../external_integration/service/seoBridgePackage.js';

export const AUTHOR_FIX_ISSUE_CODES = Object.freeze([
  'invalid_schema_type', 'article_schema', 'author_name_bio', 'person_schema_linked', 'author_photo', 'multiple_h1_tags', 'heading_hierarchy_skipped',
]);

/** The fix needs the author profile routes (1.10.0) and Rank Math page-schema lookup (1.10.1): the newer of the two. */
export const AUTHOR_FIX_MIN_BRIDGE = [BRIDGE_CAPABILITY_MIN_VERSIONS.author_profile, BRIDGE_CAPABILITY_MIN_VERSIONS.rank_math_page_schema_nodes]
  .reduce((a, b) => (isVersionAtLeast(a, b) ? a : b));

/** With no SEO plugin, Odito cannot override a schema graph: these two stay manual (engine: manual_required). */
const NONE_PLUGIN_MANUAL = new Set(['invalid_schema_type', 'person_schema_linked']);

const SEO_PLUGIN_LABELS = { rank_math: 'Rank Math', yoast: 'Yoast SEO', aioseo: 'All in One SEO', seopress: 'SEOPress', none: 'no SEO plugin', multiple: 'more than one SEO plugin' };
const BUILDER_LABELS = { gutenberg: 'the block editor', classic: 'the Classic editor', divi: 'Divi', elementor: 'Elementor', beaver: 'Beaver Builder', wpbakery: 'WPBakery', oxygen: 'Oxygen', bricks: 'Bricks', unknown: 'an unknown editor' };
export const V1_PAGE_BUILDERS = Object.freeze(['gutenberg', 'classic', 'divi']);

/** Markers in the stored HTML (body classes and builder markup). Unsupported builders are checked first. */
export const BUILDER_MARKERS = Object.freeze([
  ['elementor', 'elementor-page-[0-9]+|data-elementor-type=["\']wp-(page|post)["\']'],
  ['beaver', '\\bfl-builder\\b'],
  ['wpbakery', 'js-comp-ver|wpb-js-composer|\\bvc_row\\b'],
  ['oxygen', 'oxygen-body'],
  ['bricks', 'bricks-is-frontend|\\bbrxe-'],
  ['divi', 'et_pb_pagebuilder_layout|class=["\'][^"\']*et_pb_section'],
  ['gutenberg', 'wp-block-'],
]);

/** markers = { elementor: bool, ... } from the database; null = the page was never crawled. */
export function builderOf(markers) {
  if (!markers) return 'unknown';
  for (const [key] of BUILDER_MARKERS) if (markers[key]) return key;
  return 'classic';
}

export function pageVerdict(url, builder) {
  if (builder === 'unknown') return { url, builder, supported: true, reason: 'Not crawled yet: Odito checks the editor when it previews the fix.' };
  const supported = V1_PAGE_BUILDERS.includes(builder);
  return { url, builder, supported, reason: supported ? null : `Built with ${BUILDER_LABELS[builder] || builder}: Odito fixes pages made with the block editor, the Classic editor or Divi.` };
}

/**
 * Schema type issue: "Fix with AI" works on every page. `paste` = the plugin cannot write it, so the chat gives ready schema
 * to paste instead. The live check in the chat decides. Pure.
 */
export function schemaTypePage(page, row, site = null) {
  if (!page.supported) return { ...page, supported: true, paste: true };
  // service pages need a newer plugin than the other pages
  if (!row?.manualReason && row?.pageType === 'service' && !supportsServiceNode(site?.bridgeVersion)) return { ...page, supported: false, update: true, reason: SERVICE_UPDATE_TEXT };
  const code = row?.manualReason || (row?.pageType === 'product' ? 'needs_product' : null);
  return code && MANUAL_TEXT[code] ? { ...page, paste: true, reason: MANUAL_TEXT[code] } : page;
}

/**
 * Site state from the connection + Bridge status. Pure.
 * @returns {{ state: 'ready'|'bridge_missing'|'bridge_update'|'not_connected'|'not_allowed'|'out_of_scope'|'unreachable', message, ... }}
 */
export function siteStateOf({ connected, bridge, error = null, plugin = null }) {
  const base = { requiredBridgeVersion: AUTHOR_FIX_MIN_BRIDGE, latestBridgeVersion: getDownloadableBridgeVersion(), bridgeVersion: bridge?.bridgeVersion || null, seoPlugin: bridge?.provider || null };
  // The plugin is connected but holds no permission to apply fixes: too old for it, or an administrator has not allowed it.
  if (!connected && plugin?.connected && plugin.fixes?.available !== false) {
    return plugin.fixes?.needsUpdate
      ? { ...base, state: 'bridge_update', pluginVersion: plugin.pluginVersion || null, message: `Your site has Odito plugin ${plugin.pluginVersion || '(unknown version)'}. Fixes need version ${MIN_FIX_PLUGIN_VERSION} or newer. Update the plugin, then allow fixes in WordPress.` }
      : { ...base, state: 'not_allowed', pluginVersion: plugin.pluginVersion || null, message: 'The Odito plugin is connected, but it may not apply fixes yet. In WordPress, open Settings → Odito and click "Allow Odito to apply fixes".' };
  }
  if (!connected) return { ...base, state: 'not_connected', message: 'Connect the Odito plugin on your WordPress site to fix this automatically.' };
  if (error) return { ...base, state: 'unreachable', message: 'The Odito plugin on your site did not answer just now. Try again in a few minutes.' };
  if (!bridge?.installed) return { ...base, state: 'bridge_missing', message: 'Install the Odito plugin on your site to fix this automatically.' };
  if (!isVersionAtLeast(bridge.bridgeVersion, AUTHOR_FIX_MIN_BRIDGE, { unknownIs: false })) {
    return { ...base, state: 'bridge_update', message: 'Update the Odito plugin on your site to fix this automatically.' };
  }
  if (!V1_SEO_PLUGINS.includes(bridge.provider)) {
    return { ...base, state: 'out_of_scope', message: `Your site uses ${SEO_PLUGIN_LABELS[bridge.provider] || bridge.provider}. Odito fixes this automatically with Rank Math, Yoast or no SEO plugin; see the steps to fix it yourself.` };
  }
  return { ...base, state: 'ready', message: null };
}

const SITE_BLOCKS = Object.freeze({
  not_connected: { who: 'connect', code: 'PLUGIN_NOT_CONNECTED', title: 'Connect plugin', action: 'connect' },
  bridge_missing: { who: 'connect', code: 'PLUGIN_NOT_CONNECTED', title: 'Connect plugin', action: 'connect' },
  bridge_update: { who: 'update', code: 'BRIDGE_UPDATE_REQUIRED', title: 'Update plugin', action: 'update' },
  not_allowed: { who: 'allow', code: 'FIXES_NOT_ALLOWED', title: 'Allow fixes', action: 'allow' },
  unreachable: { who: 'offline', code: 'PLUGIN_NOT_ANSWERING', title: 'Plugin not answering', action: 'retry' },
  out_of_scope: { who: 'you', code: 'NOT_AUTO_FIXABLE', title: 'Not supported yet', action: null },
});
/** Why Odito cannot apply anything on this site now, or null when it can. */
export const siteBlock = (site) => (site?.state === 'ready' ? null : { ...(SITE_BLOCKS[site?.state] || SITE_BLOCKS.unreachable), message: site?.message || null });

/** Per issue: who fixes it and on how many of its pages. Pure. */
export function issueVerdict(code, site, pages) {
  const totalPages = pages.length;
  const block = siteBlock(site);
  const schemaType = code === 'invalid_schema_type';
  const pasteAll = (reason) => ({ who: 'auto', paste: true, autoPages: 0, totalPages, reason, pages: pages.map((p) => ({ ...p, supported: true, paste: true })) });
  if (block?.who === 'you' && schemaType) return pasteAll('The plugin cannot change schema on this site, so Odito prepares the correct schema for you to paste.');
  if (block) return { who: block.who, autoPages: 0, totalPages, reason: block.message, pages };
  if (site.seoPlugin === 'none' && schemaType) return pasteAll('With no SEO plugin, the schema comes from your theme or another plugin. Odito prepares the correct schema for you to paste.');
  if (site.seoPlugin === 'none' && NONE_PLUGIN_MANUAL.has(code)) {
    return { who: 'you', autoPages: 0, totalPages, reason: 'With no SEO plugin, the page\'s schema comes from the theme or another plugin, so Odito cannot change it. See the steps.', pages };
  }
  const autoPages = pages.filter((p) => p.supported && !p.paste).length;
  const paste = autoPages === 0 && pages.some((p) => p.paste);
  return {
    who: autoPages > 0 ? 'auto' : pages.some((p) => p.update) ? 'update' : paste ? 'auto' : 'you',
    ...(paste ? { paste } : {}),
    autoPages,
    totalPages,
    reason: autoPages === totalPages ? null : code === 'invalid_schema_type' ? (pages.find((p) => !p.supported || p.paste)?.reason || null) : `${totalPages - autoPages} of ${totalPages} page${totalPages === 1 ? '' : 's'} use an editor Odito does not fix in this version.`,
    pages,
  };
}

const MAX_PAGES_PER_ISSUE = 500;
const CACHE_MS = 2 * 60 * 1000;
const siteCache = new Map(); // projectId -> { at, value }

async function readSite(projectId, d, { refresh = false } = {}) {
  const hit = siteCache.get(String(projectId));
  if (!refresh && hit && d.now() - hit.at < CACHE_MS) return hit.value;
  let value;
  const status = await d.wordPressService.getConnectionStatus(projectId);
  if (!status?.connected) value = siteStateOf({ connected: false, plugin: await d.pluginStatus(projectId).catch(() => null) });
  else {
    try {
      const connection = await d.wordPressService.getHydratedConnectionOrThrow(projectId);
      value = siteStateOf({ connected: true, bridge: await d.bridgeService.getBridgeStatus(connection) });
    } catch (error) {
      value = siteStateOf({ connected: true, error });
    }
  }
  siteCache.set(String(projectId), { at: d.now(), value });
  return value;
}

const siteDeps = async (deps) => ({
  wordPressService: deps.wordPressService || (await import('../../external_integration/service/wordPressService.js')).default,
  bridgeService: deps.bridgeService || (await import('../../external_integration/service/oditoSeoBridgeService.js')).default,
  // tests that inject their own connection service have no plugin row to read
  pluginStatus: deps.pluginStatus || (deps.wordPressService ? async () => null : async (id) => (await import('../../external_integration/service/wordPressPluginService.js')).default.getPluginStatus(id)),
  now: deps.now || (() => Date.now()),
});

/** The site's state on its own (the schema check card); refresh skips the 2-minute cache. */
export async function getSiteState(projectId, { refresh = false } = {}, deps = {}) {
  return readSite(projectId, await siteDeps(deps), { refresh });
}

/** Open issues of the seven codes -> { code: [url, ...] } (same filter as the On-Page list). */
async function openIssuePages(db, projectId) {
  const rows = await db.collection('seo_page_issues').aggregate([
    { $match: { projectId, issue_code: { $in: [...AUTHOR_FIX_ISSUE_CODES] }, status: 'open', category: { $ne: 'Accessibility' } } },
    { $group: { _id: { code: '$issue_code', url: '$page_url' }, pageType: { $first: '$context.page_type' }, manualReason: { $first: '$context.manual_reason' } } },
  ]).toArray();
  const out = {};
  const schemaPages = new Map(); // what the audit says each page is (only for the schema type issue)
  for (const r of rows) {
    (out[r._id.code] ||= []).push(r._id.url);
    if (r._id.code === 'invalid_schema_type') schemaPages.set(r._id.url, r);
  }
  return { byCode: out, schemaPages };
}

async function pageMarkers(db, projectId, urls) {
  if (!urls.length) return new Map();
  const project = { url: 1 };
  for (const [key, regex] of BUILDER_MARKERS) project[key] = { $regexMatch: { input: { $ifNull: ['$raw_html', ''] }, regex, options: 'i' } };
  const rows = await db.collection('seo_page_data').aggregate([{ $match: { projectId, url: { $in: urls } } }, { $project: project }]).toArray();
  return new Map(rows.map((r) => [r.url, r]));
}

export async function getAuthorFixEligibility(projectId, deps = {}) {
  const d = {
    db: deps.db || mongoose.connection.db,
    ...(await siteDeps(deps)),
  };
  const pid = new mongoose.Types.ObjectId(String(projectId));
  const [site, { byCode, schemaPages }] = await Promise.all([readSite(projectId, d), openIssuePages(d.db, pid)]);
  const allUrls = [...new Set(Object.values(byCode).flat())];
  const markers = site.state === 'ready' ? await pageMarkers(d.db, pid, allUrls) : new Map();
  const issues = {};
  for (const code of AUTHOR_FIX_ISSUE_CODES) {
    const urls = (byCode[code] || []).slice(0, MAX_PAGES_PER_ISSUE);
    if (!urls.length) continue;
    const pages = urls.map((u) => pageVerdict(u, site.state === 'ready' ? builderOf(markers.get(u) || null) : 'unknown'));
    issues[code] = issueVerdict(code, site, code === 'invalid_schema_type' && site.state === 'ready' ? pages.map((p) => schemaTypePage(p, schemaPages.get(p.url), site)) : pages);
  }
  return { site, issues };
}

/** Tests only. */
export function clearEligibilityCache() { siteCache.clear(); }

export default { getAuthorFixEligibility, getSiteState, siteBlock, AUTHOR_FIX_ISSUE_CODES, AUTHOR_FIX_MIN_BRIDGE };
