import '../../../testing/testDbGuard.js'; // refuses odito_dev / remote MongoDB in tests (must stay first)
import { describe, test, before, after, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import express from 'express';
import mongoose from 'mongoose';
import wordPressPluginRoutes from '../routes/wordPressPluginRoutes.js';
import wordPressPluginService from '../service/wordPressPluginService.js';
import WordPressPluginInstallation from '../model/WordPressPluginInstallation.js';
import WordPressSignedCall from '../model/WordPressSignedCall.js';
import { loadKeys, confirmPendingKey, discardLostPendingKey } from './signingKeys.js';
import { signedRequest, signedClientDeps } from './signedClient.js';
import { summarizePushes } from '../../../../scripts/reportWordPressPush.js';
import { LoggerUtil } from '../../../utils/LoggerUtil.js';

// Pairing, key issue, rotation and revocation through the real router and the real queries, on a throwaway database.
const DB_NAME = `odito_test_wpsigning_${crypto.randomBytes(4).toString('hex')}`;
const id = () => new mongoose.Types.ObjectId();
const OWNER = id(); const STRANGER = id();
let up = false; let server; let base; let user; let sent; let siteAnswer; let projectId; let security;
const savedHttp = signedClientDeps.http;

before(async () => {
  process.env.WORDPRESS_CREDENTIAL_ENCRYPTION_KEY ||= 'a'.repeat(64);
  try { await mongoose.connect(process.env.MONGO_URI || 'mongodb://127.0.0.1:27017', { dbName: DB_NAME, serverSelectionTimeoutMS: 1500 }); up = true; } catch (e) { if (e.code === 'TEST_DB_REFUSED') throw e; return; }
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => { if (user) { req.user = { _id: user, id: String(user) }; req.authVerified = true; } next(); });
  app.use('/p', wordPressPluginRoutes);
  await new Promise((r) => { server = app.listen(0, '127.0.0.1', r); });
  base = `http://127.0.0.1:${server.address().port}/p`;
});
after(async () => {
  server?.close();
  signedClientDeps.http = savedHttp;
  if (up) { await Promise.all(Object.values(mongoose.models).map((m) => m.init().catch(() => {}))); await mongoose.connection.dropDatabase().catch(() => {}); }
  await mongoose.disconnect().catch(() => {});
});
beforeEach(async () => {
  process.env.WORDPRESS_SIGNED_PUSH_ENABLED = 'true';
  user = OWNER; sent = []; security = [];
  siteAnswer = () => ({ status: 200, headers: { 'x-odito-plugin': '2.0.0' }, data: {} });
  signedClientDeps.http = async (method, url, config) => { sent.push({ method, url, headers: config.headers }); return siteAnswer(sent.length); };
  mock.method(LoggerUtil, 'security', (event, _u, ctx) => { security.push({ event, ...ctx }); });
  for (const m of ['service', 'debug', 'warn', 'info']) mock.method(LoggerUtil, m, () => {});
  if (!up) return;
  projectId = id();
  await mongoose.connection.db.collection('seoprojects').insertOne({ _id: projectId, user_id: OWNER, project_name: 'Example', main_url: 'https://example.com' });
});
afterEach(() => { delete process.env.WORDPRESS_SIGNED_PUSH_ENABLED; mock.restoreAll(); });

const it = (name, fn) => test(name, async (t) => (up ? fn(t) : t.skip('no local MongoDB')));
const call = async (method, path, { headers = {}, body } = {}) => {
  const res = await fetch(base + path, { method, headers: { ...headers, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, headers: res.headers, body: await res.json() };
};
/** The service is used for tokens and most pairings, so the router's own hourly limits are not what is tested here. */
async function pair(over = {}) {
  const { token } = await wordPressPluginService.generatePairingToken({ projectId, userId: OWNER });
  const paired = await wordPressPluginService.pairPlugin({ token, siteUrl: 'https://www.example.com', wordpressVersion: '6.8', pluginVersion: '2.0.0', wpUserId: 7, ...over });
  return { paired, auth: { 'X-Odito-Plugin-Id': paired.pluginId, 'X-Odito-Plugin-Secret': paired.secret } };
}
const raw = () => mongoose.connection.db.collection('wordpressplugininstallations').findOne({ project_id: projectId });
const load = () => WordPressPluginInstallation.findOne({ project_id: projectId });

describe('pairing', () => {
  it('issues a second, separate credential: returned once, encrypted at rest, pending until used', async () => {
    const { token } = await wordPressPluginService.generatePairingToken({ projectId, userId: OWNER });
    const res = await call('POST', '/pair', { body: { token, siteUrl: 'https://www.example.com', wpUserId: 7 } });
    assert.equal(res.status, 201);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    const { signingKey, signingKeyId, secret } = res.body.data;
    assert.ok(Buffer.from(signingKey, 'base64url').length === 32 && signingKey !== secret);
    const row = await raw();
    assert.match(row.pending_signing_key, /^enc:v1:/);
    assert.deepEqual([row.signing_key, row.pending_signing_key_id, row.wp_user_id], [null, signingKeyId, 7]);
    assert.doesNotMatch(JSON.stringify(row), new RegExp(`${signingKey}|${secret}`));
    assert.deepEqual(await loadKeys(row._id), [{ keyId: signingKeyId, key: signingKey, pending: true }]);
  });

  it('keys are never loaded by an ordinary query, nor serialized', async () => {
    await pair();
    const doc = await load();
    assert.equal(doc.pending_signing_key, undefined);
    const full = await WordPressPluginInstallation.findOne({ project_id: projectId }).select('+signing_key +pending_signing_key');
    assert.ok(full.pending_signing_key);
    assert.doesNotMatch(JSON.stringify(full), /enc:v1:|credential_hash/);
  });

  it('an older plugin (no wpUserId), or the feature switched off: pairs without a key', async () => {
    assert.equal((await pair({ wpUserId: undefined })).paired.signingKey, undefined);
    process.env.WORDPRESS_SIGNED_PUSH_ENABLED = 'false';
    const { paired } = await pair();
    assert.ok(paired.secret);
    assert.equal(paired.signingKey, undefined);
    const row = await raw();
    assert.deepEqual([row.pending_signing_key, row.wp_user_id], [null, null]);
  });

  it('a missing encryption key does not break pairing', async () => {
    const key = process.env.WORDPRESS_CREDENTIAL_ENCRYPTION_KEY;
    mock.method(console, 'error', () => {});
    try {
      delete process.env.WORDPRESS_CREDENTIAL_ENCRYPTION_KEY;
      const { paired } = await pair();
      assert.ok(paired.secret && !paired.signingKey);
    } finally { process.env.WORDPRESS_CREDENTIAL_ENCRYPTION_KEY = key; }
  });

  it('pairing again removes every earlier key', async () => {
    const first = await pair();
    await signedRequest(await load(), { path: '/wp-json/odito/v1/status' });
    const second = await pair({ wpUserId: 9 });
    const keys = await loadKeys((await load())._id);
    assert.deepEqual(keys.map((k) => k.key), [second.paired.signingKey]);
    assert.notEqual(first.paired.signingKey, second.paired.signingKey);
  });
});

describe('POST /signing-key', () => {
  const SITE = { siteUrl: 'https://example.com' };

  it('an already paired older plugin: refused without an administrator, then gets a key', async () => {
    const { auth } = await pair({ wpUserId: undefined });
    const no = await call('POST', '/signing-key', { headers: auth, body: SITE });
    assert.deepEqual([no.status, no.body.code], [400, 'ADMIN_REQUIRED']);
    const yes = await call('POST', '/signing-key', { headers: auth, body: { ...SITE, wpUserId: 3 } });
    assert.equal(yes.status, 201);
    assert.equal(yes.headers.get('cache-control'), 'no-store');
    const row = await raw();
    assert.deepEqual([row.wp_user_id, row.pending_signing_key_id], [3, yes.body.data.keyId]);
    assert.equal((await loadKeys(row._id))[0].key, yes.body.data.key);
  });

  it('401 with a wrong secret, 400 for another site or bad input, 409 when switched off; no key is stored', async () => {
    const { auth } = await pair({ wpUserId: undefined });
    const body = { ...SITE, wpUserId: 3 };
    const is = async (options, status, code) => { const r = await call('POST', '/signing-key', options); assert.equal(r.status, status, JSON.stringify(r.body)); if (code) assert.equal(r.body.code, code); };
    await is({ body }, 401);
    await is({ headers: { ...auth, 'X-Odito-Plugin-Secret': 'wrong' }, body }, 401);
    await is({ headers: auth, body: { ...body, siteUrl: 'https://evil.example' } }, 400, 'SITE_URL_MISMATCH');
    await is({ headers: auth, body: { ...body, wpUserId: '0' } }, 400);
    await is({ headers: auth, body: { wpUserId: 3 } }, 400);
    process.env.WORDPRESS_SIGNED_PUSH_ENABLED = 'false';
    await is({ headers: auth, body }, 409, 'FIXES_NOT_AVAILABLE');
    assert.equal((await raw()).pending_signing_key, null);
    assert.equal(security.filter((s) => s.event === 'plugin_signing_key_refused').length, 1);
  });

  it('limited per site: the 11th request in an hour is refused', async () => {
    const { auth } = await pair();
    const codes = [];
    for (let i = 0; i < 11; i += 1) codes.push((await call('POST', '/signing-key', { headers: auth, body: SITE })).status);
    assert.deepEqual([codes.slice(0, 10).every((c) => c === 201), codes[10]], [true, 429]);
  });
});

describe('rotation', () => {
  it('requested in Odito -> announced by the heartbeat -> new key; the old one works until the new one does', async () => {
    const { paired, auth } = await pair();
    await signedRequest(await load(), { path: '/wp-json/odito/v1/status' }); // confirms the first key
    assert.equal((await raw()).signing_key_id, paired.signingKeyId);
    assert.equal((await call('POST', '/heartbeat', { headers: auth, body: {} })).body.data, undefined);

    assert.equal((await call('POST', '/rotate-key', { body: { projectId: String(projectId) } })).status, 202);
    assert.deepEqual((await call('POST', '/heartbeat', { headers: auth, body: {} })).body.data, { rotateSigningKey: true });
    const { body: { data: next } } = await call('POST', '/signing-key', { headers: auth, body: { siteUrl: 'https://example.com' } });
    assert.equal((await raw()).wp_user_id, 7, 'the administrator on record stays');
    assert.equal((await call('POST', '/heartbeat', { headers: auth, body: {} })).body.data, undefined, 'asked once');

    const keys = await loadKeys((await load())._id);
    assert.deepEqual(keys.map((k) => [k.keyId, k.pending]), [[next.keyId, true], [paired.signingKeyId, false]]);
    await signedRequest(await load(), { path: '/wp-json/odito/v1/status' });
    assert.deepEqual((await loadKeys((await load())._id)).map((k) => [k.keyId, k.key, k.pending]), [[next.keyId, next.key, false]], 'the old key is gone');
  });

  it('confirming an outdated key changes nothing; a lost key is dropped only after 10 minutes', async () => {
    const { paired } = await pair();
    const { _id } = await load();
    assert.equal(await confirmPendingKey(_id, 'k_other'), false);
    await discardLostPendingKey(_id, paired.signingKeyId);
    assert.equal((await loadKeys(_id)).length, 1, 'too recent');
    await discardLostPendingKey(_id, paired.signingKeyId, new Date(Date.now() + 11 * 60_000));
    assert.equal((await loadKeys(_id)).length, 0);
    assert.ok((await raw()).signing_rotate_requested_at, 'and a new one is requested');
  });

  it('only the project\'s owner may rotate or disconnect', async () => {
    await pair();
    user = STRANGER;
    assert.equal((await call('POST', '/rotate-key', { body: { projectId: String(projectId) } })).status, 403);
    assert.equal((await call('DELETE', `/connection?projectId=${projectId}`)).status, 403);
    const row = await raw();
    assert.deepEqual([row.status, row.signing_rotate_requested_at], ['active', null]);
  });
});

describe('revocation', () => {
  it('disables both credentials and tells the site with one last signed request', async () => {
    const { auth, paired } = await pair();
    const res = await call('DELETE', `/connection?projectId=${projectId}`);
    assert.deepEqual([res.status, res.body.data], [200, { revoked: true, siteNotified: true }]);
    assert.deepEqual([sent.length, sent[0].method, sent[0].url, sent[0].headers['X-Odito-Key-Id']], [1, 'POST', 'https://www.example.com/wp-json/odito/v1/disconnect', paired.signingKeyId]);
    const row = await raw();
    assert.deepEqual([row.status, row.signing_key, row.pending_signing_key], ['revoked', null, null]);
    assert.equal((await call('POST', '/heartbeat', { headers: auth, body: {} })).status, 401);
    assert.equal((await call('POST', '/signing-key', { headers: auth, body: { siteUrl: 'https://example.com', wpUserId: 7 } })).status, 401);
    assert.equal(await signedRequest({ ...row }, { path: '/wp-json/odito/v1/status' }), null, 'nothing can be signed any more');
    assert.deepEqual(await wordPressPluginService.revokePluginForProject(projectId), { revoked: false }, 'again: nothing to do');
  });

  it('the site cannot be reached: still revoked, and it says so', async () => {
    await pair();
    signedClientDeps.http = async () => { throw Object.assign(new Error('x'), { code: 'ECONNREFUSED' }); };
    assert.deepEqual(await wordPressPluginService.revokePluginForProject(projectId), { revoked: true, siteNotified: false });
    assert.equal((await raw()).status, 'revoked');
  });
});

describe('call log', () => {
  it('is stored with an expiry, and the report counts each site once by its latest result', async () => {
    await pair();
    const installation = await load();
    siteAnswer = (n) => (n === 1 ? { status: 200, headers: { 'x-odito-plugin': '2' }, data: {} } : { status: 403, headers: {}, data: '<html>' });
    await signedRequest(installation, { path: '/wp-json/odito/v1/status' });
    await signedRequest(installation, { path: '/wp-json/odito/v1/status' });
    const rows = await WordPressSignedCall.find({ projectId }).sort({ at: 1, _id: 1 }).lean();
    assert.deepEqual(rows.map((r) => [r.reason, r.reachedPlugin]), [['ok', true], ['blocked', false]]);
    const { last_push: last } = await raw();
    assert.deepEqual([last.ok, last.reason, last.httpStatus], [false, 'blocked', 403]);

    await WordPressSignedCall.deleteMany({ projectId: { $ne: projectId } });
    await WordPressSignedCall.create({ projectId: id(), installationId: id(), method: 'GET', route: '/x', ok: true, reason: 'ok' });
    await WordPressSignedCall.updateOne({ _id: rows[1]._id }, { $set: { at: new Date(Date.now() + 1000) } });
    const report = await summarizePushes(mongoose.connection.db, { now: new Date(Date.now() + 2000) });
    assert.deepEqual([report.sites, report.needPull, report.byLatestResult], [2, 1, { ok: 1, blocked: 1 }]);
    assert.deepEqual(report.problemSites.map((s) => s.projectId), [String(projectId)]);

    await WordPressSignedCall.init();
    const ttl = (await WordPressSignedCall.collection.indexes()).find((i) => i.name === 'signed_calls_ttl');
    assert.equal(ttl.expireAfterSeconds, 30 * 86400);
  });
});
