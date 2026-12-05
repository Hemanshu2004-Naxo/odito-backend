/**
 * Project activity for the weekly scheduler (user decision 2026-11-30): a project counts as active when
 * `seoprojects.last_active_at` is within the last 30 days. The timestamp is written at most once an hour per project
 * (one conditional update: it only matches when the stored value is older than an hour, or missing), so calling it on
 * every request costs one indexed no-op update at most.
 *
 * Written through the raw collection on purpose: the SeoProject schema is not changed, and a strict-schema write would
 * drop the field. Never throws.
 */
import mongoose from 'mongoose';

const HOUR = 60 * 60 * 1000;

export async function touchProjectActivity(projectId, { db = null, now = new Date() } = {}) {
  try {
    if (!projectId || !mongoose.isValidObjectId(String(projectId))) return false;
    const col = (db || mongoose.connection.db)?.collection('seoprojects');
    if (!col) return false;
    const r = await col.updateOne(
      { _id: new mongoose.Types.ObjectId(String(projectId)), $or: [{ last_active_at: { $lt: new Date(now.getTime() - HOUR) } }, { last_active_at: { $exists: false } }, { last_active_at: null }] },
      { $set: { last_active_at: now } },
    );
    return r.modifiedCount === 1;
  } catch {
    return false;
  }
}

/** Express middleware form: fire-and-forget after the project id is known (req.projectId from validateProjectAccess). */
export function trackProjectActivity(req, _res, next) {
  const id = req.projectId || req.params?.projectId;
  if (id) touchProjectActivity(id);
  next();
}

export default { touchProjectActivity, trackProjectActivity };
