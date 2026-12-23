/**
 * After a fix is applied (author & schema fixes: or undone), checks that one page again so its issue clears without a full
 * audit: the existing single-URL verification (POST /api/seo/start-url-verification), which costs no credits.
 *
 * AgentChange approvals: only fixes started from WordPress. Author & schema fixes: every one, wherever it was started, so
 * the issue count follows the fix and an Undo. Skipped quietly (recheck "skipped") when an
 * audit or a check of this page is already running, or the page was never crawled; the issue then clears with the next audit.
 * Called in the background after the owner's approval was answered. Never throws.
 */
import mongoose from 'mongoose';
import AgentRun from '../../agent/model/AgentRun.js';
import AgentSuggestion from '../../agent/model/AgentSuggestion.js';
import SeoProject from '../../app_user/model/SeoProject.js';
import { pageUrlVariants, pageUrlKey } from '../../../utils/siteHost.js';
import { LoggerUtil } from '../../../utils/LoggerUtil.js';

const APPLIED = ['executed', 'verified'];
const oid = (v) => new mongoose.Types.ObjectId(String(v));
const FROM_PLUGIN = { 'origin.source': 'wordpress_plugin' };

export const recheckDeps = {
  ready: () => mongoose.connection.readyState === 1,
  /** The chat's first run, when the chat was started from WordPress. */
  rootOfRun: async (projectId, runId) => {
    const run = await AgentRun.findOne({ _id: oid(runId), projectId: oid(projectId) }, { conversationId: 1 }).lean();
    return run ? AgentRun.findOne({ _id: run.conversationId ?? run._id, projectId: oid(projectId), ...FROM_PLUGIN }).lean() : null;
  },
  rootOfTask: (projectId, taskId) => AgentRun.findOne({ projectId: oid(projectId), ...FROM_PLUGIN, 'authorFix.pages.taskId': oid(taskId) }).sort({ createdAt: -1 }).lean(),
  suggestedPage: async (changeId) => (await AgentSuggestion.findOne({ changeId: oid(changeId) }, { pageUrl: 1 }).lean())?.pageUrl ?? null,
  /** The page as the crawler stored it: verification matches issues by that exact spelling. */
  crawledUrl: async (projectId, url) => {
    const rows = await mongoose.connection.db.collection('seo_page_data')
      .find({ projectId: oid(projectId), url: { $in: pageUrlVariants(url) } }, { projection: { url: 1 } }).limit(8).toArray();
    return rows.find((r) => pageUrlKey(r.url) === pageUrlKey(url))?.url ?? null;
  },
  ownerOf: async (projectId) => (await SeoProject.findById(projectId).select('user_id').lean())?.user_id ?? null,
  verify: async (projectId, url, userId) => (await import('../../verification/service/urlVerificationService.js')).startUrlVerification(String(projectId), url, { requestingUserId: userId }),
  save: (rootId, recheck) => AgentRun.updateOne({ _id: rootId }, { $set: { 'origin.recheck': recheck } }),
};

async function recheckPage(root, url) {
  const projectId = String(root.projectId);
  const { state, pageUrl, code } = await verifyPage(projectId, url);
  await recheckDeps.save(root._id, { state, pageUrl, at: new Date() });
  LoggerUtil.info('plugin_fix_recheck', { runId: String(root._id), projectId, state, code });
  return state;
}

async function verifyPage(projectId, url) {
  const pageUrl = url ? await recheckDeps.crawledUrl(projectId, url) : null;
  let code = 'NOT_CRAWLED';
  if (pageUrl) {
    try {
      code = (await recheckDeps.verify(projectId, pageUrl, await recheckDeps.ownerOf(projectId))).code;
    } catch (error) { code = `ERROR:${error?.message}`; }
  }
  return { state: code === 'STARTED' ? 'started' : 'skipped', pageUrl, code };
}

/** @param change the AgentChange as the approval left it. @returns {Promise<'started'|'skipped'|null>} null: not our fix */
export async function recheckAfterChange(change) {
  try {
    if (!change?.runId || !APPLIED.includes(change.status) || !recheckDeps.ready()) return null;
    const root = await recheckDeps.rootOfRun(change.projectId, change.runId);
    if (!root) return null;
    // An image change targets the image file and a site-wide one the site: check the page the fix was about.
    const url = ['post', 'page'].includes(change.target?.type) ? change.target.url : (await recheckDeps.suggestedPage(change._id)) || root.origin.pageUrl;
    return await recheckPage(root, url);
  } catch (error) {
    LoggerUtil.warn('plugin_fix_recheck_failed', { message: error?.message });
    return null;
  }
}

/** Author & schema fixes: applied through their own plan, not an AgentChange. */
export async function recheckAfterAuthorFix({ projectId, taskId, pageUrl, pageStatus }) {
  try {
    if (!['applied_verified', 'rolled_back'].includes(pageStatus) || !recheckDeps.ready()) return null;
    const root = await recheckDeps.rootOfTask(projectId, taskId);
    if (root) return await recheckPage(root, pageUrl);
    const { state, code } = await verifyPage(String(projectId), pageUrl);
    LoggerUtil.info('author_fix_recheck', { projectId: String(projectId), taskId: String(taskId), state, code });
    return state;
  } catch (error) {
    LoggerUtil.warn('plugin_fix_recheck_failed', { message: error?.message });
    return null;
  }
}

export default { recheckAfterChange, recheckAfterAuthorFix };
