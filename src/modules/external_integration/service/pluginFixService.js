/**
 * "Fix with AI" from the WordPress plugin: POST /wordpress/plugin/fix, GET /wordpress/plugin/fix/:runId and
 * POST /wordpress/plugin/fix/:runId/decision.
 *
 * Starts the SAME agent run the dashboard's button starts, as the project's owner. A person approves every change: a
 * signed-in user in Odito, or an administrator of the paired site in WordPress (decideFix). The change is written through
 * the paired plugin (signed requests), or a saved WordPress Application Password on sites that still use one.
 *
 * Trust: the project comes only from the authenticated installation. The issue must be open in Odito's own audit, and the
 * agent is told Odito's stored title, never the one the plugin sent. wp_user is recorded for information only: that the person
 * may approve is checked by the plugin (manage_options), and Odito trusts the site's own credential for it.
 */
import mongoose from 'mongoose';
import SeoProject from '../../app_user/model/SeoProject.js';
import User from '../../user/model/User.js';
import wordPressService from './wordPressService.js';
import AgentRun from '../../agent/model/AgentRun.js';
import AgentChange from '../../agent/model/AgentChange.js';
import AgentSuggestion from '../../agent/model/AgentSuggestion.js';
import { capabilitiesForProject } from '../../agent/service/capabilityConditions.js';
import { buildIssueRequest, fixName } from '../../agent/service/issueRequest.js';
import { AUTHOR_FIX_ISSUE_CODES } from '../../author_schema_fix/service/eligibility.js';
import { utcDayStart } from '../../agent/costControls.js';
import { normalizeSiteHost, pageUrlKey } from '../../../utils/siteHost.js';
import { getEnvVar } from '../../../config/env.js';
import { LoggerUtil } from '../../../utils/LoggerUtil.js';
import { allowedSiteHosts, MIN_FIX_PLUGIN_VERSION } from './wordPressPluginService.js';
import { isVersionAtLeast } from './seoBridgeVersion.js';
import { siteIssues, pageIssues, plainText } from './pluginIssuesService.js';
import { deriveFixStatus, OPEN_FIX_STATUSES } from './pluginFixStatus.js';
import { noteRunFinished } from './pluginFixNotices.js';
import { startDecision, decisionState } from './pluginFixDecision.js';

export const MAX_FIX_RUNS_PER_DAY = 20;
const RECENT_ROOTS = 50; // read to skip pages already fixed; only the newest few can still be going
const DUPLICATE_CHECK = 3;

export class PluginFixError extends Error {
  constructor(statusCode, code, message, extra = null) { super(message); this.name = 'PluginFixError'; this.statusCode = statusCode; this.code = code; this.extra = extra; }
}

const oid = (v) => new mongoose.Types.ObjectId(String(v));

/** Data access and collaborators, swappable in tests (no database, no AI there). */
export const fixDeps = {
  loadProject: (projectId) => SeoProject.findById(projectId).select('project_name main_url user_id').lean(),
  loadOwner: (userId) => User.findById(userId).select('subscription').lean(),
  /** What fixes can be sent through: the paired plugin once it may apply fixes, or a saved Application Password. */
  loadConnection: async (projectId) => {
    const s = await wordPressService.getConnectionStatus(projectId);
    return { status: s.connected ? 'connected' : s.status, site_url: s.applicationPassword?.siteUrl ?? null };
  },
  capabilities: (projectId) => capabilitiesForProject(projectId),
  siteIssues: (projectId) => siteIssues(projectId),
  pageIssues: (projectId, url) => pageIssues(projectId, url),
  countRunsSince: (projectId, since) => AgentRun.countDocuments({ projectId: oid(projectId), createdAt: { $gte: since }, 'origin.source': 'wordpress_plugin' }),
  recentRoots: (projectId, issueCode, urlKey) => AgentRun.find({ projectId: oid(projectId), 'origin.source': 'wordpress_plugin', 'origin.issueCode': issueCode, 'origin.urlKey': urlKey }).sort({ createdAt: -1 }).limit(RECENT_ROOTS).lean(),
  findRoot: (projectId, runId) => AgentRun.findOne({ _id: oid(runId), projectId: oid(projectId), 'origin.source': 'wordpress_plugin' }).lean(),
  loadRecords: defaultLoadRecords,
  getRunner: async () => (await import('../../agent/service/agentRunner.js')).getAgentRunner(),
  startAuthorFix: async (input) => (await import('../../author_schema_fix/controller/authorFixEntryController.js')).startAuthorFixHandoff(input),
  noteRunFinished: (root) => noteRunFinished(root),
  appUrl: () => getEnvVar('CORS_ORIGIN'),
  now: () => new Date(),
};

async function defaultLoadRecords(root) {
  const projectId = oid(root.projectId);
  const chatId = root.conversationId ?? root._id;
  const runs = await AgentRun.find({ projectId, conversationId: chatId }).sort({ createdAt: 1 }).limit(100).lean();
  const ids = runs.map((r) => r._id);
  const taskIds = (root.authorFix?.pages || []).map((p) => p.taskId);
  const [suggestions, authorPlans] = await Promise.all([
    AgentSuggestion.find({ projectId, runId: { $in: ids } }).sort({ createdAt: 1 }).limit(100).lean(),
    taskIds.length ? loadAuthorPlans(root, taskIds) : [],
  ]);
  const changeIds = suggestions.map((s) => s.changeId).filter(Boolean);
  const changes = await AgentChange.find({ projectId, $or: [{ runId: { $in: ids } }, { _id: { $in: changeIds } }] }).sort({ createdAt: 1 }).limit(100).lean();
  return { runs, suggestions, changes, authorPlans };
}

/** Each task's newest plan made since this fix started (an older fix of the same page says nothing about this one). */
async function loadAuthorPlans(root, taskIds) {
  const [{ default: Plan }, { describePlan }] = await Promise.all([
    import('../../author_schema_fix/model/AuthorSchemaFixPlan.js'),
    import('../../author_schema_fix/service/fixPlanService.js'),
  ]);
  const plans = await Plan.find({ projectId: oid(root.projectId), taskId: { $in: taskIds }, createdAt: { $gte: root.createdAt } }).sort({ createdAt: -1 }).lean();
  const newest = new Map();
  for (const p of plans) if (!newest.has(String(p.taskId))) newest.set(String(p.taskId), p);
  return [...newest.values()].map((p) => { const plan = describePlan(p); return { id: String(p._id), plan, pageStatus: plan.pageStatus, pageUrl: p.pageUrl, createdAt: p.createdAt, updatedAt: p.updatedAt }; });
}

const appBase = () => String(fixDeps.appUrl() || '').split(',')[0].trim().replace(/\/+$/, '');
/** Settings -> Connected accounts, where WordPress is connected for making changes. */
const settingsUrl = (projectId) => `${appBase()}/app/settings/profile?project=${encodeURIComponent(String(projectId))}`;

/** The page in Odito where the owner reviews this fix. ?project selects the project there. */
export function reviewUrl(runId, projectId) {
  return `${appBase()}/app/agent?run=${encodeURIComponent(String(runId))}&project=${encodeURIComponent(String(projectId))}`;
}

export async function fixStatusOf(root) {
  return deriveFixStatus({ root, ...(await fixDeps.loadRecords(root)), now: fixDeps.now(), deciding: decisionState(root._id) });
}

// ── one start at a time per project ───────────────────────────────────────────────────────
// Makes "is there already a run? if not, start one" and the daily cap safe against double clicks.
// ASSUMES ONE BACKEND PROCESS: the lock lives in this process's memory. With several backend instances two clicks could each
// start a run; that would need a database lock (e.g. a unique key on the open fix, like AgentChange.openKey).
const locks = new Map();
async function withProjectLock(projectId, fn) {
  const key = String(projectId);
  const previous = locks.get(key) || Promise.resolve();
  const current = previous.catch(() => {}).then(fn);
  locks.set(key, current);
  try { return await current; } finally { if (locks.get(key) === current) locks.delete(key); }
}

// ── start ──────────────────────────────────────────────────────────────────────────────

/** Runner refusals -> the plugin's own stable codes and wording. */
function fromRunnerError(error) {
  const code = error?.code;
  if (code === 'DAILY_BUDGET_REACHED' || code === 'SITE_DAILY_BUDGET_REACHED' || code === 'DAILY_TOKEN_CAP_REACHED') {
    return new PluginFixError(429, 'BUDGET_EXCEEDED', 'Odito\'s AI has reached its usage limit for today. It will be available again tomorrow.');
  }
  if (code === 'PLAN_LIMIT_REACHED') return new PluginFixError(429, 'PLAN_LIMIT_REACHED', 'Your Odito plan\'s monthly AI usage is used up.');
  if (code === 'PLAN_NOT_ALLOWED') return new PluginFixError(403, 'PLAN_NOT_ALLOWED', 'Your Odito plan does not include AI fixes.');
  if (code === 'TOO_MANY_ACTIVE_RUNS' || code === 'AGENT_BUSY') return new PluginFixError(409, 'AGENT_BUSY', 'Odito is already working on other fixes. Try again in a few minutes.');
  if (code === 'AGENT_RUNS_DISABLED' || code === 'LLM_NOT_CONFIGURED') return new PluginFixError(503, 'AGENT_UNAVAILABLE', 'AI fixes are not available right now. Try again later.');
  if (code === 'NOT_AUTO_FIXABLE') return new PluginFixError(400, 'NOT_FIXABLE', plainText(error.message) || 'Odito cannot fix this issue automatically on this site.');
  if (code === 'BRIDGE_UPDATE_REQUIRED') return new PluginFixError(409, 'NEEDS_BRIDGE', plainText(error.message) || 'Install the latest Odito plugin on this site, then try again.');
  if (code === 'ISSUE_NOT_OPEN') return issueNotOpen();
  return null;
}
const issueNotOpen = () => new PluginFixError(409, 'ISSUE_NOT_OPEN', 'This issue is no longer open in Odito\'s last audit. Refresh the list.');

/** The issue as Odito stored it. The plugin's title only picks between rows of the same code; it is never used as text. */
async function findIssue(projectId, { issueCode, title, url, siteScope }) {
  const pick = (issues) => {
    const rows = issues.filter((i) => i.issue_code === issueCode);
    return rows.find((i) => title && i.title === title) || rows[0] || null;
  };
  if (url && !siteScope) {
    const { issues, matchedUrl } = await fixDeps.pageIssues(projectId, url);
    const row = pick(issues);
    return row && matchedUrl ? { title: row.title, urls: [matchedUrl], totalPages: 1 } : null;
  }
  const row = pick(await fixDeps.siteIssues(projectId));
  return row && row.page_urls.length ? { title: row.title, urls: row.page_urls, totalPages: Math.max(row.page_count, row.page_urls.length) } : null;
}

/**
 * @param installation the authenticated installation (req.pluginInstallation)
 * @param {{ issueCode, title?, url?, wpUser?: { id, name } }} input already validated
 * @returns {Promise<{ ok: true, run_id, status, review_url, existing: boolean }>}
 */
export async function startFix(installation, { issueCode, title = null, url = null, wpUser = null }) {
  const projectId = String(installation.project_id);
  const project = await fixDeps.loadProject(projectId);
  if (!project) throw new PluginFixError(404, 'PROJECT_NOT_FOUND', 'The Odito project for this site no longer exists.');
  const connection = await fixDeps.loadConnection(projectId);

  if (url) {
    const host = normalizeSiteHost(url);
    if (!host || !allowedSiteHosts(project, connection).includes(host) || !pageUrlKey(url)) {
      throw new PluginFixError(400, 'URL_NOT_IN_PROJECT', 'This URL is not on the website of the connected Odito project.');
    }
  }

  const capability = (await fixDeps.capabilities(projectId)).find((c) => c.issueCodes.includes(issueCode));
  if (!capability || !capability.platforms.includes('wordpress') || capability.site?.fixable === false) {
    throw new PluginFixError(400, 'NOT_FIXABLE', plainText(capability?.site?.reason) || 'Odito cannot fix this issue automatically. Follow the recommendation to fix it by hand.');
  }
  if (connection?.status !== 'connected') {
    const message = isVersionAtLeast(installation.plugin_version, MIN_FIX_PLUGIN_VERSION, { unknownIs: false })
      ? 'Odito is not allowed to apply fixes on this site yet. An administrator can allow it in WordPress under Settings → Odito.'
      : `To apply fixes, update the Odito plugin on this site to version ${MIN_FIX_PLUGIN_VERSION} or newer.`;
    throw new PluginFixError(409, 'NEEDS_WP_CONNECTION', message, { settings_url: settingsUrl(projectId) });
  }

  const siteScope = capability.scope === 'site'; // one change for every page, wherever the button was clicked
  const issue = await findIssue(projectId, { issueCode, title, url, siteScope });
  if (!issue) throw issueNotOpen();
  const urlKey = url && !siteScope ? pageUrlKey(url) : null;

  return withProjectLock(projectId, async () => {
    const roots = await fixDeps.recentRoots(projectId, issueCode, urlKey);
    for (const root of roots.slice(0, DUPLICATE_CHECK)) {
      // eslint-disable-next-line no-await-in-loop
      const { status } = await fixStatusOf(root);
      if (OPEN_FIX_STATUSES.includes(status)) {
        return { ok: true, run_id: String(root._id), status, review_url: reviewUrl(root._id, projectId), existing: true };
      }
    }

    // Counted from stored runs (a restart does not reset it), per project: a project has one paired installation, and pairing
    // again must not hand out a new allowance.
    if (await fixDeps.countRunsSince(projectId, utcDayStart(fixDeps.now())) >= MAX_FIX_RUNS_PER_DAY) {
      throw new PluginFixError(429, 'FIX_LIMIT_REACHED', `This site has used its ${MAX_FIX_RUNS_PER_DAY} AI fixes for today. Try again tomorrow, or continue in Odito.`);
    }

    // One page per click: a page already fixed from here (recheck is stored once a change was applied) goes last, so the next
    // click takes the next page even while Odito's list still shows the fixed one.
    const fixed = new Set(roots.filter((r) => r.origin?.recheck).flatMap((r) => [r.origin.recheck.pageUrl, r.origin.pageUrl]));
    issue.urls = [...issue.urls.filter((u) => !fixed.has(u)), ...issue.urls.filter((u) => fixed.has(u))];

    const owner = await fixDeps.loadOwner(project.user_id);
    if (!owner) throw new PluginFixError(404, 'PROJECT_NOT_FOUND', 'The Odito project for this site no longer has an owner.');
    const origin = {
      source: 'wordpress_plugin',
      installationId: installation._id,
      wpUser: wpUser ? { id: wpUser.id ?? null, name: plainText(wpUser.name, 100) } : null,
      issueCode, urlKey, pageUrl: issue.urls[0], totalPages: issue.totalPages,
    };
    const common = { projectId, userId: String(project.user_id), planId: owner.subscription?.plan ?? null, origin };

    let runId;
    try {
      if (AUTHOR_FIX_ISSUE_CODES.includes(issueCode)) {
        ({ runId } = await fixDeps.startAuthorFix({ ...common, issueCode, pageUrls: urlKey ? issue.urls : null }));
      } else {
        const runner = await fixDeps.getRunner();
        ({ runId } = await runner.startRun({ ...common, task: { kind: 'custom', maxProposals: 1, text: buildIssueRequest({ title: issue.title, fix: fixName(capability), urls: issue.urls, totalPages: issue.totalPages, scope: capability.scope }) } }));
      }
    } catch (error) {
      const mapped = fromRunnerError(error);
      if (mapped) throw mapped;
      throw error;
    }
    LoggerUtil.info('plugin_fix_started', { runId, projectId, installationId: String(installation._id), issueCode, onePage: !!urlKey });
    watchRun(projectId, runId);
    return { ok: true, run_id: String(runId), status: 'queued', review_url: reviewUrl(runId, projectId), existing: false };
  });
}

/** Tells the owner when the finished run waits for approval. In the background; never fails the request. */
function watchRun(projectId, runId) {
  (async () => {
    const runner = await fixDeps.getRunner();
    await runner.waitFor(runId);
    const root = await fixDeps.findRoot(projectId, runId);
    if (root && (await fixStatusOf(root)).status === 'awaiting_approval') await fixDeps.noteRunFinished(root);
  })().catch((error) => LoggerUtil.warn('plugin_fix_notice_failed', { runId: String(runId), message: error?.message }));
}

// ── status ─────────────────────────────────────────────────────────────────────────────

export async function getFix(installation, runId) {
  const projectId = String(installation.project_id);
  const root = await fixDeps.findRoot(projectId, runId);
  if (!root) throw new PluginFixError(404, 'FIX_NOT_FOUND', 'This fix was not found.');
  return publicFix(root, await fixStatusOf(root));
}

function publicFix(root, s) {
  const projectId = String(root.projectId);
  return {
    ok: true,
    run_id: String(root._id),
    status: s.status,
    changes: s.changes,
    pages_total: root.origin.totalPages || 1,
    pages_done: s.pagesDone,
    // After "applied": "started" = Odito is checking the page now; "skipped" / null = it clears with the next audit.
    recheck: root.origin.recheck?.state ?? null,
    review_url: reviewUrl(root._id, projectId),
    ...(s.errorCode ? { error_code: s.errorCode } : {}),
    ...(s.errorCode === 'NEEDS_WP_CONNECTION' ? { settings_url: settingsUrl(projectId) } : {}),
    ...(s.errorMessage ? { error_message: s.errorMessage } : {}),
  };
}

// ── apply / reject from WordPress ─────────────────────────────────────────────────────────

/**
 * An administrator of the paired site approves or rejects one waiting change. `version` is what was on their screen: a
 * change that is different by now is refused (FIX_CHANGED), so nobody approves something they did not see.
 * @param {{ item: string, version: string, decision: 'apply'|'reject', wpUser?: { id, name } }} input already validated
 * @returns the fix like getFix, normally "running": the work goes on after the answer (see pluginFixDecision.js)
 */
export async function decideFix(installation, runId, { item, version, decision, wpUser = null }) {
  const projectId = String(installation.project_id);
  const root = await fixDeps.findRoot(projectId, runId);
  if (!root) throw new PluginFixError(404, 'FIX_NOT_FOUND', 'This fix was not found.');
  const busy = () => new PluginFixError(409, 'FIX_BUSY', 'Odito is already carrying out your last choice for this fix.');
  if (decisionState(root._id).busy) throw busy();

  const waiting = (await fixStatusOf(root)).items.find((i) => i.decision && `${i.decision.kind}-${i.decision.id}` === item);
  if (!waiting) throw new PluginFixError(409, 'FIX_ALREADY_DECIDED', 'This change is no longer waiting for approval.');
  if (waiting.decision.version !== version) throw new PluginFixError(409, 'FIX_CHANGED', 'This change was updated in the meantime. Read it again before you decide.');
  if (decision === 'reject' && !waiting.decision.canReject) throw new PluginFixError(400, 'NOT_REJECTABLE', 'This change cannot be rejected here. It is not applied unless you approve it.');
  if ((await fixDeps.loadConnection(projectId))?.status !== 'connected') {
    throw new PluginFixError(409, 'NEEDS_WP_CONNECTION', 'Odito is not allowed to apply fixes on this site yet. An administrator can allow it in WordPress under Settings → Odito.', { settings_url: settingsUrl(projectId) });
  }
  const project = await fixDeps.loadProject(projectId);
  const owner = project ? await fixDeps.loadOwner(project.user_id) : null;
  if (!owner) throw new PluginFixError(404, 'PROJECT_NOT_FOUND', 'The Odito project for this site no longer exists.');

  const by = wpUser ? { id: wpUser.id ?? null, name: plainText(wpUser.name, 100) } : null;
  if (!startDecision(root._id, { projectId, project, owner, item: waiting.decision, decision, wpUser: by })) throw busy();
  return publicFix(root, await fixStatusOf(root));
}

export default { startFix, getFix, decideFix };
