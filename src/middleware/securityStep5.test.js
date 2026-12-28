// Security hardening step 5: Turnstile CAPTCHA check, security event log (secret stripping, what gets recorded), CSP reports.
// No database and no network: Cloudflare is a fake fetch, the log's database write is checked by recording what reaches it.
import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';

process.env.JWT_SECRET ||= 'a'.repeat(64);
const { requireTurnstile, TURNSTILE_HEADER } = await import('./turnstile.js');
const { sanitizeDetails, securityEventRecorder, ACCOUNT_EVENTS } = await import('../services/security/securityEvents.js');
const { normalizeCspReports } = await import('./cspReport.js');
const { PUBLIC_API } = await import('./publicApi.js');

function run(middleware, { headers = {}, body = {}, ip = '203.0.113.9' } = {}) {
  return new Promise((resolve) => {
    const req = { get: (h) => headers[h.toLowerCase()], body, ip, method: 'POST', path: '/x' };
    const res = { statusCode: 200, status(c) { this.statusCode = c; return this; }, json(b) { resolve({ status: this.statusCode, body: b, next: false }); } };
    middleware(req, res, () => resolve({ status: 200, next: true }));
  });
}
const withEnv = async (env, fn) => {
  const saved = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
  Object.entries(env).forEach(([k, v]) => (v == null ? delete process.env[k] : (process.env[k] = v)));
  try { return await fn(); } finally { Object.entries(saved).forEach(([k, v]) => (v == null ? delete process.env[k] : (process.env[k] = v))); }
};
const fakeCloudflare = (reply, calls = []) => async (url, init) => {
  calls.push({ url, body: JSON.parse(init.body) });
  if (reply instanceof Error) throw reply;
  return { ok: true, json: async () => reply };
};

test('turnstile: without a secret, production refuses and development lets through', async () => {
  await withEnv({ TURNSTILE_SECRET_KEY: null, NODE_ENV: 'production' }, async () => {
    const r = await run(requireTurnstile('register'));
    assert.equal(r.status, 503);
    assert.equal(r.body.code, 'CAPTCHA_NOT_CONFIGURED');
  });
  await withEnv({ TURNSTILE_SECRET_KEY: null, NODE_ENV: 'development' }, async () => {
    assert.equal((await run(requireTurnstile('register'))).next, true);
  });
});

test('turnstile: no token, an oversized token, a failed or unreachable check are refused; a good token passes', async () => {
  await withEnv({ TURNSTILE_SECRET_KEY: 'test-secret', NODE_ENV: 'production' }, async () => {
    const calls = [];
    const pass = requireTurnstile('register', { fetchImpl: fakeCloudflare({ success: true }, calls) });
    assert.equal((await run(pass)).body.code, 'CAPTCHA_REQUIRED');
    assert.equal((await run(pass, { headers: { [TURNSTILE_HEADER]: 'x'.repeat(2049) } })).body.code, 'CAPTCHA_REQUIRED');
    assert.equal(calls.length, 0, 'no Cloudflare call without a usable token');

    assert.equal((await run(pass, { headers: { [TURNSTILE_HEADER]: 'tok' } })).next, true);
    assert.equal(calls[0].url, 'https://challenges.cloudflare.com/turnstile/v0/siteverify');
    assert.deepEqual([calls[0].body.secret, calls[0].body.response, calls[0].body.remoteip], ['test-secret', 'tok', '203.0.113.9']);
    assert.match(calls[0].body.idempotency_key, /^[0-9a-f-]{36}$/);

    const fail = requireTurnstile('register', { fetchImpl: fakeCloudflare({ success: false, 'error-codes': ['invalid-input-response'] }) });
    const failed = await run(fail, { headers: { [TURNSTILE_HEADER]: 'tok' } });
    assert.deepEqual([failed.status, failed.body.code], [403, 'CAPTCHA_FAILED']);

    const down = requireTurnstile('register', { fetchImpl: fakeCloudflare(new Error('ECONNRESET')) });
    const unreachable = await run(down, { headers: { [TURNSTILE_HEADER]: 'tok' } });
    assert.deepEqual([unreachable.status, unreachable.body.code], [503, 'CAPTCHA_UNAVAILABLE']);
  });
});

test('security log never keeps passwords, tokens, codes, keys or cookies', () => {
  const out = sanitizeDetails({
    reason: 'invalid', password: 'p', newPassword: 'p', currentPassword: 'p', token: 't', refreshToken: 't', otp: '123456',
    pluginSecret: 's', authorization: 'Bearer x', cookie: 'c', apiKey: 'k', key: 'k', deletionToken: 't', signature: 's',
    nested: { resetToken: 't', ok: 1, deeper: { password: 'p', fine: 'yes' } }, list: [{ token: 't', n: 2 }], long: 'x'.repeat(1000),
  });
  assert.deepEqual(Object.keys(out).sort(), ['list', 'long', 'nested', 'reason']);
  assert.deepEqual(out.nested, { ok: 1, deeper: { fine: 'yes' } });
  assert.deepEqual(out.list, [{ n: 2 }]);
  assert.ok(out.long.length < 400);
  assert.doesNotMatch(JSON.stringify(out), /"p"|"t"|123456|Bearer/);
});

// Needs a throwaway database: SECURITY_LOG_TEST_MONGO_URI=mongodb://127.0.0.1:<port>/odito_test_<anything>. Skipped otherwise.
const LOG_DB = process.env.SECURITY_LOG_TEST_MONGO_URI || '';
test('the recorder writes the listed account routes, admin changes and refused CAPTCHAs, without secrets', { skip: !/\/odito_test_[A-Za-z0-9_]+$/.test(LOG_DB) && 'set SECURITY_LOG_TEST_MONGO_URI to an odito_test_* database' }, async () => {
  const events = ACCOUNT_EVENTS.map(([m, p, e]) => `${m} ${p} ${e}`);
  for (const must of ['POST /auth/login login', 'POST /auth/reset-password password_reset', 'POST /auth/change-password password_changed', 'DELETE /auth/account account_deleted']) {
    assert.ok(events.includes(must), must);
  }
  const mongoose = (await import('mongoose')).default;
  await mongoose.connect(LOG_DB);
  const col = mongoose.connection.db.collection('securityevents');
  await col.deleteMany({});
  try {
    const app = express();
    app.use(express.json());
    app.use('/api', securityEventRecorder);
    app.post('/api/auth/login', (req, res) => res.status(401).json({}));
    app.post('/api/admin-thing/:id', (req, res, next) => { req.adminAction = true; next(); }, (req, res) => res.json({}));
    app.get('/api/auth/login', (req, res) => res.json({}));
    app.post('/api/other', (req, res) => res.json({}));
    await withEnv({ TURNSTILE_SECRET_KEY: 'test-secret' }, async () => {
      app.post('/api/auth/register', requireTurnstile('register', { fetchImpl: fakeCloudflare({ success: false }) }), (req, res) => res.json({}));
      const server = await new Promise((r) => { const s = app.listen(0, () => r(s)); });
      const base = `http://127.0.0.1:${server.address().port}`;
      const send = (method, path, body, headers = {}) => fetch(base + path, { method, headers: { 'content-type': 'application/json', ...headers }, body: body && JSON.stringify(body) });
      await send('POST', '/api/auth/login', { email: ' A@Example.com ', password: 'hunter2-secret' });
      await send('POST', '/api/admin-thing/42', { credits: 5, password: 'hunter2-secret', note: 'top-up' });
      await send('GET', '/api/auth/login');
      await send('POST', '/api/other', { password: 'hunter2-secret' });
      await send('POST', '/api/auth/register', { email: 'b@example.com', password: 'hunter2-secret' }, { [TURNSTILE_HEADER]: 'tok' });
      server.close();
    });
    let rows = [];
    for (let i = 0; i < 50 && rows.length < 4; i++) { await new Promise((r) => setTimeout(r, 50)); rows = await col.find({}).sort({ at: 1 }).toArray(); }
    const summary = rows.map((r) => [r.event, r.outcome, r.status ?? null, r.email ?? null, r.path]);
    assert.deepEqual(summary.sort(), [
      ['account_registered', 'failure', 403, 'b@example.com', '/api/auth/register'],
      ['admin_action', 'success', 200, null, '/api/admin-thing/42'],
      ['captcha_failed', 'failure', 403, null, '/api/auth/register'],
      ['login', 'failure', 401, 'a@example.com', '/api/auth/login'],
    ]);
    assert.deepEqual(rows.find((r) => r.event === 'admin_action').details, { body: { credits: 5, note: 'top-up' } });
    assert.doesNotMatch(JSON.stringify(rows), /hunter2/);
    const ttl = (await col.indexes()).find((x) => x.name === 'idx_securityevents_ttl');
    assert.equal(ttl?.expireAfterSeconds, 365 * 24 * 60 * 60);
  } finally {
    await col.deleteMany({});
    await mongoose.disconnect();
  }
});

test('CSP reports: both browser formats are read, and the address is public', () => {
  assert.deepEqual(normalizeCspReports({ 'csp-report': { 'effective-directive': 'script-src-elem', 'blocked-uri': 'https://evil.example/x.js', 'document-uri': 'https://app.example/login?x=1' } }),
    [{ directive: 'script-src-elem', blocked: 'evil.example', page: '/login' }]);
  assert.deepEqual(normalizeCspReports([{ type: 'csp-violation', body: { effectiveDirective: 'img-src', blockedURL: 'inline', documentURL: 'https://app.example/' } }, { type: 'deprecation', body: {} }]),
    [{ directive: 'img-src', blocked: 'inline', page: '/' }]);
  assert.deepEqual(normalizeCspReports('junk'), []);
  assert.ok(PUBLIC_API.some(([m, p]) => m === 'POST' && p === '/security/csp-report'));
});
