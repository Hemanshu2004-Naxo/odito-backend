import '../../../testing/testDbGuard.js'; // refuses odito_dev / remote MongoDB in tests (must stay first)
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import dotenv from 'dotenv';
import mongoose from 'mongoose';

dotenv.config();

import { crawlPageFresh, urlVariants, readCrawledPage, headingsFromHtml, busyError, readStoredAudit } from './pageCrawl.js';
import { slowPipeline } from './__fixtures__/slowPipeline.js';

before(async () => { await mongoose.connect(process.env.MONGO_URI, { serverSelectionTimeoutMS: 3000 }); });
after(async () => { await mongoose.connection.close(); });

const fakeRun = (statuses) => {
  let i = 0;
  return { findById: () => ({ lean: async () => ({ runId: 'run-1', status: statuses[Math.min(i++, statuses.length - 1)], pageUrl: 'https://ex.test/post', completedAt: new Date(), errorMessage: 'boom' }) }) };
};
const SCRAPE_JOB = new mongoose.Types.ObjectId();
const ANALYSIS_JOB = new mongoose.Types.ObjectId();
const scrapeDone = { find: () => ({ select: () => ({ lean: async () => [{ _id: SCRAPE_JOB, jobType: 'PAGE_SCRAPING', status: 'completed' }, { _id: ANALYSIS_JOB, jobType: 'PAGE_ANALYSIS', status: 'completed' }] }) }) };
const noJobs = { find: () => ({ select: () => ({ lean: async () => [] }) }) };
const freshCopy = async () => ({ fresh: true, graph: [], headings: [] });
const started = async () => ({ success: true, data: { verificationRunId: 'r1' } });

test('returns the issues this run\'s rules detected, in either URL form', async () => {
  const projectId = new mongoose.Types.ObjectId();
  const older = new mongoose.Types.ObjectId();
  await mongoose.connection.db.collection('seo_page_issues').insertMany([
    { projectId, page_url: 'https://ex.test/post/', rule_id: 'article_schema', status: 'open', seo_jobId: ANALYSIS_JOB },
    { projectId, page_url: 'https://ex.test/post', rule_id: 'multiple_h1_tags', status: 'open', seo_jobId: ANALYSIS_JOB },
    { projectId, page_url: 'https://ex.test/post/', rule_id: 'faq_schema', status: 'open', seo_jobId: older },
    { projectId, page_url: 'https://ex.test/post/', rule_id: 'alt', status: 'excluded', seo_jobId: ANALYSIS_JOB },
    { projectId, page_url: 'https://ex.test/other/', rule_id: 'h1', status: 'open', seo_jobId: ANALYSIS_JOB },
  ]);
  const r = await crawlPageFresh({ projectId, url: 'https://ex.test/post/' }, { start: started, Run: fakeRun(['running', 'running', 'completed']), Job: scrapeDone, readCrawledPage: freshCopy, sleep: async () => {}, pollMs: 0 });
  assert.deepEqual(r.auditIssues.map((i) => i.rule_id).sort(), ['article_schema', 'multiple_h1_tags']);
  assert.equal(r.runId, 'r1');
});

test('busy project, failed run and timeout are clear errors', async () => {
  const projectId = new mongoose.Types.ObjectId();
  await assert.rejects(() => crawlPageFresh({ projectId, url: 'https://ex.test/' }, { start: async () => ({ success: false, code: 'ALREADY_RUNNING' }) }), (e) => ['CRAWL_BUSY', 'CRAWL_PAGE_BUSY', 'CRAWL_QUEUE_STUCK'].includes(e.code));
  await assert.rejects(() => crawlPageFresh({ projectId, url: 'https://ex.test/' }, { start: started, Run: fakeRun(['failed']), Job: noJobs, sleep: async () => {} }), (e) => e.code === 'CRAWL_FAILED');
  let t = 0;
  await assert.rejects(() => crawlPageFresh({ projectId, url: 'https://ex.test/' }, { start: started, Run: fakeRun(['running']), Job: noJobs, sleep: async () => {}, now: () => (t += 1000), timeoutMs: 3000 }), (e) => e.code === 'CRAWL_TIMEOUT');
});

test('urlVariants', () => {
  assert.deepEqual(urlVariants('https://ex.test/a/'), ['https://ex.test/a/', 'https://ex.test/a']);
});

test('headingsFromHtml: h1-h6 in document order, whitespace collapsed', () => {
  assert.deepEqual(headingsFromHtml('<h1>Title</h1><p>x</p><h2> Why\n  it <b>matters</b></h2><h4>Deep</h4>'), [
    { level: 1, text: 'Title' }, { level: 2, text: 'Why it matters' }, { level: 4, text: 'Deep' },
  ]);
  assert.deepEqual(headingsFromHtml(''), []);
});

test('readCrawledPage: the crawler\'s stored copy of the page, and whether the run replaced it', async () => {
  const projectId = new mongoose.Types.ObjectId();
  const runStart = new Date('2026-12-11T10:00:00Z');
  await mongoose.connection.db.collection('seo_page_data').insertOne({
    projectId, url: 'https://ex.test/post', scrapedAt: new Date('2026-12-11T10:01:00Z'),
    structured_data: [{ '@id': 'https://ex.test/#p', '@type': 'Person', name: 'A' }, 'junk'], raw_html: '<h1>T</h1><h3>S</h3>',
  });
  const page = await readCrawledPage({ projectId, url: 'https://ex.test/post/', since: runStart });
  assert.equal(page.fresh, true);
  assert.deepEqual(page.graph, [{ '@id': 'https://ex.test/#p', '@type': 'Person', name: 'A' }]);
  assert.deepEqual(page.headings, [{ level: 1, text: 'T' }, { level: 3, text: 'S' }]);
  assert.equal((await readCrawledPage({ projectId, url: 'https://ex.test/post', since: new Date('2026-12-11T11:00:00Z') })).fresh, false, 'older than the run');
  assert.equal(await readCrawledPage({ projectId, url: 'https://ex.test/other' }), null);
});

test('crawlPageFresh returns the crawler\'s copy along with the issues', async () => {
  const projectId = new mongoose.Types.ObjectId();
  const seen = [];
  const r = await crawlPageFresh({ projectId, url: 'https://ex.test/post/' }, {
    start: started, Run: fakeRun(['completed']), Job: scrapeDone, sleep: async () => {}, pollMs: 0,
    readCrawledPage: async (input) => { seen.push(input); return { fresh: true, graph: [], headings: [] }; },
  });
  assert.deepEqual(r.crawledPage, { fresh: true, graph: [], headings: [] });
  assert.equal(seen[0].url, 'https://ex.test/post');
  assert.deepEqual(seen[0].scrapeJobIds, [SCRAPE_JOB], 'freshness is judged by this run\'s scrape job');
});

test('readCrawledPage with the run\'s scrape job ids: fresh only when that scrape wrote the row', async () => {
  const projectId = new mongoose.Types.ObjectId();
  const mine = new mongoose.Types.ObjectId();
  await mongoose.connection.db.collection('seo_page_data').insertOne({ projectId, url: 'https://ex.test/p', seo_jobId: mine, scrapedAt: new Date(), structured_data: [], raw_html: '' });
  assert.equal((await readCrawledPage({ projectId, url: 'https://ex.test/p', scrapeJobIds: [mine] })).fresh, true);
  assert.equal((await readCrawledPage({ projectId, url: 'https://ex.test/p', scrapeJobIds: [new mongoose.Types.ObjectId()] })).fresh, false, 'a row from another scrape, however recent, is not this run\'s copy');
});

describe('a slow PAGE_SCRAPING job: nothing is read before this run\'s scrape, rules and run are done', () => {
  const url = 'https://ex.test/slow/';
  const oldCopy = { html: '<h1>T</h1><h2>A</h2><h4>B</h4>', graph: [] };
  const newCopy = { html: '<h1>T</h1><h2>A</h2><h3>B</h3>', graph: [{ '@type': 'Article', headline: 'T' }] };
  const skipped = [{ rule_id: 'heading_hierarchy_skipped', data_path: 'headings.hierarchy' }];

  test('scrape slow for several polls, then the rules: the result is the NEW copy and this run\'s rules', async () => {
    const projectId = new mongoose.Types.ObjectId();
    const p = slowPipeline({ projectId, url, oldCopy, newCopy, openBefore: skipped, openAfter: [], steps: ['wait', 'wait', 'wait', 'scrape', 'wait', 'rules', 'finish'] });
    const r = await crawlPageFresh({ projectId, url }, p.deps);
    assert.deepEqual(p.done, ['wait', 'wait', 'wait', 'scrape', 'wait', 'rules'], 'waited for the scrape and the rules, not for scoring');
    assert.ok(p.reads.length > 0);
    assert.ok(p.reads.every((x) => x.afterSteps === 6), `page copy and issues read only after the rules finished: ${JSON.stringify(p.reads)}`);
    assert.equal(r.crawledPage.fresh, true);
    assert.deepEqual(r.crawledPage.headings.map((h) => h.level), [1, 2, 3]);
    assert.deepEqual(r.auditIssues, [], 'the rules\' result on the new copy, not the old open issue');
  });

  test('the run is marked completed while its scrape job is still running: keeps waiting for the scrape and rules jobs', async () => {
    const projectId = new mongoose.Types.ObjectId();
    const p = slowPipeline({ projectId, url, oldCopy, newCopy, openBefore: skipped, steps: ['finish', 'wait', 'wait', 'rules', 'scrape'] });
    const r = await crawlPageFresh({ projectId, url }, p.deps);
    assert.deepEqual(p.done, ['finish', 'wait', 'wait', 'rules', 'scrape']);
    assert.ok(p.reads.every((x) => x.afterSteps === 5));
    assert.equal(r.crawledPage.fresh, true);
  });

  test('the scrape job completes but stored nothing (fetch failed): CRAWL_STALE, the issues of the older copy are never read', async () => {
    const projectId = new mongoose.Types.ObjectId();
    const p = slowPipeline({ projectId, url, oldCopy, newCopy, openBefore: skipped, openAfter: skipped, steps: ['wait', 'fetch_failed', 'rules', 'finish'] });
    await assert.rejects(() => crawlPageFresh({ projectId, url }, p.deps), (e) => e.code === 'CRAWL_STALE' && e.status === 502);
    assert.ok(!p.reads.some((x) => x.name === 'seo_page_issues'), 'no decision input read from the older copy');
  });

  test('AI visibility fails and scoring never finishes: the verdict still comes once the scrape and rules are done', async () => {
    const projectId = new mongoose.Types.ObjectId();
    const p = slowPipeline({ projectId, url, oldCopy, newCopy, openBefore: skipped, openAfter: [], steps: ['wait', 'scrape', 'ai_failed', 'wait', 'rules'] });
    const r = await crawlPageFresh({ projectId, url }, p.deps);
    assert.deepEqual(p.done, ['wait', 'scrape', 'ai_failed', 'wait', 'rules']);
    assert.deepEqual(r.auditIssues, []);
    assert.equal(r.crawledPage.fresh, true);
  });

  test('scoring fails after the rules: the verdict is unaffected', async () => {
    const projectId = new mongoose.Types.ObjectId();
    const p = slowPipeline({ projectId, url, oldCopy, newCopy, openAfter: skipped, steps: ['scrape', 'rules', 'run_failed'] });
    const r = await crawlPageFresh({ projectId, url }, p.deps);
    assert.deepEqual(r.auditIssues.map((i) => i.rule_id), ['heading_hierarchy_skipped']);
  });

  test('an open row from an earlier run that this run did not detect is not counted (lifecycle reconcile failed)', async () => {
    const projectId = new mongoose.Types.ObjectId();
    const p = slowPipeline({ projectId, url, oldCopy, newCopy, openBefore: skipped, openAfter: [], steps: ['scrape', 'rules_unreconciled'] });
    const r = await crawlPageFresh({ projectId, url }, p.deps);
    assert.deepEqual(r.auditIssues, [], 'the stale open row is ignored: the rule passed on this run');
    const stillOpen = await mongoose.connection.db.collection('seo_page_issues').countDocuments({ projectId, status: 'open' });
    assert.equal(stillOpen, 1);
  });

  test('the rules job fails -> CRAWL_FAILED', async () => {
    const projectId = new mongoose.Types.ObjectId();
    const p = slowPipeline({ projectId, url, oldCopy, newCopy, steps: ['scrape', 'rules_failed'] });
    await assert.rejects(() => crawlPageFresh({ projectId, url }, p.deps), (e) => e.code === 'CRAWL_FAILED');
  });

  test('the scrape job fails -> CRAWL_FAILED; slower than the deadline -> CRAWL_TIMEOUT', async () => {
    const projectId = new mongoose.Types.ObjectId();
    const failed = slowPipeline({ projectId, url, oldCopy, newCopy, steps: ['scrape_job_failed', 'finish'] });
    await assert.rejects(() => crawlPageFresh({ projectId, url }, failed.deps), (e) => e.code === 'CRAWL_FAILED');
    const other = new mongoose.Types.ObjectId();
    const slow = slowPipeline({ projectId: other, url, oldCopy, newCopy, steps: Array(100).fill('wait') });
    await assert.rejects(() => crawlPageFresh({ projectId: other, url }, { ...slow.deps, timeoutMs: 5000 }), (e) => e.code === 'CRAWL_TIMEOUT');
    assert.ok(slow.reads.length === 0);
  });
});

describe('busy refusals say what is going on', () => {
  const job = (status, ageMs) => ({ findOne: () => ({ select: () => ({ lean: async () => (status ? { status, created_at: new Date(1_000_000 - ageMs) } : null) }) }) });
  const pid = '6b0eb5e5dc81f70f063865e9';
  test('a check of this page queued 10 minutes ago and never started: the crawler may be down', async () => {
    const e = await busyError({ projectId: pid, url: 'https://ex.test/shop/', Jobs: job('pending', 10 * 60_000), now: () => 1_000_000 });
    assert.equal(e.code, 'CRAWL_QUEUE_STUCK');
    assert.match(e.message, /queued 10 minutes ago and has not started/);
  });
  test('a check of this page just queued or running: page busy', async () => {
    assert.equal((await busyError({ projectId: pid, url: 'https://ex.test/shop', Jobs: job('pending', 30_000), now: () => 1_000_000 })).code, 'CRAWL_PAGE_BUSY');
    assert.equal((await busyError({ projectId: pid, url: 'https://ex.test/shop', Jobs: job('processing', 10 * 60_000), now: () => 1_000_000 })).code, 'CRAWL_PAGE_BUSY');
  });
  test('no check of this page: a site audit is running', async () => {
    assert.equal((await busyError({ projectId: pid, url: 'https://ex.test/shop', Jobs: job(null, 0), now: () => 1_000_000 })).code, 'CRAWL_BUSY');
  });
});

describe('readStoredAudit: the last audit, no crawl', () => {
  const fakeDb = (row, issues) => ({ collection: (name) => (name === 'seo_page_data'
    ? { findOne: async () => row }
    : { find: (q) => ({ toArray: async () => issues.filter((i) => i.status === q.status) }) }) });
  test('stored copy + OPEN issues only; issue_code becomes rule_id for older rows', async () => {
    const row = { url: 'https://ex.test/p/', scrapedAt: new Date('2026-12-01'), structured_data: [{ '@type': 'Article' }], raw_html: '<h1>T</h1><h2>A</h2>' };
    const issues = [{ _id: 1, issue_code: 'author_photo', status: 'open' }, { _id: 2, rule_id: 'heading_hierarchy_skipped', status: 'open' }, { _id: 3, issue_code: 'x', status: 'resolved' }];
    const out = await readStoredAudit({ projectId: '6b0eb5e5dc81f70f063865e9', url: 'https://ex.test/p' }, { db: fakeDb(row, issues) });
    assert.equal(out.source, 'stored');
    assert.deepEqual(out.auditIssues.map((i) => i.rule_id), ['author_photo', 'heading_hierarchy_skipped']);
    assert.equal(out.crawledPage.headings.length, 2);
  });
  test('never crawled: null (the preview then crawls once)', async () => {
    assert.equal(await readStoredAudit({ projectId: '6b0eb5e5dc81f70f063865e9', url: 'https://ex.test/new' }, { db: fakeDb(null, []) }), null);
  });
});
