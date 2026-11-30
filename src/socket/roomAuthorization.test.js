import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import jwt from 'jsonwebtoken';
import {
  resolveSocketIdentity,
  authorizeProjectRoom,
  authorizeAuditRoom,
  REFUSAL,
} from './roomAuthorization.js';

/**
 * Pure rules: lookups are injected, so no Mongo is needed. Tokens are signed with a
 * throwaway test secret through the injected `verify`, never the real JWT_SECRET.
 */
const SECRET = 'room-authz-test-secret';
const verify = (t) => jwt.verify(t, SECRET);
const sign = (payload, opts) => jwt.sign(payload, SECRET, opts);

const OWNER = 'a'.repeat(24);
const OTHER = 'b'.repeat(24);
const PROJECT = 'c'.repeat(24);
const JOB = 'd'.repeat(24);

const owner = { userId: OWNER, tokenVersion: 0 };
const lookups = (over = {}) => ({
  findUser: async (id) => (id === OWNER || id === OTHER ? { isActive: true } : null),
  findProject: async (id) => (id === PROJECT ? { user_id: OWNER } : null),
  findJob: async (id) => (id === JOB ? { project_id: PROJECT } : null),
  ...over,
});

describe('resolveSocketIdentity', () => {
  test('no token or a non-string token -> null', () => {
    assert.equal(resolveSocketIdentity(undefined, { verify }), null);
    assert.equal(resolveSocketIdentity('', { verify }), null);
    assert.equal(resolveSocketIdentity({ token: 'x' }, { verify }), null);
  });

  test('bad signature / garbage / expired -> null, never throws', () => {
    assert.equal(resolveSocketIdentity(jwt.sign({ id: OWNER }, 'other-secret'), { verify }), null);
    assert.equal(resolveSocketIdentity('not.a.jwt', { verify }), null);
    assert.equal(resolveSocketIdentity(sign({ id: OWNER }, { expiresIn: -10 }), { verify }), null);
  });

  test('legacy web token (id) and mobile access token (sub) both resolve', () => {
    assert.deepEqual(resolveSocketIdentity(sign({ id: OWNER, tokenVersion: 2 }), { verify }), { userId: OWNER, tokenVersion: 2 });
    const mobile = sign({ sub: OWNER, type: 'access' }, { issuer: 'odito', audience: 'odito-mobile' });
    assert.deepEqual(resolveSocketIdentity(mobile, { verify }), { userId: OWNER, tokenVersion: 0 });
  });

  test('wrong type / issuer / audience, or no user id -> null', () => {
    assert.equal(resolveSocketIdentity(sign({ id: OWNER, type: 'refresh' }), { verify }), null);
    assert.equal(resolveSocketIdentity(sign({ id: OWNER }, { issuer: 'evil' }), { verify }), null);
    assert.equal(resolveSocketIdentity(sign({ id: OWNER }, { audience: 'other-app' }), { verify }), null);
    assert.equal(resolveSocketIdentity(sign({ foo: 1 }), { verify }), null);
  });
});

describe('authorizeProjectRoom', () => {
  test('owner with an active, current-version account may join', async () => {
    assert.deepEqual(await authorizeProjectRoom(owner, PROJECT, lookups()), { ok: true });
  });

  test('unauthenticated socket is refused without any lookup', async () => {
    let called = false;
    const l = lookups({ findProject: async () => { called = true; return { user_id: OWNER }; } });
    assert.deepEqual(await authorizeProjectRoom(null, PROJECT, l), { ok: false, reason: REFUSAL.UNAUTHENTICATED });
    assert.deepEqual(await authorizeProjectRoom({ userId: null }, PROJECT, l), { ok: false, reason: REFUSAL.UNAUTHENTICATED });
    assert.equal(called, false);
  });

  test('malformed project ids are refused', async () => {
    for (const bad of [undefined, null, '', 'abc', 123, { $ne: null }, `${PROJECT}x`]) {
      assert.equal((await authorizeProjectRoom(owner, bad, lookups())).reason, REFUSAL.INVALID_ID);
    }
  });

  test('another user is refused; unknown project is refused', async () => {
    assert.equal((await authorizeProjectRoom({ userId: OTHER, tokenVersion: 0 }, PROJECT, lookups())).reason, REFUSAL.NOT_OWNER);
    assert.equal((await authorizeProjectRoom(owner, 'e'.repeat(24), lookups())).reason, REFUSAL.NOT_FOUND);
    const noOwner = lookups({ findProject: async () => ({ user_id: null }) });
    assert.equal((await authorizeProjectRoom(owner, PROJECT, noOwner)).reason, REFUSAL.NOT_OWNER);
  });

  test('deleted, suspended or revoked-token user is refused', async () => {
    const gone = lookups({ findUser: async () => null });
    assert.equal((await authorizeProjectRoom(owner, PROJECT, gone)).reason, REFUSAL.USER_INVALID);
    const suspended = lookups({ findUser: async () => ({ isActive: false }) });
    assert.equal((await authorizeProjectRoom(owner, PROJECT, suspended)).reason, REFUSAL.USER_INVALID);
    const bumped = lookups({ findUser: async () => ({ isActive: true, tokenVersion: 3 }) });
    assert.equal((await authorizeProjectRoom(owner, PROJECT, bumped)).reason, REFUSAL.USER_INVALID);
    assert.deepEqual(await authorizeProjectRoom({ userId: OWNER, tokenVersion: 3 }, PROJECT, bumped), { ok: true });
  });

  test('a DB error refuses (no fallback join)', async () => {
    const boom = lookups({ findProject: async () => { throw new Error('db down'); } });
    assert.deepEqual(await authorizeProjectRoom(owner, PROJECT, boom), { ok: false, reason: REFUSAL.LOOKUP_ERROR });
  });
});

describe('authorizeAuditRoom', () => {
  test("owner of the job's project may join", async () => {
    assert.deepEqual(await authorizeAuditRoom(owner, JOB, lookups()), { ok: true });
  });

  test('unauthenticated / malformed id / unknown job / not owner are refused', async () => {
    assert.equal((await authorizeAuditRoom(null, JOB, lookups())).reason, REFUSAL.UNAUTHENTICATED);
    assert.equal((await authorizeAuditRoom(owner, 'job-1', lookups())).reason, REFUSAL.INVALID_ID);
    assert.equal((await authorizeAuditRoom(owner, 'f'.repeat(24), lookups())).reason, REFUSAL.NOT_FOUND);
    const orphan = lookups({ findJob: async () => ({ project_id: null }) });
    assert.equal((await authorizeAuditRoom(owner, JOB, orphan)).reason, REFUSAL.NOT_FOUND);
    const missingProject = lookups({ findProject: async () => null });
    assert.equal((await authorizeAuditRoom(owner, JOB, missingProject)).reason, REFUSAL.NOT_FOUND);
    assert.equal((await authorizeAuditRoom({ userId: OTHER, tokenVersion: 0 }, JOB, lookups())).reason, REFUSAL.NOT_OWNER);
  });

  test('a DB error refuses (the old code joined anyway)', async () => {
    const boom = lookups({ findJob: async () => { throw new Error('db down'); } });
    assert.deepEqual(await authorizeAuditRoom(owner, JOB, boom), { ok: false, reason: REFUSAL.LOOKUP_ERROR });
  });
});
