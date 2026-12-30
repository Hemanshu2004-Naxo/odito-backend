import mongoose from 'mongoose';
import { ResponseUtil } from '../../../utils/ResponseUtil.js';
import GoogleConnection from '../../app_user/model/GoogleConnection.js';
import { csvLine } from '../../dataforseo-api/domain_overview/csv/backlinksCsv.js';
import PageIndexUrl from '../model/PageIndexUrl.js';
import { ISSUE_REASONS } from '../classify.js';
import { getPageIndexingConfig } from '../config.js';
import { parseSearchConsoleExport, ExportFileError } from '../service/exportFile.js';
import { addUrls } from '../service/urlStore.js';
import { requestRecheck, startScan } from '../service/scanStore.js';
import { exportRows, getProgress, getSummary, listUrls, toRow } from '../service/readService.js';
import { wakePageIndexingWorker } from '../worker/pageIndexingWorker.js';

/** Handlers of /projects/:projectId/page-indexing/*. The project's owner was checked by the route; no handler calls Google. */
const fail = (res, status, code, message) => res.status(status).json({ success: false, code, message });

/** The connected property. Expired connections still show what was already found; `needConnection` is for new work. */
export const withProperty = ({ needConnection = false } = {}) => async (req, res, next) => {
  const connection = await GoogleConnection.findOne({ user_id: req.project.user_id, project_id: req.project._id, purpose: 'search_console', status: { $in: ['active', 'expired'] } })
    .select('status search_console_site_url').lean();
  if (!connection?.search_console_site_url) return fail(res, 409, 'NOT_CONNECTED', 'Connect Google Search Console and choose a property first.');
  if (needConnection && connection.status !== 'active') return fail(res, 409, 'RECONNECT_GOOGLE', 'Google access has expired. Reconnect Google to continue.');
  req.site = { projectId: req.project._id, userId: req.project.user_id, siteUrl: connection.search_console_site_url, needsReconnect: connection.status !== 'active' };
  return next();
};

export function readQuery(req, res, next) {
  const { reason, coverage, search } = req.query;
  if ([reason, coverage, search].some((v) => v !== undefined && typeof v !== 'string')) return fail(res, 400, 'VALIDATION_ERROR', 'Invalid filter.');
  if (reason && !ISSUE_REASONS.includes(reason)) return fail(res, 400, 'VALIDATION_ERROR', 'Unknown reason.');
  req.filter = { reason: reason || undefined, coverage: coverage?.slice(0, 500), search: search?.trim().slice(0, 300) || undefined };
  return next();
}

export async function start(req, res) {
  const { scan, started } = await startScan(req.site);
  wakePageIndexingWorker();
  return res.status(202).json(ResponseUtil.success({ started, status: scan.status }, started ? 'Scan started' : 'A scan is already running'));
}

export async function progress(req, res) {
  const { projectId, siteUrl, needsReconnect } = req.site;
  return res.json(ResponseUtil.success({ siteUrl, needsReconnect, ...await getProgress(projectId, siteUrl) }));
}

export async function summary(req, res) {
  const { projectId, siteUrl } = req.site;
  return res.json(ResponseUtil.success({ siteUrl, ...await getSummary(projectId, siteUrl) }));
}

export async function urls(req, res) {
  if (!req.filter.reason) return fail(res, 400, 'VALIDATION_ERROR', 'Choose a reason.');
  const page = Math.min(Math.max(Number.parseInt(req.query.page, 10) || 1, 1), 10_000);
  const limit = Math.min(Math.max(Number.parseInt(req.query.limit, 10) || 25, 1), 100);
  const { rows, total } = await listUrls(req.site.projectId, req.site.siteUrl, { ...req.filter, page, limit });
  const pages = Math.max(1, Math.ceil(total / limit));
  return res.json(ResponseUtil.paginated(rows, { page, limit, total, pages, hasNext: page < pages, hasPrev: page > 1 }));
}

export function requireUrlId(req, res, next) {
  return mongoose.isValidObjectId(req.params.urlId) ? next() : fail(res, 400, 'VALIDATION_ERROR', 'Invalid URL id.');
}

export async function recheck(req, res) {
  const url = await requestRecheck({ ...req.site, urlId: req.params.urlId });
  if (!url) return fail(res, 404, 'NOT_FOUND', 'This page is not in the list.');
  wakePageIndexingWorker();
  return res.status(202).json(ResponseUtil.success(toRow(url), 'Check queued'));
}

/** Only a note in Odito: nothing on the website or in Search Console changes. */
export async function markFixed(req, res) {
  if (typeof req.body?.fixed !== 'boolean') return fail(res, 400, 'VALIDATION_ERROR', '"fixed" must be true or false.');
  const url = await PageIndexUrl.findOneAndUpdate(
    { _id: req.params.urlId, project_id: req.site.projectId, site_url: req.site.siteUrl },
    { $set: { fixed_at: req.body.fixed ? new Date() : null } }, { returnDocument: 'after' },
  ).select('-raw').lean();
  if (!url) return fail(res, 404, 'NOT_FOUND', 'This page is not in the list.');
  return res.json(ResponseUtil.success(toRow(url)));
}

export async function upload(req, res) {
  let parsed;
  try { parsed = parseSearchConsoleExport(req.file.buffer); } catch (error) {
    if (error instanceof ExportFileError) return fail(res, 400, error.code, error.message);
    throw error;
  }
  const added = await addUrls(req.site, parsed.urls, 'gsc_export', { maxUrls: getPageIndexingConfig().maxUrls, exportIssue: parsed.issue });
  if (!added.kept) return fail(res, 400, added.overLimit ? 'TOO_MANY_URLS' : 'WRONG_PROPERTY', added.overLimit ? 'This project already has the most pages it can track.' : `None of these pages belong to ${req.site.siteUrl}.`);
  const { started } = await startScan(req.site);
  wakePageIndexingWorker();
  return res.status(202).json(ResponseUtil.success({ found: added.found, added: added.kept, skipped: added.found - added.kept, issue: parsed.issue, started }, 'Pages added'));
}

const iso = (d) => (d ? new Date(d).toISOString() : null);
const COLUMNS = [
  ['URL', (r) => r.url], ['Reason', (r) => r.label], ['Google coverage state', (r) => r.coverageState], ['Last crawl', (r) => iso(r.lastCrawlTime)], ['Last checked', (r) => iso(r.lastInspectedAt)],
  ['Page fetch', (r) => r.pageFetchState], ['Robots.txt', (r) => r.robotsTxtState], ['Indexing', (r) => r.indexingState], ['Google canonical', (r) => r.googleCanonical], ['Your canonical', (r) => r.userCanonical],
  ['Referring pages', (r) => r.referringUrls.join(' ')], ['Sitemaps', (r) => r.sitemaps.join(' ')], ['Found in', (r) => r.sources.join(' ')],
];
export async function exportCsv(req, res) {
  res.set({ 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="page-indexing.csv"', 'Access-Control-Expose-Headers': 'Content-Disposition' });
  res.write(`\uFEFF${csvLine(COLUMNS.map(([name]) => name))}`);
  try {
    for await (const row of exportRows(req.site.projectId, req.site.siteUrl, req.filter)) {
      if (res.destroyed) return;
      if (!res.write(csvLine(COLUMNS.map(([, value]) => value(row))))) {
        await new Promise((resolve) => { const go = () => { res.off('drain', go); res.off('close', go); resolve(); }; res.on('drain', go); res.on('close', go); });
      }
    }
    res.end();
  } catch (error) {
    res.destroy(error); // the headers are gone: a broken download is better than a short file that looks complete
  }
}
