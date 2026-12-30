import PageIndexScan, { SCAN_STATUS } from '../model/PageIndexScan.js';
import PageIndexUrl from '../model/PageIndexUrl.js';

export const isOpen = (scan) => !!scan?.started_at && !scan.finished_at;

/**
 * Starts a scan, or wakes the one that is already open (the unique project_id keeps it to one per project).
 * @returns {Promise<{ scan: object, started: boolean }>}
 */
export async function startScan({ projectId, userId, siteUrl, now = new Date() }) {
  const fresh = { user_id: userId, site_url: siteUrl, status: SCAN_STATUS.COLLECTING, started_at: now, collected_at: null, finished_at: null, resume_at: null, pause_message: null, sources: [] };
  try {
    const scan = await PageIndexScan.findOneAndUpdate(
      { project_id: projectId, $or: [{ started_at: null }, { finished_at: { $ne: null } }, { site_url: { $ne: siteUrl } }] },
      { $set: fresh },
      { upsert: true, returnDocument: 'after' },
    ).lean();
    return { scan, started: true };
  } catch (error) {
    if (error?.code !== 11000) throw error; // the filter did not match: this project's scan is open
  }
  // A scan that waits for the owner (reconnected, permission given) or for Google continues now. Waiting for quota stays waiting.
  await PageIndexScan.updateOne({ project_id: projectId, status: { $in: [SCAN_STATUS.RECONNECT, SCAN_STATUS.BLOCKED, SCAN_STATUS.RETRY_LATER] } }, { $set: { resume_at: null } });
  return { scan: await PageIndexScan.findOne({ project_id: projectId }).lean(), started: false };
}

/** Asks the worker to check one URL again. @returns the URL, or null when it is not in this property's list */
export async function requestRecheck({ projectId, userId, siteUrl, urlId, now = new Date() }) {
  const url = await PageIndexUrl.findOneAndUpdate({ _id: urlId, project_id: projectId, site_url: siteUrl }, { $set: { recheck_requested_at: now } }, { returnDocument: 'after' }).lean();
  if (!url) return null;
  // The project's last scan was for another property: this one takes its place.
  await PageIndexScan.updateOne({ project_id: projectId, site_url: { $ne: siteUrl } }, { $set: { site_url: siteUrl, user_id: userId, status: SCAN_STATUS.IDLE, started_at: null, collected_at: null, finished_at: null, resume_at: null, pause_message: null, sources: [] } });
  await PageIndexScan.updateOne({ project_id: projectId }, { $set: { recheck_pending: true }, $setOnInsert: { user_id: userId, site_url: siteUrl } }, { upsert: true });
  await PageIndexScan.updateOne({ project_id: projectId, status: { $in: [SCAN_STATUS.RECONNECT, SCAN_STATUS.BLOCKED, SCAN_STATUS.RETRY_LATER] } }, { $set: { resume_at: null } });
  return url;
}

/** Scans with work to do now, the longest waiting first. */
export const dueScans = (now = new Date(), limit = 50) => PageIndexScan.find({
  $and: [
    { $or: [{ recheck_pending: true }, { started_at: { $ne: null }, finished_at: null }] },
    { $or: [{ resume_at: null }, { resume_at: { $lte: now } }] },
  ],
}).sort({ last_worked_at: 1 }).limit(limit).lean();

/** The scan's URLs that were not tried since it started. */
export const pendingFilter = (scan) => ({ project_id: scan.project_id, site_url: scan.site_url, $or: [{ last_attempt_at: null }, { last_attempt_at: { $lt: scan.started_at } }] });

/**
 * The next URLs to inspect: re-checks a person asked for; then URLs from an uploaded export and never-inspected ones; then URLs with a
 * known issue; then the oldest checks.
 */
export async function nextUrls(scan, limit) {
  const pick = (filter, sort) => PageIndexUrl.find(filter).sort(sort).limit(limit).select('url').lean();
  const rechecks = await pick({ project_id: scan.project_id, site_url: scan.site_url, recheck_requested_at: { $type: 'date' } }, { recheck_requested_at: 1 });
  if (rechecks.length || !isOpen(scan)) return rechecks;
  const pending = pendingFilter(scan);
  for (const [extra, sort] of [
    [{ sources: 'gsc_export' }, { last_inspected_at: 1 }],
    [{ last_inspected_at: null }, { _id: 1 }],
    [{ reason: { $ne: 'indexed' } }, { last_inspected_at: 1 }],
    [{}, { last_inspected_at: 1 }],
  ]) {
    const urls = await pick({ ...pending, ...extra }, sort);
    if (urls.length) return urls;
  }
  return [];
}
