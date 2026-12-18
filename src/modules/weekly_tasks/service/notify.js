/**
 * Weekly plan email (user decisions 2026-11-30): ON by default, owner only, task titles only, with an unsubscribe link.
 * Sent once per project and week (the conditional update on settings.lastEmail.weekKey is the lock), for SCHEDULED
 * plans only — a plan the owner generates by hand is already in front of them. Never throws.
 *
 * Unsubscribe token = projectId + HMAC-SHA256(JWT_SECRET, "weekly-email:<projectId>:<ownerId>") (base64url). It only
 * turns these emails off for that project; it grants nothing else and never expires (an old email's link keeps working).
 */
import crypto from 'node:crypto';
import mongoose from 'mongoose';
import WeeklyTaskSettings from '../model/WeeklyTaskSettings.js';
import { weekRangeText } from './weekText.js';
import { LoggerUtil } from '../../../utils/LoggerUtil.js';

const secret = () => process.env.JWT_SECRET || '';
const sig = (projectId, ownerId) => crypto.createHmac('sha256', secret()).update(`weekly-email:${projectId}:${ownerId}`).digest('base64url');

export function unsubscribeToken(projectId, ownerId) {
  if (!secret()) return null;
  return `${projectId}.${sig(String(projectId), String(ownerId))}`;
}

/** Returns the projectId the token is valid for, or null. Needs the project's current owner (a transferred project's old links stop working). */
export async function verifyUnsubscribeToken(token, { db = mongoose.connection.db } = {}) {
  if (typeof token !== 'string' || token.length > 200 || !secret()) return null;
  const [projectId, given] = token.split('.');
  if (!mongoose.isValidObjectId(projectId) || !given) return null;
  const project = await db.collection('seoprojects').findOne({ _id: new mongoose.Types.ObjectId(projectId) }, { projection: { user_id: 1 } });
  if (!project?.user_id) return null;
  const want = Buffer.from(sig(projectId, String(project.user_id)));
  const got = Buffer.from(given);
  if (want.length !== got.length || !crypto.timingSafeEqual(want, got)) return null;
  return projectId;
}

export async function unsubscribe(token, { Settings = WeeklyTaskSettings, db } = {}) {
  const projectId = await verifyUnsubscribeToken(token, { db: db || mongoose.connection.db });
  if (!projectId) return { ok: false };
  const pid = new mongoose.Types.ObjectId(projectId);
  await Settings.findOneAndUpdate({ projectId: pid }, { $set: { emailEnabled: false, emailUnsubscribedAt: new Date() }, $setOnInsert: { projectId: pid } }, { upsert: true });
  return { ok: true, projectId };
}

export function createNotifier({ Settings = WeeklyTaskSettings, db = null, config, send = null, now = () => new Date() } = {}) {
  const getDb = () => db || mongoose.connection.db;
  async function sender() {
    if (send) return send;
    const [{ sendMail }, { MAIL_TYPES }] = await Promise.all([import('../../mail/services/mailService.js'), import('../../mail/constants/emailTypes.js')]);
    return (to, data) => sendMail(MAIL_TYPES.WEEKLY_PLAN_READY, to, data);
  }

  /** @returns {Promise<'sent'|'failed'|'skipped:<reason>'>} */
  async function planReady({ plan, tasks = [] }) {
    try {
      if (!config.email.enabled) return 'skipped:disabled';
      const pid = plan.projectId;
      const settings = await Settings.findOne({ projectId: pid }).lean();
      if (settings && settings.emailEnabled === false) return 'skipped:unsubscribed';
      const project = await getDb().collection('seoprojects').findOne({ _id: pid }, { projection: { user_id: 1, project_name: 1, business_name: 1 } });
      const owner = project?.user_id ? await getDb().collection('users').findOne({ _id: project.user_id }, { projection: { email: 1, first_name: 1, firstName: 1, name: 1 } }) : null;
      if (!owner?.email) return 'skipped:no_owner_email';
      // Claim this week's email (once per project + week, safe on several instances).
      let claimed = null;
      try {
        claimed = await Settings.findOneAndUpdate(
          { projectId: pid, 'lastEmail.weekKey': { $ne: plan.weekKey } },
          { $set: { lastEmail: { weekKey: plan.weekKey, at: now(), sent: null } }, $setOnInsert: { projectId: pid } },
          { upsert: true, returnDocument: 'after' },
        );
      } catch (error) { if (error?.code !== 11000) throw error; }
      if (!claimed) return 'skipped:already_sent';
      const appUrl = config.email.appUrl;
      const token = unsubscribeToken(String(pid), String(project.user_id));
      const ok = await (await sender())(owner.email, {
        firstName: owner.first_name || owner.firstName || null,
        projectName: project.business_name || project.project_name || null,
        weekLabel: weekRangeText(plan.periodStart, plan.periodEnd, plan.timezone),
        tasks: tasks.map((t) => ({ title: t.explanation?.title || t.catalogId, type: t.manualFallback ? 'diy' : t.type })),
        boardUrl: appUrl ? `${appUrl}/app/weekly` : null,
        unsubscribeUrl: appUrl && token ? `${appUrl}/unsubscribe/weekly?token=${encodeURIComponent(token)}` : null,
      });
      await Settings.updateOne({ projectId: pid, 'lastEmail.weekKey': plan.weekKey }, { $set: { 'lastEmail.sent': !!ok } });
      await mongoose.connection.db?.collection('weekly_plans').updateOne({ _id: plan._id }, { $set: { 'notification.emailAt': ok ? now() : null } }).catch(() => {});
      return ok ? 'sent' : 'failed';
    } catch (error) {
      LoggerUtil.warn?.('weekly_email_failed', { name: error?.name, code: error?.code });
      return 'failed';
    }
  }

  return { planReady };
}

export default { createNotifier, unsubscribeToken, verifyUnsubscribeToken, unsubscribe };
