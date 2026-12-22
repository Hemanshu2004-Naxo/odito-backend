/**
 * How a weekly auto task reaches the site.
 *
 *   WordPress (the Odito plugin, or the SEO Bridge with an Application Password) when WordPress is connected; otherwise a tested Wix connection; otherwise nothing
 *   (the task is shown as DIY with the suggested value: manualFallback).
 *   Wix writes SEO titles and meta descriptions only (Item SEO Tags); alt text on Wix stays DIY.
 *
 * loadSiteConnections reads only status fields (never the Wix API key) plus the detected platform, which picks the
 * wording ("Connect Wix" vs "Connect WordPress", Wix editor vs WordPress editor steps).
 */
import mongoose from 'mongoose';
import { detectSitePlatform } from '../../external_integration/service/sitePlatform.js';
import { canApplyFixes, pluginConnection } from '../../external_integration/service/pluginTransport.js';
import { fieldsOf } from './fields.js';

export const PLATFORM_FIELDS = Object.freeze({
  wordpress: Object.freeze(['title', 'meta_description', 'image_alt']),
  wix: Object.freeze(['title', 'meta_description']),
});

/** 'wordpress' | 'wix' | null: where this project's auto fixes can be written now. */
export function applyPlatform(ctx) {
  if (ctx?.wordpress?.connected) return 'wordpress';
  if (ctx?.wix?.connected) return 'wix';
  return null;
}

/** Whether every field of this catalog entry can be written on the project's connected platform. */
export function canApply(ctx, catalogId) {
  const p = applyPlatform(ctx);
  const spec = fieldsOf(catalogId);
  return !!p && !!spec && spec.fields.every((f) => PLATFORM_FIELDS[p].includes(f));
}

/** The site's platform for wording: the connected one, else the detected one (wix / wordpress), else null. */
export function sitePlatformOf(ctx) {
  return applyPlatform(ctx) || (['wix', 'wordpress'].includes(ctx?.site?.platform) ? ctx.site.platform : null);
}

/** { wordpress: {connected, connectionId}, wix: {connected, connectionId}, site: {platform} } from the database. */
export async function loadSiteConnections(projectId, { db = mongoose.connection.db, mainUrl } = {}) {
  const pid = new mongoose.Types.ObjectId(String(projectId));
  const [wp, plugin, wix, project] = await Promise.all([
    db.collection('wordpressconnections').findOne({ project_id: pid }, { projection: { status: 1 } }),
    db.collection('wordpressplugininstallations').findOne({ project_id: pid, status: 'active' }, { projection: { status: 1, site_url: 1, project_id: 1, signing_key_id: 1, pending_signing_key_id: 1, connection_ref_id: 1 } }),
    db.collection('wixconnections').findOne({ project_id: pid }, { projection: { status: 1, 'homepage.item_id': 1 } }),
    mainUrl === undefined ? db.collection('seoprojects').findOne({ _id: pid }, { projection: { main_url: 1 } }) : null,
  ]);
  // The same choice, and the same id, as wordPressService.getHydratedConnectionOrThrow().
  const wordpress = canApplyFixes(plugin)
    ? { connected: true, connectionId: String(pluginConnection(plugin)._id) }
    : { connected: !!wp && wp.status === 'connected', connectionId: wp?._id ? String(wp._id) : null };
  const wixState = { connected: !!wix && wix.status === 'connected' && !!wix.homepage?.item_id, connectionId: wix?._id ? String(wix._id) : null };
  const loadCrawlSignals = async () => {
    const doc = await db.collection('seo_page_data').findOne({ projectId: pid }, { sort: { _id: -1 }, projection: { 'meta_tags.generator': 1, cms: 1 } });
    const g = doc?.meta_tags?.generator;
    return { generators: Array.isArray(g) ? g.map(String) : g ? [String(g)] : [], cms: typeof doc?.cms === 'string' ? doc.cms : null };
  };
  const detected = await detectSitePlatform({ projectId: pid, mainUrl: mainUrl === undefined ? project?.main_url ?? null : mainUrl, wixConnected: wixState.connected, wordpressConnected: wordpress.connected, loadCrawlSignals });
  return { wordpress, wix: wixState, site: { platform: detected.platform } };
}

export default { PLATFORM_FIELDS, applyPlatform, canApply, sitePlatformOf, loadSiteConnections };
