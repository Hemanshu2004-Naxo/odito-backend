import { describe, test, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';

import wordPressRoutes from './wordPressRoutes.js';
import wordPressService from '../service/wordPressService.js';
import { AuthUtil } from '../../../utils/AuthUtil.js';
import { LoggerUtil } from '../../../utils/LoggerUtil.js';

/**
 * DELETE /api/wordpress/disconnect (audit F8), tested without sending any request anywhere.
 *
 * The handler chain is taken from the REAL router (the layer registered for DELETE /disconnect: query validator ->
 * validateProjectAccess() -> disconnectConnection) and run in-process with a fake request/response. Mocked: the
 * router-level JWT step (a signed-in test user is put on req.user), project ownership (two users, one project each),
 * and wordPressService.disconnectWordPress (records the project it was asked to disconnect). No database, no network.
 */

const USER_A = '64a00000000000000000000a';
const USER_B = '64a00000000000000000000b';
const PROJECT_A = '64b00000000000000000000a';
const PROJECT_B = '64b00000000000000000000b';
const OWNER = { [PROJECT_A]: USER_A, [PROJECT_B]: USER_B };

const layer = wordPressRoutes.stack.find((l) => l.route?.path === '/disconnect' && l.route.methods.delete);
const chain = layer ? layer.route.stack.map((s) => s.handle) : [];

let disconnected; let ownershipChecks;
beforeEach(() => {
  disconnected = []; ownershipChecks = [];
  mock.method(wordPressService, 'disconnectWordPress', async (projectId) => { disconnected.push(String(projectId)); });
  mock.method(AuthUtil, 'validateProjectAccess', async (userId, projectId) => {
    ownershipChecks.push(String(projectId));
    if (!OWNER[projectId]) { const e = new Error('Project not found'); e.type = 'NOT_FOUND'; throw e; }
    if (OWNER[projectId] !== String(userId)) { const e = new Error('Access denied'); e.type = 'ACCESS_DENIED'; throw e; }
    return { _id: projectId, user_id: OWNER[projectId] };
  });
  for (const m of ['security', 'debug', 'warn']) mock.method(LoggerUtil, m, () => {});
});
afterEach(() => mock.restoreAll());

/** Runs the real handlers in order, as Express would, stopping at the first one that responds without calling next(). */
async function call({ user, query = {}, body }) {
  const req = { method: 'DELETE', path: '/disconnect', params: {}, query, body, headers: {}, user: { id: user, _id: user } };
  const res = { statusCode: 200, body: null, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
  for (const handler of chain) {
    let advanced = false;
    await new Promise((resolve, reject) => {
      const out = handler(req, res, (err) => { if (err) reject(err); else { advanced = true; resolve(); } });
      Promise.resolve(out).then(() => { if (!advanced) resolve(); }, reject);
    });
    if (!advanced) break;
  }
  return res;
}

describe('DELETE /api/wordpress/disconnect: the project it disconnects is always the one ownership was checked for', () => {
  test('the route really is registered as query validator -> validateProjectAccess -> disconnectConnection', () => {
    assert.ok(layer, 'DELETE /disconnect is registered on the WordPress router');
    assert.equal(chain.at(-1).name, 'disconnectConnection');
    assert.ok(chain.length >= 3, 'validator(s), ownership middleware, controller');
  });

  test('(a) A sends A\'s ID in the body and B\'s ID in the query: 400 PROJECT_ID_CONFLICT, nothing checked, nothing disconnected', async () => {
    const res = await call({ user: USER_A, body: { projectId: PROJECT_A }, query: { projectId: PROJECT_B } });
    assert.equal(res.statusCode, 400);
    assert.equal(res.body.code, 'PROJECT_ID_CONFLICT');
    assert.deepEqual(ownershipChecks, []);
    assert.deepEqual(disconnected, []);
  });

  test('(b) A asks to disconnect B\'s project: 403, nothing disconnected', async () => {
    const res = await call({ user: USER_A, query: { projectId: PROJECT_B } });
    assert.equal(res.statusCode, 403);
    assert.deepEqual(disconnected, []);
  });

  test('(b) A with B\'s ID only in the body: refused (403), nothing disconnected', async () => {
    const res = await call({ user: USER_A, body: { projectId: PROJECT_B } });
    assert.equal(res.statusCode, 403);
    assert.deepEqual(disconnected, []);
  });

  test('(b) an unknown project: 404, nothing disconnected', async () => {
    const res = await call({ user: USER_A, query: { projectId: '64b0000000000000000000ff' } });
    assert.equal(res.statusCode, 404);
    assert.deepEqual(disconnected, []);
  });

  test('(c) A disconnects A\'s own project: 200 and exactly that project is disconnected', async () => {
    const res = await call({ user: USER_A, query: { projectId: PROJECT_A }, body: {} });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(disconnected, [PROJECT_A]);
    assert.deepEqual(ownershipChecks, [PROJECT_A]);
  });

  test('(c) the same ID in both query and body is accepted (not a conflict)', async () => {
    const res = await call({ user: USER_A, query: { projectId: PROJECT_A }, body: { projectId: PROJECT_A } });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(disconnected, [PROJECT_A]);
  });

  test('(d) a request with no body at all behaves as before', async () => {
    const res = await call({ user: USER_A, query: { projectId: PROJECT_A }, body: undefined });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(disconnected, [PROJECT_A]);
  });

  test('(d) the query projectId is still required by the route validator (no silent fallback to the body)', async () => {
    const res = await call({ user: USER_A, body: { projectId: PROJECT_A } });
    assert.equal(res.statusCode, 400);
    assert.deepEqual(disconnected, []);
  });

  test('B disconnects B\'s own project: 200, only B\'s project', async () => {
    const res = await call({ user: USER_B, query: { projectId: PROJECT_B } });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(disconnected, [PROJECT_B]);
  });
});
