/**
 * Fresh single-page crawl for the Author & Schema Auto-Fix preview: starts the existing URL Verification run for
 * that one page (re-scrape + current rules + issue reconciliation, the same pipeline the auditor uses), waits for
 * it, and returns the page's open issues as the crawl left them. Read-only apart from what the verification run
 * itself writes.
 */
import mongoose from 'mongoose';
import * as cheerio from 'cheerio';
import PageVerificationRun from '../../verification/model/PageVerificationRun.js';
import Job from '../../jobs/model/Job.js';
import { startUrlVerification } from '../../verification/service/urlVerificationService.js';

export class PageCrawlError extends Error {
  constructor(code, message, status = 409) {
    super(message);
    this.name = 'PageCrawlError';
    this.code = code;
    this.status = status;
  }
}

const ISSUE_FIELDS = { rule_id: 1, dedup_key: 1, data_path: 1, context: 1, detected_value: 1, severity: 1, category: 1, issue_message: 1 };

/** The page_url forms an issue row may carry for one page (with / without the trailing slash). */
export function urlVariants(url) {
  const u = String(url || '');
  const bare = u.replace(/\/+$/, '');
  return [...new Set([u, bare, `${bare}/`])].filter(Boolean);
}

/** h1-h6 of a crawled HTML copy, in document order: [{ level, text }]. */
export function headingsFromHtml(html) {
  if (!html) return [];
  const $ = cheerio.load(String(html));
  return $('h1,h2,h3,h4,h5,h6').toArray().map((el) => ({ level: Number(el.tagName.slice(1)), text: $(el).text().replace(/\s+/g, ' ').trim() }));
}

/**
 * The copy of the page the crawl stored (seo_page_data): its structured-data nodes and headings, so reverify can tell
 * whether the crawler saw the written values or an older cached copy. Null when there is no row; `fresh` is false
 * when the run's scrape did not write it (or, without scrape job ids, when it is older than the run).
 */
export async function readCrawledPage({ projectId, url, since = null, scrapeJobIds = null }, deps = {}) {
  const db = deps.db || mongoose.connection.db;
  const pid = mongoose.Types.ObjectId.isValid(String(projectId)) ? new mongoose.Types.ObjectId(String(projectId)) : projectId;
  const row = await db.collection('seo_page_data').findOne(
    { projectId: { $in: [pid, String(projectId)] }, url: { $in: urlVariants(url) } },
    { projection: { url: 1, scrapedAt: 1, structured_data: 1, raw_html: 1, seo_jobId: 1 }, sort: { scrapedAt: -1 } },
  );
  if (!row) return null;
  const scrapedAt = row.scrapedAt ? new Date(row.scrapedAt) : null;
  // With the run's scrape job ids: fresh only when that scrape wrote this row (a failed fetch leaves the older row in
  // place and the rules then run on it). Without them: by time.
  const fresh = Array.isArray(scrapeJobIds)
    ? Boolean(row.seo_jobId) && scrapeJobIds.some((id) => String(id) === String(row.seo_jobId))
    : Boolean(since && scrapedAt && scrapedAt.getTime() >= new Date(since).getTime() - 5000);
  return {
    url: row.url,
    scrapedAt,
    fresh,
    graph: Array.isArray(row.structured_data) ? row.structured_data.filter((n) => n && typeof n === 'object') : [],
    headings: headingsFromHtml(row.raw_html),
  };
}

/** A check of the same page that has waited this long without starting means no crawler is taking jobs. */
export const QUEUE_STUCK_MS = 2 * 60 * 1000;

/**
 * Why the crawl could not start, in words that match what is going on: a check of this very page already queued
 * (possibly stuck because the page crawler is not running) or a site-wide audit in progress.
 */
export async function busyError({ projectId, url, Jobs = Job, now = Date.now }) {
  const urls = [url, url.endsWith('/') ? url.slice(0, -1) : `${url}/`];
  const own = await Jobs.findOne({
    project_id: new mongoose.Types.ObjectId(String(projectId)),
    jobType: 'PAGE_SCRAPING',
    status: { $in: ['pending', 'processing'] },
    'input_data.mode': 'url_verification',
    'input_data.target_url': { $in: urls },
  }).select('status created_at').lean().catch(() => null);
  if (own) {
    const waitedMs = now() - new Date(own.created_at || now()).getTime();
    if (own.status === 'pending' && waitedMs >= QUEUE_STUCK_MS) {
      const minutes = Math.max(2, Math.round(waitedMs / 60000));
      return new PageCrawlError('CRAWL_QUEUE_STUCK', `A check of this page was queued ${minutes} minutes ago and has not started. Odito's page crawler may not be running; once it is, the check runs and you can preview again.`);
    }
    return new PageCrawlError('CRAWL_PAGE_BUSY', 'A check of this page is already running. Preview again in a minute or two, when it has finished.');
  }
  return new PageCrawlError('CRAWL_BUSY', 'A site audit is running for this project. Preview again when it has finished.');
}

/**
 * @returns {Promise<{ runId: string, completedAt: Date, auditIssues: object[], crawledPage: object|null }>}
 */
export async function crawlPageFresh({ projectId, url, userId = null }, deps = {}) {
  const start = deps.start || startUrlVerification;
  const Run = deps.Run || PageVerificationRun;
  const Jobs = deps.Job || Job;
  const db = deps.db || mongoose.connection.db;
  const sleep = deps.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const timeoutMs = deps.timeoutMs ?? 4 * 60 * 1000;
  const pollMs = deps.pollMs ?? 3000;
  const now = deps.now || Date.now;

  const res = await start(String(projectId), url, { requestingUserId: userId });
  if (!res?.success) {
    if (res?.code === 'ALREADY_RUNNING') throw await busyError({ projectId, url, Jobs, now });
    throw new PageCrawlError('CRAWL_REFUSED', res?.message || 'The page could not be crawled.', res?.code === 'ACCESS_DENIED' ? 403 : 422);
  }
  const runId = res.data.verificationRunId;
  const deadline = now() + timeoutMs;
  // Wait only for what the verdict needs: this run's PAGE_SCRAPING job (the new copy of the page) and its PAGE_ANALYSIS
  // job (the auditor's rules on that copy; the pipeline starts it only after the scrape completed). Scoring and AI
  // visibility come later and do not matter here: one of them failing or hanging must not block the verdict.
  let run = null;
  let scrapeJobs = [];
  let analysisJobs = [];
  for (;;) {
    // eslint-disable-next-line no-await-in-loop
    run = await Run.findById(runId).lean();
    if (run?.runId) {
      // eslint-disable-next-line no-await-in-loop
      const jobs = await Jobs.find({ run_id: run.runId, jobType: { $in: ['PAGE_SCRAPING', 'PAGE_ANALYSIS'] } }).select('_id jobType status').lean();
      scrapeJobs = jobs.filter((j) => j.jobType === 'PAGE_SCRAPING');
      analysisJobs = jobs.filter((j) => j.jobType === 'PAGE_ANALYSIS');
      if (scrapeJobs.length && scrapeJobs.every((j) => j.status === 'failed')) throw new PageCrawlError('CRAWL_FAILED', 'The fresh crawl could not scrape the page.', 502);
      if (analysisJobs.length && analysisJobs.every((j) => j.status === 'failed')) throw new PageCrawlError('CRAWL_FAILED', 'The audit rules could not run on the fresh crawl.', 502);
      if (scrapeJobs.some((j) => j.status === 'completed') && analysisJobs.some((j) => j.status === 'completed')) break;
    }
    if (run?.status === 'failed') throw new PageCrawlError('CRAWL_FAILED', `The fresh crawl of the page failed${run.errorMessage ? `: ${String(run.errorMessage).slice(0, 200)}` : ''}.`, 502);
    if (now() >= deadline) throw new PageCrawlError('CRAWL_TIMEOUT', 'The fresh crawl of the page did not finish in time.', 504);
    // eslint-disable-next-line no-await-in-loop
    await sleep(pollMs);
  }
  const scrapeJobIds = scrapeJobs.filter((j) => j.status === 'completed').map((j) => j._id);
  const analysisJobIds = analysisJobs.filter((j) => j.status === 'completed').map((j) => j._id);
  const crawledPage = await (deps.readCrawledPage || readCrawledPage)({ projectId, url: run.pageUrl || url, since: run.startedAt || run.createdAt || null, scrapeJobIds }, { db });
  // The scrape job can complete without storing the page (fetch failed or timed out): the older copy stays and the
  // rules ran on it. Nothing may be planned or decided on that.
  if (!crawledPage || !crawledPage.fresh) {
    throw new PageCrawlError('CRAWL_STALE', 'The crawler could not fetch a new copy of the page, so the audit ran on an older copy. Nothing was decided.', 502);
  }
  // The issues THIS run's rules detected (every detected issue row carries the analysis job id, whatever its lifecycle
  // status). An open row from an earlier run that was not detected again is not counted, even if reconciling it failed.
  const pid = mongoose.Types.ObjectId.isValid(String(projectId)) ? new mongoose.Types.ObjectId(String(projectId)) : projectId;
  const auditIssues = await db.collection('seo_page_issues')
    .find({ projectId: pid, page_url: { $in: urlVariants(run.pageUrl || url) }, seo_jobId: { $in: analysisJobIds }, status: { $ne: 'excluded' } }, { projection: ISSUE_FIELDS })
    .toArray();
  return { runId: String(runId), completedAt: new Date(now()), auditIssues: auditIssues.map(({ _id, ...rest }) => rest), crawledPage };
}

/**
 * What Odito already knows about the page from its last audit: the stored copy (seo_page_data) and the page's open
 * issues (seo_page_issues), the same rows the On-Page list shows. Used by the PREVIEW instead of a new crawl: the
 * plan itself is built from the live page facts the Bridge returns, and apply re-reads those facts and re-plans if the
 * page changed, so the stored audit only says which issues to plan. Null when the page was never crawled (then the
 * preview crawls it once). Verification after a write still crawls fresh: the stored copy predates the change.
 * @returns {Promise<{ runId: string, completedAt: Date|null, auditIssues: object[], crawledPage: object, source: 'stored' }|null>}
 */
export async function readStoredAudit({ projectId, url }, deps = {}) {
  const db = deps.db || mongoose.connection.db;
  const crawledPage = await (deps.readCrawledPage || readCrawledPage)({ projectId, url }, { db });
  if (!crawledPage) return null;
  const pid = mongoose.Types.ObjectId.isValid(String(projectId)) ? new mongoose.Types.ObjectId(String(projectId)) : projectId;
  const auditIssues = await db.collection('seo_page_issues')
    .find({ projectId: { $in: [pid, String(projectId)] }, page_url: { $in: urlVariants(crawledPage.url || url) }, status: 'open' }, { projection: { ...ISSUE_FIELDS, issue_code: 1 } })
    .toArray();
  return {
    runId: 'stored',
    completedAt: crawledPage.scrapedAt || null,
    // the engine keys issues by rule_id; older rows may only carry issue_code
    auditIssues: auditIssues.map(({ _id, issue_code: code, ...rest }) => ({ ...rest, rule_id: rest.rule_id || code })),
    crawledPage,
    source: 'stored',
  };
}

export default { crawlPageFresh, readCrawledPage, readStoredAudit, headingsFromHtml, PageCrawlError, urlVariants };
