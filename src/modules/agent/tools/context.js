/**
 * Builds the tool context (ctx) on the SERVER, from an authenticated request or a job, never from tool input.
 *
 *   ctx = { projectId, project: { id, name, mainUrl, industry }, userId, runId, plan: { id, status },
 *           connections: { wordpress: { connected, bridgeInstalled, bridgeVersion },
 *                          searchConsole: { connected, siteUrl }, businessProfile: { connected } } }
 *
 * ctx holds FACTS about connections (connected or not, Bridge version, the selected Search Console property), never a
 * connection document, token or password. A handler that needs a connection loads it again by projectId through the
 * existing services. The returned object is deeply frozen, so no handler can change it.
 */
import mongoose from 'mongoose';

const deepFreeze = (o) => {
  if (o && typeof o === 'object' && !Object.isFrozen(o)) {
    Object.freeze(o);
    for (const v of Object.values(o)) deepFreeze(v);
  }
  return o;
};

async function defaultLoadConnections({ projectId, userId }) {
  const [{ default: WordPressConnection }, { default: GoogleConnection }] = await Promise.all([
    import('../../external_integration/model/WordPressConnection.js'),
    import('../../app_user/model/GoogleConnection.js'),
  ]);
  const [wp, sc, gbp] = await Promise.all([
    WordPressConnection.findOne({ project_id: projectId, status: 'connected' }),
    GoogleConnection.findOne({ user_id: userId, project_id: projectId, purpose: 'search_console', status: 'active' }, { search_console_site_url: 1 }).lean(),
    GoogleConnection.findOne({ user_id: userId, project_id: projectId, purpose: 'business_profile', status: 'active' }, { business_location_id: 1 }).lean(),
  ]);
  let bridge = { installed: false, version: null };
  if (wp) {
    try {
      const { default: bridgeService } = await import('../../external_integration/service/oditoSeoBridgeService.js');
      const status = await bridgeService.getBridgeStatus(wp);
      bridge = { installed: !!status.installed, version: status.bridgeVersion || null };
    } catch { /* site unreachable now: treat as no Bridge; WordPress tools needing it are simply not listed */ }
  }
  return {
    wordpress: { connected: !!wp, bridgeInstalled: bridge.installed, bridgeVersion: bridge.version },
    searchConsole: { connected: !!sc?.search_console_site_url, siteUrl: sc?.search_console_site_url || null },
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
export async function buildToolContext({ project, user, runId = null, loadConnections = defaultLoadConnections }) {
  if (!project?._id || !user?._id) throw new Error('A verified project and an authenticated user are required to build a tool context.');
  if (runId != null && !isRunId(runId)) throw new Error('runId must be a 24-character hex ObjectId (AgentChange.runId is an ObjectId).');
  if (project.user_id && String(project.user_id) !== String(user._id)) throw new Error('The project does not belong to this user.');
  const projectId = String(project._id);
  const userId = String(user._id);
  const connections = await loadConnections({ projectId, userId });
  return deepFreeze({
    projectId,
    project: { id: projectId, name: project.project_name ?? null, mainUrl: project.main_url ?? null, industry: project.industry ?? null },
    userId,
    runId: runId == null ? null : String(runId),
    plan: { id: user.subscription?.plan ?? null, status: user.subscription?.status ?? null },
    connections: {
      wordpress: { connected: false, bridgeInstalled: false, bridgeVersion: null, ...(connections?.wordpress || {}) },
      searchConsole: { connected: false, siteUrl: null, ...(connections?.searchConsole || {}) },
      businessProfile: { connected: false, ...(connections?.businessProfile || {}) },
    },
  });
}

export default { buildToolContext };
