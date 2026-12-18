/**
 * A URL Verification run whose workers are slow, for crawlPageFresh / reverify tests on a throwaway MongoDB.
 * start() creates the run (running) and its PAGE_SCRAPING job (processing) the way urlVerificationService does, with the
 * crawler's OLDER copy of the page still stored and the page's issues still open. Every poll (sleep) moves the
 * simulated pipeline one step:
 *   'wait'         nothing finished yet (slow worker)
 *   'scrape'       the scrape stores a new copy (seo_jobId = this run's job) and its job completes
 *   'fetch_failed' the scrape job completes but stored nothing (fetch failed/timed out): the older copy stays
 *   'scrape_job_failed' the scrape job fails
 *   'rules'        PAGE_ANALYSIS (created now, after the scrape) re-runs the rules on the stored copy: `openAfter` rows
 *                  carry its job id, older open rows are resolved (lifecycle reconciled); its job completes
 *   'rules_unreconciled' the same, but reconciling the older open rows failed: they stay open with the old job id
 *   'rules_failed' PAGE_ANALYSIS fails
 *   'ai_failed'    AI_VISIBILITY fails (the run stays unfinished: scoring/AI are not needed for the verdict)
 *   'finish'       the run completes (scoring done)
 *   'run_failed'   the run is marked failed
 * `reads` lists every collection the code under test read, with the number of steps done at that moment.
 */
import mongoose from 'mongoose';
import PageVerificationRun from '../../../verification/model/PageVerificationRun.js';
import Job from '../../../jobs/model/Job.js';

const oid = () => new mongoose.Types.ObjectId();

export function slowPipeline({ projectId, url, oldCopy, newCopy, openBefore = [], openAfter = [], steps, onStep = null }) {
  const db = mongoose.connection.db;
  const pid = new mongoose.Types.ObjectId(String(projectId));
  const done = [];
  const reads = [];
  const ids = { runDoc: oid(), runId: oid(), scrapeJob: oid(), analysisJob: oid(), oldAnalysisJob: oid() };
  const pageRow = (copy, jobId) => ({ projectId: pid, url, seo_jobId: jobId, scrapedAt: new Date(), structured_data: copy.graph || [], raw_html: copy.html || '' });
  const issues = (rows, status, jobId) => rows.map((r) => ({ projectId: pid, page_url: url, status, seo_jobId: jobId, ...r }));

  async function start() {
    await PageVerificationRun.collection.insertOne({ _id: ids.runDoc, runId: String(ids.runId), projectId: pid, pageUrl: url, status: 'running', startedAt: new Date() });
    await Job.collection.insertOne({ _id: ids.scrapeJob, project_id: pid, run_id: ids.runId, jobType: 'PAGE_SCRAPING', status: 'processing', input_data: { mode: 'url_verification', target_url: url } });
    await db.collection('seo_page_data').insertOne({ ...pageRow(oldCopy, oid()), scrapedAt: new Date(Date.now() - 86400000) });
    if (openBefore.length) await db.collection('seo_page_issues').insertMany(issues(openBefore, 'open', ids.oldAnalysisJob));
    return { success: true, data: { verificationRunId: ids.runDoc } };
  }

  async function step(name) {
    if (name === 'scrape') {
      await db.collection('seo_page_data').replaceOne({ projectId: pid, url }, pageRow(newCopy, ids.scrapeJob), { upsert: true });
      await Job.collection.updateOne({ _id: ids.scrapeJob }, { $set: { status: 'completed', completed_at: new Date() } });
    } else if (name === 'fetch_failed') {
      await Job.collection.updateOne({ _id: ids.scrapeJob }, { $set: { status: 'completed', completed_at: new Date() } });
    } else if (name === 'scrape_job_failed') {
      await Job.collection.updateOne({ _id: ids.scrapeJob }, { $set: { status: 'failed' } });
    } else if (name === 'rules' || name === 'rules_unreconciled') {
      await Job.collection.insertOne({ _id: ids.analysisJob, project_id: pid, run_id: ids.runId, jobType: 'PAGE_ANALYSIS', status: 'completed', completed_at: new Date() });
      if (name === 'rules') await db.collection('seo_page_issues').updateMany({ projectId: pid, page_url: url, status: 'open' }, { $set: { status: 'resolved' } });
      if (openAfter.length) await db.collection('seo_page_issues').insertMany(issues(openAfter, 'open', ids.analysisJob));
    } else if (name === 'rules_failed') {
      await Job.collection.insertOne({ _id: ids.analysisJob, project_id: pid, run_id: ids.runId, jobType: 'PAGE_ANALYSIS', status: 'failed' });
    } else if (name === 'ai_failed') {
      await Job.collection.insertOne({ project_id: pid, run_id: ids.runId, jobType: 'AI_VISIBILITY', status: 'failed' });
    } else if (name === 'finish') {
      await PageVerificationRun.collection.updateOne({ _id: ids.runDoc }, { $set: { status: 'completed', completedAt: new Date() } });
    } else if (name === 'run_failed') {
      await PageVerificationRun.collection.updateOne({ _id: ids.runDoc }, { $set: { status: 'failed', errorMessage: 'scoring failed' } });
    }
    done.push(name);
    if (onStep) await onStep(name, done.length);
  }

  let i = 0;
  const sleep = async () => { if (i < steps.length) await step(steps[i++]); };
  const watchedDb = { collection: (name) => { reads.push({ name, afterSteps: done.length }); return db.collection(name); } };
  let t = 0;
  return { deps: { start, sleep, pollMs: 0, db: watchedDb, now: () => (t += 1000), timeoutMs: 60_000 }, done, reads, ids };
}
