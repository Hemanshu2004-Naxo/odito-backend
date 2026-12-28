import GoogleSavedReport from '../../../modules/app_user/model/GoogleSavedReport.js';
import { LoggerUtil } from '../../../utils/LoggerUtil.js';

/**
 * Saved copies of Google reports. `readReport` is what viewing a page uses (MongoDB only); `saveReports` is what a sync uses. A report that
 * fails to collect keeps its previous saved copy.
 */

export const REPORT_RANGES = Object.freeze(['7', '30', '90', '365']);

/** A report a page asked for that no sync has saved yet. */
export const NOT_SYNCED = Object.freeze({ code: 'NOT_SYNCED', message: 'No saved report yet. Use Sync to collect it.' });

const idOf = ({ projectId, service, resourceId, report, range = '' }) => ({ project_id: projectId, service, resource_id: String(resourceId), report, range: String(range) });

/** @returns {Promise<{ payload: any, fetchedAt: Date }|null>} */
export async function readReport(id, { model = GoogleSavedReport } = {}) {
  const doc = await model.findOne(idOf(id)).lean();
  return doc ? { payload: doc.payload, fetchedAt: doc.fetched_at } : null;
}

export async function saveReport(id, payload, { model = GoogleSavedReport, now = new Date() } = {}) {
  await model.updateOne(idOf(id), { $set: { payload, fetched_at: now } }, { upsert: true });
}

/**
 * Collects and saves a list of reports with bounded concurrency. Never throws: one failing report neither stops the others nor touches its
 * previous saved copy.
 * @param {{ id: object, collect: () => Promise<any> }[]} jobs
 * @returns {Promise<{ saved: number, failed: string[] }>}
 */
export async function saveReports(jobs, { concurrency = 4, model = GoogleSavedReport } = {}) {
  let saved = 0;
  const failed = [];
  let next = 0;
  const worker = async () => {
    while (next < jobs.length) {
      const job = jobs[next];
      next += 1;
      try {
        await saveReport(job.id, await job.collect(), { model });
        saved += 1;
      } catch (err) {
        failed.push(`${job.id.report}${job.id.range ? `:${job.id.range}` : ''}`);
        LoggerUtil.warn('Google report could not be saved; the previous copy is kept', { report: job.id.report, range: job.id.range ?? null, message: err?.message });
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, jobs.length) }, worker));
  return { saved, failed };
}
