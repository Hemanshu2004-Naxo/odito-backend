import '../testing/testDbGuard.js'; // refuses odito_dev / remote MongoDB in tests (must stay first)
import { describe, test, before } from 'node:test';
import assert from 'node:assert/strict';
import jwt from 'jsonwebtoken';

/**
 * Security step 6: the web login lives in an HttpOnly cookie.
 * Pure tests (no database): cookie options, token extraction order, the CSRF origin rule,
 * and the auth middleware paths that answer before any user lookup.
 */

process.env.JWT_SECRET = process.env.JWT_SECRET || 'step6-test-secret';
process.env.CORS_ORIGIN = 'http://localhost:3000';

let cookieLib;
let auth;
let controller;

before(async () => {
  cookieLib = await import('../modules/user/service/authCookie.js');
  auth = (await import('../modules/user/middleware/auth.js')).default;
  controller = await import('../modules/user/controller/authController.js');
});

function fakeRes() {
  return {
    statusCode: 200,
    body: null,
    cookies: [],
    cleared: [],
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
    cookie(name, value, options) { this.cookies.push({ name, value, options }); return this; },
    clearCookie(name, options) { this.cleared.push({ name, options }); return this; },
  };
}

const signWeb = (payload = { id: '507f1f77bcf86cd799439011', tokenVersion: 0 }, expiresIn = '1d') =>
  jwt.sign(payload, process.env.JWT_SECRET, { expiresIn });

describe('session cookie options', () => {
  test('HttpOnly, Lax, path /, lifetime follows the token', () => {
    const res = fakeRes();
    cookieLib.setAuthCookie(res, signWeb(undefined, '2h'));
    const [c] = res.cookies;
    assert.equal(c.name, 'odito_session');
    assert.equal(c.options.httpOnly, true);
    assert.equal(c.options.sameSite, 'lax');
    assert.equal(c.options.path, '/');
    assert.ok(c.options.maxAge > 7_100_000 && c.options.maxAge <= 7_200_000, `maxAge ${c.options.maxAge}`);
  });

  test('Secure in production, and forced with SameSite=None', () => {
    const saved = { env: process.env.NODE_ENV, ss: process.env.AUTH_COOKIE_SAMESITE };
    try {
      process.env.NODE_ENV = 'production';
      let res = fakeRes();
      cookieLib.setAuthCookie(res, signWeb());
      assert.equal(res.cookies[0].options.secure, true);

      process.env.NODE_ENV = 'development';
      process.env.AUTH_COOKIE_SAMESITE = 'none';
      res = fakeRes();
      cookieLib.setAuthCookie(res, signWeb());
      assert.equal(res.cookies[0].options.secure, true);
      assert.equal(res.cookies[0].options.sameSite, 'none');
    } finally {
      process.env.NODE_ENV = saved.env;
      if (saved.ss === undefined) delete process.env.AUTH_COOKIE_SAMESITE; else process.env.AUTH_COOKIE_SAMESITE = saved.ss;
    }
  });
});

describe('token extraction', () => {
  test('Bearer header wins over the cookie', () => {
    const out = cookieLib.extractRequestToken({ headers: { authorization: 'Bearer AAA', cookie: 'odito_session=BBB' } });
    assert.deepEqual(out, { token: 'AAA', source: 'header' });
  });

  test('cookie is read among other cookies', () => {
    const out = cookieLib.extractRequestToken({ headers: { cookie: 'a=1; odito_session=BBB; z=2' } });
    assert.deepEqual(out, { token: 'BBB', source: 'cookie' });
  });

  test('nothing -> null', () => {
    assert.deepEqual(cookieLib.extractRequestToken({ headers: {} }), { token: null, source: null });
  });
});

describe('CSRF origin rule', () => {
  const check = (method, headers) => cookieLib.isCookieRequestFromAllowedOrigin({ method, headers });

  test('reads are always allowed', () => {
    assert.equal(check('GET', { origin: 'https://evil.example' }), true);
  });

  test('writes need our origin (Origin, else Referer)', () => {
    assert.equal(check('POST', { origin: 'http://localhost:3000' }), true);
    assert.equal(check('POST', { referer: 'http://localhost:3000/app/dashboard' }), true);
    assert.equal(check('POST', { origin: 'https://evil.example' }), false);
    assert.equal(check('DELETE', {}), false);
    assert.equal(check('POST', { origin: 'null' }), false);
  });

  test('same host as the API (reverse proxy) is allowed', () => {
    assert.equal(check('POST', { origin: 'https://oditoai.com', host: 'oditoai.com' }), true);
  });
});

describe('auth middleware with the cookie', () => {
  const run = (req) => new Promise((resolve) => {
    const res = fakeRes();
    const origJson = res.json.bind(res);
    res.json = (body) => { origJson(body); resolve({ res, next: false }); return res; };
    auth(req, res, () => resolve({ res, next: true }));
  });

  test('cookie write from another website is refused before any lookup', async () => {
    const { res, next } = await run({ method: 'POST', headers: { cookie: `odito_session=${signWeb()}`, origin: 'https://evil.example' } });
    assert.equal(next, false);
    assert.equal(res.statusCode, 403);
    assert.equal(res.body.code, 'CSRF_ORIGIN_REFUSED');
  });

  test('Bearer write from another website is not a CSRF case (no ambient credential)', async () => {
    const { res } = await run({ method: 'POST', headers: { authorization: 'Bearer not-a-jwt', origin: 'https://evil.example' } });
    assert.equal(res.statusCode, 401); // fails on the bad token, not on origin
    assert.notEqual(res.body.code, 'CSRF_ORIGIN_REFUSED');
  });

  test('a broken cookie answers 401 and removes the cookie', async () => {
    const { res } = await run({ method: 'GET', headers: { cookie: 'odito_session=garbage' } });
    assert.equal(res.statusCode, 401);
    assert.equal(res.cleared[0]?.name, 'odito_session');
  });

  test('an expired cookie answers 401 and removes the cookie', async () => {
    const expired = jwt.sign({ id: '507f1f77bcf86cd799439011', exp: Math.floor(Date.now() / 1000) - 60 }, process.env.JWT_SECRET);
    const { res } = await run({ method: 'GET', headers: { cookie: `odito_session=${expired}` } });
    assert.equal(res.statusCode, 401);
    assert.equal(res.cleared.length, 1);
  });
});

describe('session endpoints', () => {
  test('POST /auth/session sets the cookie from a web Bearer token', async () => {
    const token = signWeb();
    const res = fakeRes();
    await controller.createSessionController({ authSource: 'header', authToken: token }, res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.cookies[0].value, token);
  });

  test('POST /auth/session refuses a mobile access token', async () => {
    const res = fakeRes();
    await controller.createSessionController({ authSource: 'header', authToken: signWeb({ sub: 'x', type: 'access' }) }, res);
    assert.equal(res.statusCode, 400);
    assert.equal(res.cookies.length, 0);
  });

  test('POST /auth/session/clear removes the cookie', () => {
    const res = fakeRes();
    controller.clearSessionController({}, res);
    assert.equal(res.cleared[0].name, 'odito_session');
  });
});
