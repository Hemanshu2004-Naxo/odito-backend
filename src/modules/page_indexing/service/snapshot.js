import PageIndexUrl from '../model/PageIndexUrl.js';
import PageIndexDaily from '../model/PageIndexDaily.js';
import PageIndexScan from '../model/PageIndexScan.js';
import { OTHER } from '../classify.js';

export const reasonKey = (reason, coverageState) => (reason === OTHER ? `${OTHER}:${coverageState ?? ''}` : reason);
export const utcDay = (now = new Date()) => now.toISOString().slice(0, 10);

/** Pages per reason now. "Other" is split by Google's own text, because that text is the reason. */
export async function countReasons(projectId, siteUrl) {
  const rows = await PageIndexUrl.aggregate([
    { $match: { project_id: projectId, site_url: siteUrl, reason: { $ne: null } } },
    { $group: { _id: { reason: '$reason', coverage: { $cond: [{ $eq: ['$reason', OTHER] }, { $ifNull: ['$coverage_state', ''] }, ''] } }, count: { $sum: 1 } } },
  ]);
  return rows.map((r) => ({ key: reasonKey(r._id.reason, r._id.coverage), reason: r._id.reason, coverage: r._id.coverage, count: r.count }));
}

/** Saves today's counts (the last write of a day wins). Nothing is saved before the first answer from Google. */
export async function saveSnapshot({ _id, project_id: projectId, site_url: siteUrl }, now = new Date()) {
  const counts = await countReasons(projectId, siteUrl);
  const day = utcDay(now);
  if (counts.length) {
    await PageIndexDaily.updateOne({ project_id: projectId, site_url: siteUrl, day }, { $set: { counts: counts.map(({ key, count }) => ({ key, count })) } }, { upsert: true });
  }
  await PageIndexScan.updateOne({ _id }, { $set: { last_snapshot_day: day } });
}
