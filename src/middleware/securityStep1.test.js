import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import jwt from 'jsonwebtoken';

const SECRET = 's'.repeat(40);
process.env.WORKER_SHARED_SECRET = SECRET;
process.env.PYTHON_WORKER_URL ||= 'http://127.0.0.1:9';
process.env.VIDEO_WORKER_URL ||= 'http://127.0.0.1:9';
process.env.BACKEND_URL ||= 'http://127.0.0.1:9';
process.env.JWT_SECRET ||= 'test-only-secret-test-only-secret';

const { requireWorkerAuth } = await import('./workerAuth.js');
const { AuthUtil } = await import('../utils/AuthUtil.js');
const { default: jobRoutes } = await import('../modules/jobs/routes/jobRoutes.js');
const { default: workerRoutes } = await import('../modules/jobs/routes/workerRoutes.js');
const { default: pagespeedRoutes } = await import('../modules/pagespeed/routes/pagespeedRoutes.js');
const { default: issueContextRoutes } = await import('../modules/issue-context/routes/issueContextRoutes.js');
const { default: fixLogRoutes } = await import('../modules/fix-logs/routes/fixLogRoutes.js');
const { default: aiScriptRoutes } = await import('../modules/aiVideo/routes/aiScript.routes.js');
const { default: videoRoutes } = await import('../modules/video/routes/videoData.routes.js');
const { default: debugRoutes } = await import('../modules/aiVideo/routes/debug.routes.js');
const { default: AuditFixLog } = await import('../modules/fix-logs/model/AuditFixLog.js');
const { JobService } = await import('../modules/jobs/service/jobService.js');
const { default: User } = await import('../modules/user/model/User.js');

const ID = 'a'.repeat(24); const USER = 'b'.repeat(24);
let server; let base; const saved = {};
const token = jwt.sign({ id: USER }, process.env.JWT_SECRET);
const call = (method, path, { body, headers = {} } = {}) => fetch(base + path, { method, headers: { 'Content-Type': 'application/json', ...headers }, body: body ? JSON.stringify(body) : undefined });
const asUser = { Authorization: `Bearer ${token}` };

before(async () => {
  saved.access = AuthUtil.validateProjectAccess; saved.user = User.findById; saved.log = AuditFixLog.findById; saved.job = JobService.prototype.getJobById;
  AuthUtil.validateProjectAccess = async () => { throw Object.assign(new Error('Access denied'), { type: 'ACCESS_DENIED' }); };
  const user = { _id: USER, id: USER, isActive: true, roleId: 5, tokenVersion: 0 };
  User.findById = () => { const q = Promise.resolve(user); q.select = () => q; q.lean = () => q; return q; };
  AuditFixLog.findById = () => ({ select: () => ({ lean: async () => ({ projectId: ID }) }) });
  JobService.prototype.getJobById = async () => ({ _id: ID, project_id: ID, status: 'completed', jobType: 'VIDEO_GENERATION' });
  const app = express(); app.use(express.json());
  app.post('/guarded', requireWorkerAuth, (req, res) => res.json({ ok: true }));
  app.use('/jobs', jobRoutes); app.use('/workers', workerRoutes); app.use('/pagespeed', pagespeedRoutes); app.use('/issue-context', issueContextRoutes);
  app.use('/fix-logs', fixLogRoutes); app.use('/ai-video', aiScriptRoutes); app.use('/video', videoRoutes); app.use('/debug', debugRoutes);
  await new Promise((r) => { server = app.listen(0, '127.0.0.1', r); }); base = `http://127.0.0.1:${server.address().port}`;
});
after(() => { AuthUtil.validateProjectAccess = saved.access; User.findById = saved.user; AuditFixLog.findById = saved.log; JobService.prototype.getJobById = saved.job; server.closeAllConnections(); server.close(); });

const WORKER_ROUTES = [['POST', '/jobs/update-status'], ['POST', `/jobs/${ID}/complete`], ['POST', `/jobs/${ID}/fail`], ['POST', '/jobs/claim'], ['GET', '/jobs/claim'], ['POST', `/jobs/${ID}/summary`],
  ['POST', '/jobs/domain-technical-report'], ['POST', '/jobs/headless-accessibility-report'], ['POST', `/jobs/${ID}/progress`], ['POST', '/workers/claim'], ['POST', '/pagespeed/ws-event']];
for (const [m, p] of WORKER_ROUTES) {
  test(`worker route needs the secret: ${m} ${p}`, async () => {
    assert.equal((await call(m, p, m === 'POST' ? { body: {} } : {})).status, 401);
    assert.equal((await call(m, p, { ...(m === 'POST' ? { body: {} } : {}), headers: { 'x-worker-secret': 'wrong', ...asUser } })).status, 401);
  });
}
test('right secret passes; missing or short configured secret fails closed', async () => {
  const headers = { 'x-worker-secret': SECRET };
  assert.equal((await call('POST', '/guarded', { headers })).status, 200);
  assert.equal((await call('POST', '/pagespeed/ws-event', { headers, body: { projectId: ID, event: 'x' } })).status, 200);
  for (const bad of ['', 'short']) { process.env.WORKER_SHARED_SECRET = bad; assert.equal((await call('POST', '/guarded', { headers: { 'x-worker-secret': bad } })).status, 503); }
  process.env.WORKER_SHARED_SECRET = SECRET;
});

const OWNED = [['GET', `/issue-context/${ID}/x?pageUrl=y`, 403], ['POST', '/issue-context/batch', 403, { projectId: ID }], ['POST', '/fix-logs/fix', 403, { projectId: ID }], ['POST', '/fix-logs/reopen', 404, { fixLogId: ID }],
  ['GET', `/fix-logs/fixed-urls?projectId=${ID}&issueKey=x`, 403], ['GET', `/fix-logs?projectId=${ID}`, 403], ['POST', '/ai-video/video', 403, { projectId: ID }], ['GET', `/ai-video/data/${ID}`, 403],
  ['GET', `/video/data/${ID}`, 403], ['GET', `/video/data/${ID}/cover`, 403], ['GET', `/jobs/${ID}/status`, 404]];
for (const [m, p, denied, body] of OWNED) {
  test(`another user's data is refused: ${m} ${p}`, async () => {
    assert.equal((await call(m, p, { body })).status, 401);
    assert.equal((await call(m, p, { body, headers: asUser })).status, denied);
  });
}
test('fix-log filters refuse Mongo operators', async () => {
  assert.equal((await call('GET', `/fix-logs?projectId=${ID}&issueKey[$ne]=x`, { headers: asUser })).status, 400);
});
test('registry-check is reachable again', async () => {
  assert.equal((await call('GET', '/issue-context/registry-check/x', { headers: asUser })).status, 200);
});
for (const p of ['audit', 'quick-audit', 'test-mapping']) {
  test(`debug route is admin-only: /debug/${p}`, async () => {
    assert.equal((await call('GET', `/debug/${p}/${ID}`)).status, 401);
    assert.equal((await call('GET', `/debug/${p}/${ID}`, { headers: asUser })).status, 403);
  });
}
