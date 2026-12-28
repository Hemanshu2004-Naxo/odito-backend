import '../../../testing/testDbGuard.js'; // refuses odito_dev / remote MongoDB in tests (must stay first)
import { openDatabase, closeDatabase, addProject, startServer, blockedConnections, newId } from '../../../testing/routeTestKit.js';
import { describe, test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import mongoose from 'mongoose';

// Real route, controller and database. The Python worker is a small local server that records what it is told.
describe('POST /api/seo/cancel-audit', () => {
  let ids; let mine; let mySecond; let trashed; let api; let worker; let Job; let cancelled;

  before(async () => {
    worker = http.createServer((req, res) => {
      let body = '';
      req.on('data', (d) => { body += d; });
      req.on('end', () => { cancelled.push(JSON.parse(body).jobId); res.end('{}'); });
    });
    await new Promise((resolve) => { worker.listen(0, '127.0.0.1', resolve); });
    process.env.PYTHON_WORKER_URL = `http://127.0.0.1:${worker.address().port}`;
    ids = await openDatabase({ owner: {}, other: {} });
    ({ default: Job } = await import('../../jobs/model/Job.js'));
    api = await startServer({ '/api/seo': (await import('./scrapingRoutes.js')).default });
  });
  after(async () => {
    await api?.close();
    worker.closeAllConnections();
    await new Promise((resolve) => { worker.close(resolve); });
    await closeDatabase();
    assert.deepEqual(blockedConnections, [], 'nothing tried to reach the internet');
  });
  beforeEach(async () => {
    cancelled = [];
    mine = await addProject(ids.owner, { status: 'active', crawl_status: 'crawling' });
    mySecond = await addProject(ids.owner);
    trashed = await addProject(ids.owner, { is_deleted: true });
  });

  // Written directly, in the uppercase states this route looks for (see the "today:" test).
  const addJob = async (fields) => {
    const _id = newId();
    await Job.collection.insertOne({ _id, jobType: 'PAGE_SCRAPING', status: 'PROCESSING', entityType: 'project', run_id: String(_id), attempts: 1, max_attempts: 3, created_at: new Date(), ...fields });
    return _id;
  };
  const statusOf = async (id) => (await Job.collection.findOne({ _id: id })).status;
  const projectOf = (id) => mongoose.connection.db.collection('seoprojects').findOne({ _id: id });
  const cancel = (as, body) => api.request('POST', '/api/seo/cancel-audit', { as, body });
  const untouched = async (job) => {
    assert.equal(await statusOf(job), 'PROCESSING', 'the job still runs');
    assert.deepEqual(cancelled, [], 'the worker was told nothing');
  };

  test('another user is refused with only the job id, and the job keeps running', async () => {
    const job = await addJob({ project_id: mine, user_id: ids.owner });
    assert.equal((await cancel(ids.other, { job_id: String(job) })).status, 403);
    await untouched(job);
  });

  test('another user is refused when they add a project of their own', async () => {
    const theirs = await addProject(ids.other, { crawl_status: 'crawled' });
    const job = await addJob({ project_id: mine, user_id: ids.owner });
    assert.equal((await cancel(ids.other, { job_id: String(job), project_id: String(theirs) })).status, 403);
    await untouched(job);
    assert.equal((await projectOf(theirs)).crawl_status, 'crawled');
  });

  test('having started the job is not enough when the project belongs to someone else', async () => {
    const job = await addJob({ project_id: mine, user_id: ids.other });
    assert.equal((await cancel(ids.other, { job_id: String(job) })).status, 403);
    await untouched(job);
  });

  test('another user learns nothing from a finished job, and is refused by project id', async () => {
    const done = await addJob({ project_id: mine, user_id: ids.owner, status: 'completed' });
    assert.equal((await cancel(ids.other, { job_id: String(done) })).status, 403);
    assert.equal((await cancel(ids.other, { project_id: String(mine) })).status, 403);
  });

  test('signed out is a 401, and a job of a deleted project is a 404', async () => {
    const job = await addJob({ project_id: trashed, user_id: ids.owner });
    assert.equal((await cancel(null, { job_id: String(job) })).status, 401);
    assert.equal((await cancel(ids.owner, { job_id: String(job) })).status, 404);
    await untouched(job);
  });

  test('the owner cancels one job by its id', async () => {
    const job = await addJob({ project_id: mine, user_id: ids.owner });
    const sibling = await addJob({ project_id: mine, user_id: ids.owner, jobType: 'PAGE_ANALYSIS' });
    const res = await cancel(ids.owner, { job_id: String(job) });
    assert.equal(res.status, 200);
    assert.deepEqual((await res.json()).data.cancelledJobs, [String(job)]);
    assert.equal(await statusOf(job), 'failed');
    assert.equal(await statusOf(sibling), 'PROCESSING');
    assert.deepEqual(cancelled, [String(job)]);
  });

  test('the owner sends both ids, as the frontend client does: the project goes back to draft', async () => {
    const job = await addJob({ project_id: mine, user_id: ids.owner });
    const res = await cancel(ids.owner, { job_id: String(job), project_id: String(mine) });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).data.project_id, String(mine));
    assert.equal(await statusOf(job), 'failed');
    const project = await projectOf(mine);
    assert.deepEqual([project.status, project.crawl_status], ['draft', 'cancelled']);
  });

  test('the owner cancels every running job of a project by project id', async () => {
    const jobs = [await addJob({ project_id: mine, user_id: ids.owner }), await addJob({ project_id: mine, user_id: ids.owner, jobType: 'PAGE_ANALYSIS', status: 'pending' })];
    const elsewhere = await addJob({ project_id: mySecond, user_id: ids.owner });
    const res = await cancel(ids.owner, { project_id: String(mine) });
    assert.equal(res.status, 200);
    assert.deepEqual((await res.json()).data.cancelledJobs, [String(jobs[0])], 'only jobs in a running state');
    assert.equal(await statusOf(elsewhere), 'PROCESSING');
  });

  test('two projects of the same owner: the job must belong to the project that is named', async () => {
    const job = await addJob({ project_id: mine, user_id: ids.owner });
    assert.equal((await cancel(ids.owner, { job_id: String(job), project_id: String(mySecond) })).status, 404);
    await untouched(job);
  });

  test('a job outside any project: only the user who started it', async () => {
    const job = await addJob({ jobType: 'HOMEPAGE_VIDEO_GENERATION', entityType: 'homepage_audit', user_id: ids.owner });
    const nobody = await addJob({ jobType: 'HOMEPAGE_VIDEO_GENERATION', entityType: 'homepage_audit' });
    assert.equal((await cancel(ids.other, { job_id: String(job) })).status, 403);
    assert.equal((await cancel(ids.other, { job_id: String(nobody) })).status, 403);
    await untouched(job);
    assert.equal((await cancel(ids.owner, { job_id: String(job) })).status, 200);
  });

  test('today: a real running job (statuses are stored in lowercase) is not found, even for its owner', async () => {
    const job = new Job({ jobType: 'PAGE_SCRAPING', project_id: mine, entityId: mine, user_id: ids.owner });
    await Job.collection.insertOne({ ...job.toObject(), status: 'processing' });
    assert.equal((await cancel(ids.owner, { job_id: String(job._id) })).status, 404);
    assert.equal((await cancel(ids.owner, { project_id: String(mine) })).status, 404);
    assert.equal((await cancel(ids.other, { job_id: String(job._id) })).status, 403);
    assert.equal(await statusOf(job._id), 'processing');
  });

  test('nothing to cancel: 400 without ids, 404 for an unknown or finished job', async () => {
    const done = await addJob({ project_id: mine, user_id: ids.owner, status: 'completed' });
    assert.equal((await cancel(ids.owner, {})).status, 400);
    assert.equal((await cancel(ids.owner, { job_id: String(newId()) })).status, 404);
    assert.equal((await cancel(ids.owner, { job_id: String(done) })).status, 404);
  });
});
