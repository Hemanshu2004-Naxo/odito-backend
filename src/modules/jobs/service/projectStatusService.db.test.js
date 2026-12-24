import '../../../testing/testDbGuard.js'; // refuses odito_dev / remote MongoDB in tests (must stay first)
/** A single-page recheck must not reopen a finished audit, and a project it already reopened repairs itself. */
import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import projectStatusService from './projectStatusService.js';
import { getScrapingStatus } from '../../app_user/controller/scrapingController.js';
import AuditRun from '../../audit_history/model/AuditRun.js';
import SeoProject from '../../app_user/model/SeoProject.js';

before(async () => { await mongoose.connect(process.env.MONGO_URI || 'mongodb://127.0.0.1:27017/odito_test_project_status'); });
after(async () => { await mongoose.connection.db.dropDatabase(); await mongoose.disconnect(); });

const STARTED = new Date('2026-12-24T07:19:16.276Z');
let id; let runId;
const read = () => SeoProject.collection.findOne({ _id: id });
const project = (over = {}) => SeoProject.collection.insertOne({ _id: id, crawl_status: 'completed', audit_started_at: STARTED, current_run_id: runId, pages_crawled: 23, pages_analyzed: 23, total_issues: 139, audit_duration_ms: 270092, ...over });
const snapshot = (startedAt = STARTED) => AuditRun.create({ projectId: id, auditNumber: 1, startedAt, completedAt: new Date(startedAt.getTime() + 270092) });
const job = (jobType, mode) => ({ jobType, project_id: id, run_id: new mongoose.Types.ObjectId(), group_id: null, input_data: mode ? { mode, target_url: 'https://any.test/a/' } : {} });
const ONE_PAGE = { successfulPages: 1, totalUrls: 1, pagesAnalyzed: 1, issuesFound: 2 };
async function poll() {
  const res = { status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; } };
  await getScrapingStatus({ params: { id: String(id) } }, res);
  return res.body.crawl_status;
}
beforeEach(() => { id = new mongoose.Types.ObjectId(); runId = new mongoose.Types.ObjectId(); });

describe('single-page recheck', () => {
  for (const type of ['PAGE_SCRAPING', 'PAGE_ANALYSIS']) {
    test(`${type}: a finished project stays completed with its own counts`, async () => {
      await project();
      const was = await read();
      await projectStatusService.updateForJobType(job(type, 'url_verification'), ONE_PAGE, 't');
      assert.deepEqual(await read(), was);
    });
  }
  test('a full audit and the weekly recheck still report their progress', async () => {
    for (const mode of [undefined, 'verification']) {
      id = new mongoose.Types.ObjectId();
      await project({ crawl_status: 'running' });
      await projectStatusService.updateForJobType(job('PAGE_SCRAPING', mode), { successfulPages: 20 }, 't');
      const p = await read();
      assert.deepEqual([p.crawl_status, p.pages_crawled], ['crawled', 20]);
    }
  });
});

describe('project already stuck on "crawled"', () => {
  test('its audit finished: the processing screen is told completed, and only the status changes', async () => {
    await project({ crawl_status: 'crawled' }); await snapshot();
    const was = await read();
    assert.equal(await poll(), 'completed');
    const { updated_at: _, ...now } = await read();
    assert.deepEqual(now, { ...was, crawl_status: 'completed' });
  });
  test('an audit that is really running is left alone, even when an earlier one finished', async () => {
    await project({ crawl_status: 'crawled' }); await snapshot(new Date('2026-12-21T07:07:58.000Z'));
    assert.equal(await poll(), 'crawled');
    assert.equal((await read()).crawl_status, 'crawled');
  });
  test('a new audit that starts at the same moment keeps its status', async () => {
    await project({ crawl_status: 'crawled' }); await snapshot();
    const stale = await read();
    await SeoProject.collection.updateOne({ _id: id }, { $set: { current_run_id: new mongoose.Types.ObjectId() } });
    assert.equal(await projectStatusService.restoreFinishedAudit(stale), 'crawled');
    assert.equal((await read()).crawl_status, 'crawled');
  });
  test('other states and other projects are never changed', async () => {
    await snapshot();
    for (const s of ['running', 'awaiting_url_selection', 'draft', 'failed', 'discovered']) {
      await SeoProject.collection.deleteOne({ _id: id }); await project({ crawl_status: s });
      assert.equal(await poll(), s);
    }
    id = new mongoose.Types.ObjectId(); await project({ crawl_status: 'crawled' });
    assert.equal(await poll(), 'crawled');
    assert.equal(await projectStatusService.restoreFinishedAudit(null), null);
  });
});
