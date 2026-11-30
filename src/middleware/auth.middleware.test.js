import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { resolveProjectId, validateProjectAccess, optionalProjectAccess } from './auth.middleware.js';
import { AuthUtil } from '../utils/AuthUtil.js';

const A = '64b000000000000000000001';
const B = '64b000000000000000000002';
const USER = '64a000000000000000000009';

const realValidate = AuthUtil.validateProjectAccess;
afterEach(() => { AuthUtil.validateProjectAccess = realValidate; });

function fakeReq({ params = {}, body = {}, query = {} } = {}) {
  return { params, body, query, user: { id: USER }, path: '/x', method: 'GET' };
}
function fakeRes() {
  const res = { statusCode: 200, body: null };
  res.status = (c) => { res.statusCode = c; return res; };
  res.json = (b) => { res.body = b; return res; };
  return res;
}
async function run(mw, req) {
  const res = fakeRes();
  let nextCalled = false;
  await mw(req, res, () => { nextCalled = true; });
  return { res, nextCalled };
}

test('resolveProjectId: single source is returned', () => {
  assert.deepEqual(resolveProjectId(fakeReq({ query: { projectId: A } })), { projectId: A });
  assert.deepEqual(resolveProjectId(fakeReq({ body: { projectId: A } })), { projectId: A });
  assert.deepEqual(resolveProjectId(fakeReq({ params: { projectId: A } })), { projectId: A });
  assert.deepEqual(resolveProjectId(fakeReq({ params: { id: A } })), { projectId: A });
});

test('resolveProjectId: the same ID in several places is accepted', () => {
  assert.deepEqual(resolveProjectId(fakeReq({ params: { projectId: A }, body: { projectId: A }, query: { projectId: A } })), { projectId: A });
});

test('resolveProjectId: no project ID anywhere', () => {
  assert.deepEqual(resolveProjectId(fakeReq()), { projectId: null });
  assert.deepEqual(resolveProjectId(fakeReq({ body: { projectId: '' } })), { projectId: null });
});

test('resolveProjectId: body and query disagree -> PROJECT_ID_CONFLICT (the F8 attack)', () => {
  const r = resolveProjectId(fakeReq({ body: { projectId: A }, query: { projectId: B } }));
  assert.equal(r.error.code, 'PROJECT_ID_CONFLICT');
  assert.deepEqual(r.error.sources, ['body.projectId', 'query.projectId']);
});

test('resolveProjectId: path and body disagree -> conflict', () => {
  assert.equal(resolveProjectId(fakeReq({ params: { id: A }, body: { projectId: B } })).error.code, 'PROJECT_ID_CONFLICT');
});

test('resolveProjectId: repeated query parameter (array) or object -> INVALID_PROJECT_ID', () => {
  assert.equal(resolveProjectId(fakeReq({ query: { projectId: [A, B] } })).error.code, 'INVALID_PROJECT_ID');
  assert.equal(resolveProjectId(fakeReq({ body: { projectId: { $ne: null } } })).error.code, 'INVALID_PROJECT_ID');
});

test('validateProjectAccess: conflicting IDs -> 400, ownership never checked, next() not called', async () => {
  let checked = false;
  AuthUtil.validateProjectAccess = async () => { checked = true; return { _id: A }; };
  const { res, nextCalled } = await run(validateProjectAccess(), fakeReq({ body: { projectId: A }, query: { projectId: B } }));
  assert.equal(res.statusCode, 400);
  assert.equal(res.body.code, 'PROJECT_ID_CONFLICT');
  assert.equal(checked, false);
  assert.equal(nextCalled, false);
});

test('validateProjectAccess: one ID -> checked and attached as req.projectId / req.project', async () => {
  let checkedId = null;
  AuthUtil.validateProjectAccess = async (userId, projectId) => { checkedId = projectId; return { _id: projectId }; };
  const req = fakeReq({ query: { projectId: B } });
  const { nextCalled } = await run(validateProjectAccess(), req);
  assert.equal(nextCalled, true);
  assert.equal(checkedId, B);
  assert.equal(req.projectId, B);
  assert.equal(String(req.project._id), B);
});

test('validateProjectAccess: missing project ID -> 400 (unchanged behaviour)', async () => {
  const { res, nextCalled } = await run(validateProjectAccess(), fakeReq());
  assert.equal(res.statusCode, 400);
  assert.equal(nextCalled, false);
});

test('validateProjectAccess: not the owner -> 403 (unchanged behaviour)', async () => {
  AuthUtil.validateProjectAccess = async () => { const e = new Error('Access denied'); e.type = 'ACCESS_DENIED'; throw e; };
  const { res, nextCalled } = await run(validateProjectAccess(), fakeReq({ query: { projectId: B } }));
  assert.equal(res.statusCode, 403);
  assert.equal(nextCalled, false);
});

test('optionalProjectAccess: conflicting IDs attach no project', async () => {
  let checked = false;
  AuthUtil.validateProjectAccess = async () => { checked = true; return { _id: A }; };
  const req = fakeReq({ body: { projectId: A }, query: { projectId: B } });
  const { nextCalled } = await run(optionalProjectAccess(), req);
  assert.equal(nextCalled, true);
  assert.equal(checked, false);
  assert.equal(req.project, undefined);
});
