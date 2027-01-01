/**
 * Builds the tool context (ctx) on the SERVER, from an authenticated request or a job, never from tool input.
 *
 *   ctx = { projectId, project: { id, name, mainUrl, industry }, userId, runId, plan: { id, status },
 *           connections: { wordpress: { connected, bridgeInstalled, bridgeVersion, problem },
 *                          wix: { connected, homepageUrl, siteUrl },
 *                          searchConsole: { connected, siteUrl }, analytics: { connected }, businessProfile: { connected } },
 *           site: { platform, platformSource } }
 *
 * ctx holds FACTS about connections (connected or not, Bridge version, the selected Search Console property), never a
 * connection document, token or password. A handler that needs a connection loads it again by projectId through the
 * existing services. The returned object is deeply frozen, so no handler can change it.
 */
import mongoose from 'mongoose';
import { isSiteAccessError } from '../../external_integration/signing/pushErrors.js';

const deepFreeze = (o) => {
  if (o && typeof o === 'object' && !Object.isFrozen(o)) {
    Object.freeze(o);
    for (const v of Object.values(o)) deepFreeze(v);
  }
  return o;
};

/**
 * The last answer of each project's WordPress site about the plugin. Asking the site takes up to several seconds, so a run
 * that changes nothing (reuseSiteCheck) uses an answer up to 5 minutes old; the settings page and every change ask again.
 */
const SITE_CHECK_TTL_MS = 5 * 60_000;
const SITE_CHECKS_MAX = 500;
const siteChecks = new Map(); // projectId -> { at, siteUrl, bridge, problem }

export async function checkSite({ projectId, siteUrl, reuse, ask, now = Date.now }) {
  const known = siteChecks.get(projectId);
  if (reuse && known && known.siteUrl === siteUrl && now() - known.at < SITE_CHECK_TTL_MS) return known;
  const fresh = { at: now(), siteUrl, ...(await ask()) };
  siteChecks.delete(projectId);
  siteChecks.set(projectId, fresh);
  if (siteChecks.size > SITE_CHECKS_MAX) siteChecks.delete(siteChecks.keys().next().value);
  return fresh;
}

async function askSite(wp) {
  try {
    const { default: bridgeService } = await import('../../external_integration/service/oditoSeoBridgeService.js');
    const status = await bridgeService.getBridgeStatus(wp);
    return { bridge: { installed: !!status.installed, version: status.bridgeVersion || null }, problem: null };
  } catch (error) {
    // Site unreachable now: treat as no Bridge; WordPress tools needing it are simply not listed. When the plugin connection
    // knows why (blocked, wrong clock, not allowed any more), the precheck says that instead of "install the plugin".
    const problem = isSiteAccessError(error) || error?.help ? { code: error.code, title: error.help?.title ?? null, message: error.message, steps: error.help?.steps ?? [] } : null;
    return { bridge: { installed: false, version: null }, problem };
  }
}

async function defaultLoadConnections({ projectId, userId, mainUrl = null, reuseSiteCheck = false }) {
  const [{ default: wordPressService }, { default: GoogleConnection }, { default: WixConnection }, { detectSitePlatform }] = await Promise.all([
    import('../../external_integration/service/wordPressService.js'),
    import('../../app_user/model/GoogleConnection.js'),
    import('../../external_integration/model/WixConnection.js'),
    import('../../external_integration/service/sitePlatform.js'),
  ]);
  const [wp, wix, sc, ga, gbp] = await Promise.all([
    // The paired plugin or a saved Application Password; null when neither works.
    wordPressService.getHydratedConnectionOrThrow(projectId).catch((error) => { if (['NOT_CONNECTED', 'NEEDS_RECONNECT'].includes(error?.code) || [404, 409].includes(error?.statusCode)) return null; throw error; }),
    // Projection without api_key: ctx never holds a credential.
    WixConnection.findOne({ project_id: projectId }, { status: 1, site_url: 1, 'homepage.url': 1, 'homepage.item_id': 1 }).lean(),
    GoogleConnection.findOne({ user_id: userId, project_id: projectId, purpose: 'search_console', status: 'active' }, { search_console_site_url: 1 }).lean(),
    GoogleConnection.findOne({ user_id: userId, project_id: projectId, purpose: 'analytics', status: 'active' }, { analytics_property_id: 1 }).lean(),
    GoogleConnection.findOne({ user_id: userId, project_id: projectId, purpose: 'business_profile', status: 'active' }, { business_location_id: 1 }).lean(),
  ]);
  const { bridge, problem } = wp
    ? await checkSite({ projectId: String(projectId), siteUrl: wp.site_url ?? null, reuse: reuseSiteCheck, ask: () => askSite(wp) })
    : { bridge: { installed: false, version: null }, problem: null };
  // Wix counts as connected only once Test Connection matched the homepage (the only page Odito can write on Wix).
  const wixConnected = wix?.status === 'connected' && !!wix?.homepage?.item_id;
  let site = { platform: 'unknown', platformSource: 'none' };
  try {
    const p = await detectSitePlatform({ projectId, mainUrl, wixConnected: !!wix, wordpressConnected: !!wp });
    site = { platform: p.platform, platformSource: p.source };
  } catch { /* unknown */ }
  return {
    site,
    wordpress: { connected: !!wp, bridgeInstalled: bridge.installed, bridgeVersion: bridge.version, problem },
    wix: { connected: wixConnected, saved: !!wix, homepageUrl: wixConnected ? wix.homepage.url || null : null, siteUrl: wixConnected ? wix.site_url || wix.homepage.url || null : null },
    searchConsole: { connected: !!sc?.search_console_site_url, siteUrl: sc?.search_console_site_url || null },
    analytics: { connected: !!ga?.analytics_property_id },
    businessProfile: { connected: !!gbp?.business_location_id },
  };
}

/**
 * A run id is null or a 24-character hex ObjectId string. (mongoose.isValidObjectId also accepts any 12-character
 * string, so it is not used here.) AgentChange.runId and proposedBy.runId are ObjectIds.
 */
export const isRunId = (value) => value == null || (typeof value === 'string' && /^[0-9a-f]{24}$/i.test(value))
  || (value instanceof mongoose.Types.ObjectId);

/**
 * @param {{ project: object, user: object, runId?: string|null, loadConnections?: Function }} args
 *   project: the ownership-checked SeoProject (req.project); user: the authenticated user (req.user)
 */
export async function buildToolContext({ project, user, runId = null, reuseSiteCheck = false, loadConnections = defaultLoadConnections }) {
  if (!project?._id || !user?._id) throw new Error('A verified project and an authenticated user are required to build a tool context.');
  if (runId != null && !isRunId(runId)) throw new Error('runId must be a 24-character hex ObjectId (AgentChange.runId is an ObjectId).');
  if (project.user_id && String(project.user_id) !== String(user._id)) throw new Error('The project does not belong to this user.');
  const projectId = String(project._id);
  const userId = String(user._id);
  const connections = await loadConnections({ projectId, userId, mainUrl: project.main_url ?? null, reuseSiteCheck });
  return deepFreeze({
    projectId,
    project: { id: projectId, name: project.project_name ?? null, mainUrl: project.main_url ?? null, industry: project.industry ?? null },
    userId,
    runId: runId == null ? null : String(runId),
    plan: { id: user.subscription?.plan ?? null, status: user.subscription?.status ?? null },
    connections: {
      wordpress: { connected: false, bridgeInstalled: false, bridgeVersion: null, ...(connections?.wordpress || {}) },
      wix: { connected: false, saved: false, homepageUrl: null, siteUrl: null, ...(connections?.wix || {}) },
      searchConsole: { connected: false, siteUrl: null, ...(connections?.searchConsole || {}) },
      analytics: { connected: false, ...(connections?.analytics || {}) },
      businessProfile: { connected: false, ...(connections?.businessProfile || {}) },
    },
    site: { platform: 'unknown', platformSource: 'none', ...(connections?.site || {}) },
  });
}

export default { buildToolContext };
