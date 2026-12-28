import '../../../testing/testDbGuard.js'; // refuses odito_dev / remote MongoDB in tests (must stay first)
import { openDatabase, closeDatabase, addProject, startServer, blockedConnections, newId } from '../../../testing/routeTestKit.js';
import { describe, test, before, after, beforeEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import mongoose from 'mongoose';

/**
 * /api/video, /api/ai-video and /api/debug: real routes, login, project access, controllers and database.
 * Fake: the audit data (AiDataService), the video worker (a small local server). Groq and Gemini must never be reached.
 * Tests named "today:" record behaviour that looks wrong, so that moving files cannot change it unnoticed.
 */
let ids; let project; let api; let worker; let jobs; let unified; let snapshots;
const col = (name) => mongoose.connection.db.collection(name);
const call = async (method, url, as, body) => {
  const res = await api.request(method, url, { as, body });
  return { status: res.status, body: await res.json().catch(() => null) };
};
const AUDIT = {
  project: { name: 'Shop', url: 'https://site.test/', industry: 'Retail', country: 'IN' },
  scores: { overall: 71.6, performance: 60, seo: 80, aiVisibility: 40 },
  issues: { critical: 1, high: 2, medium: 0, low: 0, total: 3 },
  issueDistribution: { critical: 1, high: 2, medium: 0, low: 0, total: 3 },
  topIssues: { critical: [{ title: 'Missing title', description: 'long text' }], high: ['Slow page'], medium: [], low: [] },
  technical: { checks: [{}, {}], issues: [], recommendations: [] },
  performance: { mobileScore: 55, desktopScore: 90 },
  keywords: { totalKeywords: 4 },
  recommendations: [],
};

before(async () => {
  worker = http.createServer((req, res) => {
    let raw = ''; req.on('data', (c) => { raw += c; });
    req.on('end', () => { jobs.push({ url: req.url, body: JSON.parse(raw) }); res.setHeader('Content-Type', 'application/json'); res.end('{"success":true}'); });
  });
  await new Promise((resolve) => { worker.listen(0, '127.0.0.1', resolve); });
  process.env.VIDEO_WORKER_URL = `http://127.0.0.1:${worker.address().port}`;
  process.env.PYTHON_WORKER_URL = 'http://127.0.0.1:1';
  process.env.GROQ_API_KEY = ''; process.env.GEMINI_API_KEY = '';

  ids = await openDatabase({ owner: {}, other: {}, admin: { roleId: 2 } });
  project = await addProject(ids.owner);
  const { AiDataService } = await import('../../aiVideo/services/aiData.service.js');
  mock.method(AiDataService, 'fetchAuditData', async () => ({ success: true, data: structuredClone(AUDIT) }));
  const { UnifiedJsonService } = await import('../../pdf/service/unifiedJsonService.js');
  unified = mock.method(UnifiedJsonService, 'getFullReportJson', async () => ({ success: true, data: structuredClone(AUDIT) }));
  const { GroqService } = await import('../../../services/groq.service.js');
  const { GeminiService } = await import('../../../services/gemini.service.js');
  snapshots = [mock.method(GroqService, 'generateScript', async () => { throw new Error('Groq must not be called'); }),
    mock.method(GeminiService, 'generateScript', async () => { throw new Error('Gemini must not be called'); })];
  api = await startServer({
    '/api/video': (await import('./videoData.routes.js')).default,
    '/api/ai-video': (await import('../../aiVideo/routes/aiVideo.routes.js')).default,
    '/api/debug': (await import('../../aiVideo/routes/debug.routes.js')).default,
  });
});
after(async () => {
  await api?.close();
  worker?.closeAllConnections(); worker?.close();
  await closeDatabase();
  for (const m of snapshots) assert.equal(m.mock.callCount(), 0, 'no paid AI call');
  assert.deepEqual(blockedConnections, [], 'nothing tried to reach the internet');
});
beforeEach(async () => { jobs = []; await Promise.all(['aiscripts', 'ai_generated_videos', 'jobs'].map((c) => col(c).deleteMany({}))); });

const guarded = () => [
  ['GET', `/api/video/data/${project}`], ['GET', `/api/video/data/${project}/overview`], ['GET', `/api/video/ai-generated/${project}`],
  ['GET', `/api/ai-video/data/${project}`], ['POST', '/api/ai-video/video', { projectId: String(project) }],
];

describe('who may use the video routes', () => {
  test('signed out is a 401 and another user is refused on every project route', async () => {
    for (const [method, url, body] of guarded()) {
      assert.equal((await call(method, url, null, body)).status, 401, `${method} ${url}`);
      assert.equal((await call(method, url, ids.other, body)).status, 403, `${method} ${url}`);
    }
    assert.equal(await col('jobs').countDocuments(), 0);
  });

  test('an unknown project is a 404', async () => {
    assert.equal((await call('GET', `/api/video/data/${newId()}`, ids.owner)).status, 404);
    assert.equal((await call('POST', '/api/ai-video/video', ids.owner, { projectId: String(newId()) })).status, 404);
  });
});

describe('video data', () => {
  test('GET /api/video/data/:projectId gives scores and issue titles, without texts', async () => {
    const { status, body } = await call('GET', `/api/video/data/${project}`, ids.owner);
    assert.equal(status, 200);
    assert.equal(body.success, true);
    assert.deepEqual(body.data.scores, { overall: 72, performance: 60, seo: 80, aiVisibility: 40, accessibility: 0 });
    assert.deepEqual(body.data.topIssues, { critical: ['Missing title'], high: ['Slow page'], medium: [], low: [] });
    assert.deepEqual(body.data.issueDistribution, AUDIT.issueDistribution);
    assert.equal(body.data.performanceMetrics.mobileScore, 55);
    assert.ok(!JSON.stringify(body).includes('long text'));
  });

  test('GET /api/ai-video/data/:projectId gives the same data, marked as deprecated', async () => {
    const [old, current] = [await call('GET', `/api/ai-video/data/${project}`, ids.owner), await call('GET', `/api/video/data/${project}`, ids.owner)];
    assert.equal(old.status, 200);
    assert.equal(old.body.deprecated, true);
    delete old.body.data.metadata.generatedAt; delete current.body.data.metadata.generatedAt;
    assert.deepEqual(old.body.data, current.body.data);
  });

  test('today: once a project has a script, its video data is refused, because the answer contains the script', async () => {
    await col('aiscripts').insertOne({ projectId: project, userId: ids.owner, status: 'completed', script: 'Hello', auditSnapshot: { scores: { overall: 70 } } });
    const { status, body } = await call('GET', `/api/video/data/${project}`, ids.owner);
    assert.equal(status, 500);
    assert.equal(body.success, false);
    assert.ok(!JSON.stringify(body).includes('Hello'));
  });

  test('today: a page of video data is always a 404, and an unknown page is a 400', async () => {
    for (const page of ['overview', 'issues', 'technical', 'performance', 'keywords']) {
      assert.equal((await call('GET', `/api/video/data/${project}/${page}`, ids.owner)).status, 404, page);
    }
    assert.equal((await call('GET', `/api/video/data/${project}/ai`, ids.owner)).status, 500);
    assert.equal((await call('GET', `/api/video/data/${project}/nope`, ids.owner)).status, 400);
  });
});

describe('POST /api/ai-video/video', () => {
  const start = () => call('POST', '/api/ai-video/video', ids.owner, { projectId: String(project) });
  const sent = async () => { for (let i = 0; i < 100 && !jobs.length; i += 1) await new Promise((r) => { setTimeout(r, 50); }); return jobs; };

  test('creates the job and the video record, and sends script and data to the video worker', async () => {
    await col('aiscripts').insertOne({ projectId: project, userId: ids.owner, status: 'completed', script: 'Hello', auditSnapshot: { scores: { overall: 70 } } });
    const { status, body } = await start();
    assert.equal(status, 200, JSON.stringify(body));
    assert.deepEqual(Object.keys(body).sort(), ['jobId', 'message', 'success']);
    const job = await col('jobs').findOne({ _id: new mongoose.Types.ObjectId(body.jobId) });
    assert.equal(job.jobType, 'VIDEO_GENERATION');
    const video = await col('ai_generated_videos').findOne({ projectId: project });
    assert.deepEqual([video.status, String(video.jobId), String(video.userId)], ['PROCESSING', body.jobId, String(ids.owner)]);
    assert.deepEqual(await sent(), [{
      url: '/jobs/video-generation',
      body: { jobId: body.jobId, projectId: String(project), userId: String(ids.owner), auditSnapshot: { scores: { overall: 70 } }, script: 'Hello' },
    }]);
  });

  test('without a script it writes one first, without paid AI', async () => {
    const { status, body } = await start();
    assert.equal(status, 200, JSON.stringify(body));
    const script = await col('aiscripts').findOne({ projectId: project });
    assert.equal(script.status, 'completed');
    assert.ok(script.script.length > 100);
    assert.equal((await sent())[0].body.script, script.script);
  });
});

describe('finished videos: /api/video/ai-generated', () => {
  const FILE = `route-test-${process.pid}.mp4`;
  const addVideo = async (fields = {}) => {
    const _id = newId();
    await col('ai_generated_videos').insertOne({ _id, userId: ids.owner, projectId: project, status: 'RENDERED', videoUrl: `http://api.test/videos/${FILE}`, videoFileName: FILE, fileSize: 5, processingTime: 9, createdAt: new Date(), ...fields });
    return _id;
  };

  test('one video: 404 when there is none, signed links when there is', async () => {
    assert.equal((await call('GET', `/api/video/ai-generated/${project}`, ids.owner)).status, 404);
    const id = await addVideo();
    const { status, body } = await call('GET', `/api/video/ai-generated/${project}`, ids.owner);
    assert.equal(status, 200);
    assert.equal(body.video.id, String(id));
    for (const link of [body.video.videoUrl, body.video.shareUrl]) assert.match(link, new RegExp(`^http://api\\.test/videos/${FILE}\\?exp=\\d+&sig=.+`));
  });

  test('the list has only your own videos; the status filter works', async () => {
    await addVideo(); await addVideo({ status: 'FAILED', videoUrl: null, projectId: newId() }); await addVideo({ userId: ids.other });
    assert.equal((await call('GET', '/api/video/ai-generated', null)).status, 401);
    assert.equal((await call('GET', '/api/video/ai-generated', ids.owner)).body.count, 2);
    assert.equal((await call('GET', '/api/video/ai-generated?status=FAILED', ids.owner)).body.count, 1);
    assert.equal((await call('GET', '/api/video/ai-generated', ids.other)).body.count, 1);
  });

  test('today: /stats is an error, because /:projectId catches it first', async () => {
    assert.equal((await call('GET', '/api/video/ai-generated/stats', ids.owner)).status, 500);
  });

  test('delete: only the owner', async () => {
    const id = await addVideo();
    assert.equal((await call('DELETE', `/api/video/ai-generated/${id}`, null)).status, 401);
    assert.equal((await call('DELETE', `/api/video/ai-generated/${id}`, ids.other)).status, 404);
    assert.equal(await col('ai_generated_videos').countDocuments(), 1);
    assert.equal((await call('DELETE', `/api/video/ai-generated/${id}`, ids.owner)).status, 200);
    assert.equal(await col('ai_generated_videos').countDocuments(), 0);
  });

  test('download: only the owner, only an .mp4 name, from public/videos in the folder the server runs in', async () => {
    const dir = path.join(process.cwd(), 'public', 'videos');
    const madeDir = fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, FILE);
    const url = `/api/video/ai-generated/download/${FILE}`;
    try {
      await addVideo();
      assert.equal((await call('GET', url, ids.owner)).status, 404, 'no file yet');
      fs.writeFileSync(file, 'movie');
      assert.equal((await call('GET', url, null)).status, 401);
      assert.equal((await call('GET', url, ids.other)).status, 403);
      const res = await api.request('GET', url, { as: ids.owner });
      assert.equal(res.status, 200);
      assert.match(res.headers.get('content-disposition'), new RegExp(FILE));
      assert.equal(await res.text(), 'movie');
      for (const bad of ['..%2Fsecret.mp4', '..%5Csecret.mp4', 'notes.txt']) assert.equal((await call('GET', `/api/video/ai-generated/download/${bad}`, ids.owner)).status, 400, bad);
    } finally {
      fs.rmSync(file, { force: true });
      if (madeDir) for (let d = dir; d.length >= madeDir.length; d = path.dirname(d)) fs.rmdirSync(d);
    }
  });
});

describe('/api/debug', () => {
  const urls = () => ['audit', 'quick-audit', 'test-mapping'].map((p) => `/api/debug/${p}/${project}`);

  test('closed to signed-out visitors and normal users, and to everyone in production', async () => {
    for (const url of urls()) {
      assert.equal((await call('GET', url, null)).status, 401, url);
      assert.equal((await call('GET', url, ids.owner)).status, 403, url);
    }
    const mode = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try { for (const url of urls()) assert.equal((await call('GET', url, ids.admin)).status, 403, url); } finally { process.env.NODE_ENV = mode; }
    assert.equal(unified.mock.callCount(), 0);
  });

  test('an admin gets an answer from each route', async () => {
    const got = [];
    for (const url of urls()) got.push((await call('GET', url, ids.admin)).status);
    assert.deepEqual(got, [200, 200, 200]);
  });
});
