import '../../../testing/testDbGuard.js'; // refuses odito_dev / remote MongoDB in tests (must stay first)
import { describe, test, before, after, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import mongoose from 'mongoose';
import wordPressService, { WordPressConnectionError } from './wordPressService.js';
import wordPressPluginService from './wordPressPluginService.js';
import bridgeService from './oditoSeoBridgeService.js';
import { fixDeps } from './pluginFixService.js';
import WordPressConnection from '../model/WordPressConnection.js';
import WordPressPluginInstallation from '../model/WordPressPluginInstallation.js';
import WordPressSignedCall from '../model/WordPressSignedCall.js';
import { newPendingKey } from '../signing/signingKeys.js';
import { resetSignedCallLimits } from '../signing/signedClient.js';
import { classifyWriteError } from '../ledger/fixLedger.js';
import { toWriterError } from '../../agent/tools/writers/common.js';
import { buildToolContext } from '../../agent/tools/context.js';
import { createChangeService } from '../../agent/service/changeService.js';
import { siteCall } from '../../agent/tools/writers/common.js';
import { precheck } from '../../agent/costControls.js';
import { loadSiteConnections } from '../../weekly_tasks/service/sitePlatform.js';
import { LoggerUtil } from '../../../utils/LoggerUtil.js';

// Which connection a project's requests really use: real queries on a throwaway database, real HTTP to a local fake site.
const DB_NAME = `odito_test_wptransport_${crypto.randomBytes(4).toString('hex')}`;
const oid = () => new mongoose.Types.ObjectId();
let up = false; let server; let site; let seen; let plugin; let password; let projectId;
const saved = { hosts: process.env.WORDPRESS_ALLOW_PRIVATE_HOSTS, flag: process.env.WORDPRESS_SIGNED_PUSH_ENABLED };

before(async () => {
  process.env.WORDPRESS_CREDENTIAL_ENCRYPTION_KEY ||= 'a'.repeat(64);
  process.env.WORDPRESS_ALLOW_PRIVATE_HOSTS = 'true';
  try { await mongoose.connect(process.env.MONGO_URI || 'mongodb://127.0.0.1:27017', { dbName: DB_NAME, serverSelectionTimeoutMS: 1500 }); up = true; } catch (e) { if (e.code === 'TEST_DB_REFUSED') throw e; return; }
  server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const via = req.headers['x-odito-signature'] ? 'plugin' : req.headers.authorization ? 'password' : 'none';
      const call = { via, method: req.method, path: req.url, keyId: req.headers['x-odito-key-id'], headers: req.headers, body: Buffer.concat(chunks) };
      seen.push(call);
      const answer = (via === 'plugin' ? plugin : password)(call);
      if (answer === 'hang') return; // the test's timeout ends it
      if (answer === 'drop') { req.socket.destroy(); return; }
      res.writeHead(answer.status, { 'Content-Type': answer.type || 'application/json', ...(answer.marker === false || via !== 'plugin' ? {} : { 'X-Odito-Plugin': '2.0.0' }) });
      res.end(typeof answer.data === 'string' ? answer.data : JSON.stringify(answer.data ?? {}));
    });
  });
  await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
  site = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  for (const [k, v] of [['WORDPRESS_ALLOW_PRIVATE_HOSTS', saved.hosts], ['WORDPRESS_SIGNED_PUSH_ENABLED', saved.flag]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  server?.closeAllConnections(); server?.close();
  if (up) { await Promise.all(Object.values(mongoose.models).map((m) => m.init().catch(() => {}))); await mongoose.connection.dropDatabase().catch(() => {}); }
  await mongoose.disconnect().catch(() => {});
});
beforeEach(() => {
  delete process.env.WORDPRESS_SIGNED_PUSH_ENABLED; // on by default
  seen = []; projectId = oid(); resetSignedCallLimits();
  plugin = () => ({ status: 200, data: { from: 'plugin' } });
  password = () => ({ status: 200, data: { from: 'password' } });
  for (const m of ['service', 'debug', 'warn', 'info', 'security']) mock.method(LoggerUtil, m, () => {});
});
afterEach(() => mock.restoreAll());
const it = (name, fn) => test(name, async (t) => (up ? fn(t) : t.skip('no local MongoDB')));

const addPlugin = async (over = {}, { key = true } = {}) => WordPressPluginInstallation.create({
  project_id: projectId, site_url: site, plugin_id: crypto.randomUUID(), credential_hash: 'x', status: 'active', plugin_version: '2.0.0',
  connected_by_user_id: oid(), connected_at: new Date(), connection_ref_id: oid(), ...(key ? newPendingKey().fields : {}), ...over,
});
const addPassword = async (over = {}) => WordPressConnection.create({ project_id: projectId, site_url: site, username: 'admin', application_password: 'abcd efgh', user_id: oid(), status: 'connected', ...over });
const connect = () => wordPressService.getHydratedConnectionOrThrow(projectId);
const via = () => seen.map((c) => c.via);
const caught = async (p) => { try { await p; } catch (e) { return e; } return assert.fail('expected an error'); };
const read = (c, options = {}) => wordPressService.wpRequest(c, { path: '/wp-json/wp/v2/pages/1', ...options });
const write = (c, options = {}) => wordPressService.wpRequest(c, { method: 'POST', path: '/wp-json/wp/v2/pages/1', data: { title: 'New' }, ...options });
const blocked = () => ({ status: 403, marker: false, type: 'text/html', data: '<html>Blocked by firewall</html>' });
const refusal = (code, status = 401, data = {}) => () => ({ status, data: { code, message: 'no', data: { status, ...data } } });

describe('which connection is used', () => {
  it('plugin only: signed requests, no password anywhere', async () => {
    const row = await addPlugin();
    const c = await connect();
    assert.deepEqual((await read(c)).data, { from: 'plugin' });
    assert.deepEqual((await write(c)).data, { from: 'plugin' });
    assert.deepEqual(via(), ['plugin', 'plugin']);
    assert.ok(seen.every((s) => !s.headers.authorization));
    assert.equal(seen[1].body.toString(), '{"title":"New"}');
    assert.deepEqual([String(c._id), c.site_url, c.status], [String(row.connection_ref_id), site, 'connected']);
    const s = await wordPressService.getConnectionStatus(projectId);
    assert.deepEqual([s.connected, s.method, s.applicationPassword], [true, 'plugin', { saved: false }]);
  });

  it('password only: exactly as before', async () => {
    const saved = await addPassword();
    const c = await connect();
    assert.equal(String(c._id), String(saved._id));
    await read(c); await write(c);
    assert.deepEqual(via(), ['password', 'password']);
    assert.equal((await wordPressService.getConnectionStatus(projectId)).method, 'application_password');
  });

  it('both: the plugin goes first, also when the password no longer works', async () => {
    await addPlugin(); await addPassword({ status: 'verification_failed' });
    await write(await connect());
    assert.deepEqual(via(), ['plugin']);
  });

  it('a plugin that may not apply fixes: the password is used; without one NOT_CONNECTED says what to do', async () => {
    await addPlugin({ plugin_version: '1.4.0' }, { key: false });
    const e = await caught(connect());
    assert.deepEqual([e.code, e.statusCode], ['NOT_CONNECTED', 404]);
    assert.match(e.message, /Allow Odito to apply fixes/);
    await addPassword();
    await write(await connect());
    assert.deepEqual(via(), ['password']);
  });

  it('switched off, or a revoked plugin: only the password counts', async () => {
    await addPlugin(); await addPassword();
    process.env.WORDPRESS_SIGNED_PUSH_ENABLED = 'false';
    await write(await connect());
    delete process.env.WORDPRESS_SIGNED_PUSH_ENABLED;
    await WordPressPluginInstallation.updateOne({ project_id: projectId }, { $set: { status: 'revoked' } });
    await write(await connect());
    assert.deepEqual(via(), ['password', 'password']);
  });

  it('a password saved for another site is never the fallback', async () => {
    await addPlugin(); await addPassword({ site_url: 'https://other.example' });
    plugin = blocked;
    assert.equal((await caught(write(await connect()))).code, 'SITE_BLOCKING_ODITO');
    assert.deepEqual(via(), ['plugin']);
  });
});

describe('when the signed request does not work', () => {
  it('blocked, no password: clear words with steps, a definite "nothing changed", logged with the reason', async () => {
    await addPlugin();
    plugin = blocked;
    const e = await caught(write(await connect()));
    assert.ok(e instanceof WordPressConnectionError);
    assert.equal(e.code, 'SITE_BLOCKING_ODITO');
    assert.match(e.message, /^Your site is blocking Odito/);
    assert.ok(e.help.steps.some((s) => s.includes(`${site}/wp-json/odito/v1/`)));
    assert.equal(classifyWriteError(e), 'definite');
    assert.equal(toWriterError(e).kind, 'refused');
    const s = await wordPressService.getConnectionStatus(projectId);
    assert.deepEqual([s.problem.code, s.problem.reason], ['SITE_BLOCKING_ODITO', 'blocked']);
    assert.equal(await WordPressSignedCall.countDocuments({ projectId, reason: 'blocked' }), 1);
  });

  it('blocked, with a password: used for that write, for the rest of the work, and first for the next few minutes', async () => {
    await addPlugin(); await addPassword();
    plugin = blocked;
    const c = await connect();
    assert.deepEqual((await write(c)).data, { from: 'password' });
    await write(c);
    await write(await connect());
    assert.deepEqual(via(), ['plugin', 'password', 'password', 'password']);
  });

  it('a write without a clear answer is sent once, never again by any route', async () => {
    await addPlugin(); await addPassword();
    for (const [answer, code] of [[() => 'hang', 'TIMEOUT'], [() => 'drop', 'WRITE_FAILED'], [() => ({ status: 502, marker: false, data: '' }), 'WRITE_FAILED'], [() => ({ status: 200, marker: false, type: 'text/html', data: '<html>ok</html>' }), 'WRITE_FAILED'], [refusal('odito_nonce_reused'), 'WRITE_FAILED']]) {
      seen = []; plugin = answer;
      const e = await caught(write(await connect(), { timeout: 300 }));
      assert.equal(e.code, code);
      assert.equal(classifyWriteError(e), 'ambiguous', code);
      assert.equal(toWriterError(e).kind, 'uncertain', code);
      assert.deepEqual(via(), ['plugin'], code);
    }
  });

  it('a read may be repeated with the password', async () => {
    await addPlugin(); await addPassword();
    plugin = () => 'hang';
    assert.deepEqual((await read(await connect(), { timeout: 300 })).data, { from: 'password' });
  });

  it('wrong clock: says so, with how far off it is', async () => {
    await addPlugin();
    plugin = refusal('odito_timestamp_invalid', 401, { server_time: Math.floor(Date.now() / 1000) + 3 * 3600 });
    const e = await caught(write(await connect()));
    assert.equal(e.code, 'SITE_CLOCK_WRONG');
    assert.match(e.message, /^Your site's clock is wrong: it is 3 hours ahead/);
    assert.equal((await wordPressService.getConnectionStatus(projectId)).problem.title, "Your site's clock is wrong");
  });

  it('key unknown, administrator gone, or disconnected in WordPress: an administrator must allow it again', async () => {
    await addPlugin();
    for (const code of ['odito_unknown_key', 'odito_reconnect_required', 'odito_unknown_plugin']) {
      plugin = refusal(code, code === 'odito_reconnect_required' ? 403 : 401);
      const e = await caught(write(await connect()));
      assert.equal(e.code, 'RECONNECT_REQUIRED', code);
      assert.doesNotMatch(e.message, /password/i);
    }
  });

  it("WordPress's own answers are classified as before; a route Odito may not use never falls back", async () => {
    await addPlugin(); await addPassword();
    plugin = refusal('rest_forbidden', 403);
    assert.equal((await caught(write(await connect()))).code, 'PERMISSION_DENIED');
    plugin = refusal('odito_conflict', 409, { reason: 'expected_mismatch' });
    assert.equal((await caught(bridgeService.writeSeoField(await connect(), 1, 'title', 'x'))).code, 'CONFLICT');
    plugin = refusal('odito_route_not_allowed', 403);
    assert.equal((await caught(write(await connect()))).code, 'PLUGIN_REFUSED');
    assert.deepEqual(via(), ['plugin', 'plugin', 'plugin']);
  });

  it('a new key that never arrived: the previous one still works, in one write', async () => {
    const old = newPendingKey();
    await addPlugin({ signing_key: old.fields.pending_signing_key, signing_key_id: old.keyId });
    plugin = (c) => (c.keyId === old.keyId ? { status: 200, data: { ok: 1 } } : refusal('odito_unknown_key')());
    assert.equal((await write(await connect())).status, 200);
    assert.equal(seen.length, 2);
  });
});

describe('everything around it', () => {
  it('an image upload: exact bytes and headers through the plugin; through the password when blocked', async () => {
    const buffer = crypto.randomBytes(5000);
    const upload = async () => wordPressService.uploadMedia(await connect(), { buffer, filename: 'photo.webp', mimeType: 'image/webp', altText: 'A dog' });
    await addPlugin();
    plugin = () => ({ status: 201, data: { id: 9, source_url: `${site}/photo.webp` } });
    password = plugin;
    await upload();
    assert.ok(seen[0].body.equals(buffer));
    assert.deepEqual([seen[0].headers['content-type'], seen[0].headers['content-disposition']], ['image/webp', 'attachment; filename="photo.webp"']);
    await addPassword(); seen = []; plugin = blocked;
    await upload();
    assert.equal(via()[0], 'plugin');
    assert.ok(via().slice(1).every((v) => v === 'password'));
    assert.ok(seen[1].body.equals(buffer));
  });

  it('the plugin\'s version and SEO plugin are remembered from its status answer', async () => {
    await addPlugin();
    plugin = () => ({ status: 200, data: { bridge_version: '1.13.0', provider: 'yoast', providers: ['yoast'], supports: {} } });
    const c = await connect();
    assert.equal((await bridgeService.getBridgeStatus(c)).bridgeVersion, '1.13.0');
    assert.equal(c.detected_seo_provider, 'yoast');
    const row = await WordPressPluginInstallation.findOne({ project_id: projectId }).lean();
    assert.deepEqual([row.fix_engine_version, row.seo_provider], ['1.13.0', 'yoast']);
    assert.equal((await wordPressService.verifyWordPressConnection(projectId)).method, 'plugin');
    assert.deepEqual((({ available, allowed }) => ({ available, allowed }))((await wordPressPluginService.getPluginStatus(projectId)).fixes), { available: true, allowed: true });
  });

  it('with both saved, "check connection" on the plugin asks the plugin, and a refusal is kept as the problem to show', async () => {
    await addPlugin(); await addPassword();
    assert.equal((await wordPressService.checkPluginConnection(projectId)).method, 'plugin');
    assert.deepEqual(via(), ['plugin']);
    plugin = blocked;
    assert.equal((await caught(wordPressService.checkPluginConnection(projectId))).code, 'SITE_BLOCKING_ODITO');
    const { fixes } = await wordPressPluginService.getPluginStatus(projectId);
    assert.deepEqual([fixes.available, fixes.allowed, fixes.problem.title, fixes.problem.steps.length > 0], [true, true, 'Your site is blocking Odito', true]);
  });

  it('removing the password keeps the plugin and the history id; "disconnect" without a password ends the plugin', async () => {
    await addPlugin({ connection_ref_id: null });
    const { _id } = await addPassword();
    assert.deepEqual(await wordPressService.disconnectWordPress(projectId), { deleted: true, pluginRevoked: false });
    assert.equal(String((await connect())._id), String(_id));
    assert.deepEqual(await wordPressService.disconnectWordPress(projectId), { deleted: true, pluginRevoked: true });
    const row = await WordPressPluginInstallation.findOne({ project_id: projectId }).select('+signing_key +pending_signing_key').lean();
    assert.deepEqual([row.status, row.signing_key, row.pending_signing_key], ['revoked', null, null]);
    assert.equal((await caught(connect())).code, 'NOT_CONNECTED');
  });

  it('pairing keeps the id of the earlier connection, and pairing again keeps it too', async () => {
    const owner = oid();
    await mongoose.connection.db.collection('seoprojects').insertOne({ _id: projectId, user_id: owner, project_name: 'X', main_url: 'https://example.com' });
    const { _id } = await addPassword({ site_url: 'https://example.com' });
    const pair = async () => {
      const { token } = await wordPressPluginService.generatePairingToken({ projectId, userId: owner });
      await wordPressPluginService.pairPlugin({ token, siteUrl: 'https://example.com', wordpressVersion: '6.8', pluginVersion: '2.0.0', wpUserId: 7 });
      return String((await WordPressPluginInstallation.findOne({ project_id: projectId })).connection_ref_id);
    };
    assert.equal(await pair(), String(_id));
    await WordPressConnection.deleteOne({ _id });
    assert.equal(await pair(), String(_id));
  });

  it('the agent, the weekly tasks and "Fix with AI" all see the plugin as a connection', async () => {
    await addPlugin();
    plugin = () => ({ status: 200, data: { bridge_version: '1.13.0', provider: 'none', providers: [], supports: {} } });
    const user = { _id: oid() };
    const project = { _id: projectId, user_id: user._id, main_url: site };
    const ctx = await buildToolContext({ project, user });
    assert.deepEqual([ctx.connections.wordpress.connected, ctx.connections.wordpress.bridgeInstalled, ctx.connections.wordpress.bridgeVersion], [true, true, '1.13.0']);
    assert.equal(precheck({ writes: true }, ctx), null);
    const weekly = await loadSiteConnections(projectId, { mainUrl: site });
    assert.deepEqual(weekly.wordpress, { connected: true, connectionId: String((await connect())._id) });
    assert.equal((await fixDeps.loadConnection(projectId)).status, 'connected');

    plugin = blocked;
    const stop = precheck({ writes: true }, await buildToolContext({ project, user }));
    assert.equal(stop.code, 'SITE_BLOCKING_ODITO');
    assert.match(stop.summary, /Your site is blocking Odito[\s\S]*1\. Open the settings of your firewall/);
    assert.ok(stop.summary.split('\n').length <= 5);
  });

  it('an approved change: how it was sent is stored, a block says so, an unclear answer waits for a check', async () => {
    await addPlugin();
    let stored = 'old';
    const status = { status: 200, data: { bridge_version: '1.13.0', provider: 'none', providers: [], supports: {} } };
    let onWrite = (c) => { stored = JSON.parse(c.body).v; return { status: 200, data: {} }; };
    plugin = (c) => (c.path.endsWith('/status') ? status : onWrite(c));
    const put = (s, _t, v) => siteCall(() => wordPressService.wpRequest(s.connection, { method: 'PUT', path: '/wp-json/odito/v1/seo/1', data: { v } }));
    const writer = { tool: 'meta_title', resolveTarget: async (_s, raw) => ({ type: 'post', id: 1, url: raw.url, field: 'title' }), validate() {}, readLive: async () => stored, write: put, restore: put };
    const svc = createChangeService({ writers: { meta_title: writer }, holder: 'test', log: { info() {}, warn() {} } });
    const userId = oid();
    const run = async (url, after) => {
      const { change } = await svc.propose({ projectId, tool: 'meta_title', target: { url: site + url }, after, proposedBy: { kind: 'test' } });
      await svc.approve({ projectId, changeId: change._id, userId });
      return svc.execute({ projectId, changeId: change._id, userId });
    };
    const done = await run('/a', 'new');
    assert.deepEqual([done.status, done.delivery.transport], ['verified', 'plugin']);
    onWrite = blocked;
    const failed = await run('/b', 'newer');
    assert.deepEqual([failed.status, failed.writeState, failed.error.code], ['failed', 'not_written', 'SITE_BLOCKING_ODITO']);
    assert.match(failed.error.message, /blocking Odito/);
    onWrite = () => 'drop';
    seen = [];
    assert.equal((await run('/c', 'newest')).status, 'apply_uncertain');
    assert.equal(seen.filter((c) => c.method === 'PUT').length, 1);
    await addPassword(); onWrite = blocked; password = (c) => (c.method === 'PUT' ? (stored = JSON.parse(c.body).v, { status: 200, data: {} }) : status);
    const other = await run('/d', 'last');
    assert.deepEqual([other.status, other.delivery.transport], ['verified', 'application_password']);
  });

  it('the settings page gets the state of the plugin\'s permission', async () => {
    await addPlugin({ plugin_version: '1.4.0' }, { key: false });
    assert.deepEqual((({ allowed, needsUpdate }) => ({ allowed, needsUpdate }))((await wordPressPluginService.getPluginStatus(projectId)).fixes), { allowed: false, needsUpdate: true });
    await WordPressPluginInstallation.deleteMany({ project_id: projectId });
    await addPlugin({ last_push: { at: new Date(), ok: false, reason: 'rest_disabled' } });
    const { fixes } = await wordPressPluginService.getPluginStatus(projectId);
    assert.deepEqual([fixes.allowed, fixes.needsUpdate, fixes.problem.code], [true, false, 'SITE_BLOCKING_ODITO']);
    assert.ok(fixes.problem.steps.length >= 3);
  });
});
