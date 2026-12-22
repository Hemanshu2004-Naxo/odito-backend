/**
 * Emails the project's owner that fixes started from WordPress wait for approval.
 *
 *   - At most ONE email per project per hour. Fixes that need approval inside that hour are collected and sent together in
 *     one email when the hour is over (the scheduler below; the list is stored, so a restart loses nothing).
 *   - A fix already approved, rejected or cancelled when the email is due is left out; with none left, no email is sent.
 *   - Respects the project's email opt-out (weekly_task_settings.emailEnabled, the only one Odito has).
 *   - Plain text: our own names for the fixes, page paths and links. No issue text, title or other crawled content.
 *
 * Opt-out for the whole server: PLUGIN_FIX_EMAIL_ENABLED=false. Nothing here ever throws into a request.
 */
import SeoProject from '../../app_user/model/SeoProject.js';
import User from '../../user/model/User.js';
import AgentRun from '../../agent/model/AgentRun.js';
import WeeklyTaskSettings from '../../weekly_tasks/model/WeeklyTaskSettings.js';
import PluginFixNotice from '../model/PluginFixNotice.js';
import { capabilityForIssue } from '../../agent/capabilities.js';
import { fixName } from '../../agent/service/issueRequest.js';
import { sendMail } from '../../mail/services/mailService.js';
import { MAIL_TYPES } from '../../mail/constants/emailTypes.js';
import { LoggerUtil } from '../../../utils/LoggerUtil.js';

export const EMAIL_INTERVAL_MS = 60 * 60 * 1000;
const SWEEP_MS = 60 * 1000;

export const noticeDeps = {
  enabled: () => process.env.PLUGIN_FIX_EMAIL_ENABLED !== 'false',
  now: () => new Date(),
  add: (projectId, runIds) => PluginFixNotice.updateOne({ _id: projectId }, { $addToSet: { pendingRunIds: { $each: runIds } } }, { upsert: true }),
  /** Takes the project's waiting list if an email is allowed now; returns the notice as it was, or null. */
  claim: (projectId, now) => PluginFixNotice.findOneAndUpdate(
    { _id: projectId, 'pendingRunIds.0': { $exists: true }, $or: [{ lastEmailAt: null }, { lastEmailAt: { $lte: new Date(now.getTime() - EMAIL_INTERVAL_MS) } }] },
    { $set: { lastEmailAt: now, pendingRunIds: [] } },
    { returnDocument: 'before' },
  ).lean(),
  /** Nothing was sent: gives the hour back. */
  unclaim: (projectId, claimedAt, previous) => PluginFixNotice.updateOne({ _id: projectId, lastEmailAt: claimedAt }, { $set: { lastEmailAt: previous ?? null } }),
  due: (now) => PluginFixNotice.find({ 'pendingRunIds.0': { $exists: true }, $or: [{ lastEmailAt: null }, { lastEmailAt: { $lte: new Date(now.getTime() - EMAIL_INTERVAL_MS) } }] }, { _id: 1 }).limit(100).lean(),
  loadRuns: (ids) => AgentRun.find({ _id: { $in: ids } }).sort({ createdAt: 1 }).lean(),
  fixStatus: async (root) => (await (await import('./pluginFixService.js')).fixStatusOf(root)).status,
  reviewUrl: async (runId, projectId) => (await import('./pluginFixService.js')).reviewUrl(runId, projectId),
  optedOut: async (projectId) => (await WeeklyTaskSettings.findOne({ projectId }, { emailEnabled: 1 }).lean())?.emailEnabled === false,
  loadProject: (projectId) => SeoProject.findById(projectId).select('project_name user_id').lean(),
  loadOwner: (userId) => User.findById(userId).select('email firstName').lean(),
  send: (to, data) => sendMail(MAIL_TYPES.WORDPRESS_FIX_APPROVAL, to, data),
};

const pathOf = (url) => { try { return new URL(url).pathname; } catch { return null; } };

/** Sends the project's waiting list if the hour allows it. @returns {Promise<string>} what happened (logged, tested) */
export async function sendDueNotice(projectId) {
  const now = noticeDeps.now();
  const notice = await noticeDeps.claim(projectId, now);
  if (!notice) return 'waiting';

  const items = [];
  for (const run of await noticeDeps.loadRuns(notice.pendingRunIds)) {
    // eslint-disable-next-line no-await-in-loop
    if (await noticeDeps.fixStatus(run) !== 'awaiting_approval') continue;
    // eslint-disable-next-line no-await-in-loop
    items.push({ name: fixName(capabilityForIssue(run.origin?.issueCode)), path: pathOf(run.origin?.pageUrl), url: await noticeDeps.reviewUrl(run._id, projectId) });
  }
  if (!items.length) { await noticeDeps.unclaim(projectId, now, notice.lastEmailAt); return 'nothing_waiting'; }
  if (await noticeDeps.optedOut(projectId)) { await noticeDeps.unclaim(projectId, now, notice.lastEmailAt); return 'opted_out'; }

  const project = await noticeDeps.loadProject(projectId);
  const owner = project?.user_id ? await noticeDeps.loadOwner(project.user_id) : null;
  if (!owner?.email) return 'no_owner_email';
  const sent = await noticeDeps.send(owner.email, { firstName: owner.firstName || null, projectName: project.project_name || null, items });
  if (!sent) await noticeDeps.add(projectId, notice.pendingRunIds); // tried again in an hour
  return sent ? 'sent' : 'failed';
}

/** A fix started from WordPress now waits for approval. */
export async function noteRunFinished(root) {
  if (!noticeDeps.enabled()) return 'disabled';
  await noticeDeps.add(root.projectId, [root._id]);
  const outcome = await sendDueNotice(root.projectId);
  LoggerUtil.info('plugin_fix_notice', { projectId: String(root.projectId), outcome });
  return outcome;
}

export async function runPluginFixNoticeSweepOnce() {
  try {
    for (const { _id } of await noticeDeps.due(noticeDeps.now())) {
      // eslint-disable-next-line no-await-in-loop
      const outcome = await sendDueNotice(_id);
      LoggerUtil.info('plugin_fix_notice', { projectId: String(_id), outcome });
    }
  } catch (error) {
    LoggerUtil.warn('plugin_fix_notice_sweep_failed', { message: error?.message });
  }
}

export function startPluginFixNoticeScheduler() {
  if (!noticeDeps.enabled()) return null;
  const timer = setInterval(() => { runPluginFixNoticeSweepOnce(); }, SWEEP_MS);
  timer.unref?.();
  return timer;
}

export default { noteRunFinished, sendDueNotice, startPluginFixNoticeScheduler };
