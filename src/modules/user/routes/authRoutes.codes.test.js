import '../../../testing/testDbGuard.js'; // refuses odito_dev / remote MongoDB in tests (must stay first)
import { openDatabase, closeDatabase, startServer, sentMails, blockedConnections } from '../../../testing/routeTestKit.js';
import { describe, test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';

// Real routes, limiters, validation, services and database. Emails are caught by the test kit, never sent.
let api;
const PASSWORD = 'first-password-1';
let n = 0;
const newEmail = () => `person${n += 1}@codes.test`;
const col = (name) => mongoose.connection.db.collection(name);
const post = async (path, body, headers) => {
  const res = await api.request('POST', `/api/auth${path}`, { body, headers });
  return { status: res.status, headers: res.headers, body: await res.json() };
};
const checkToken = async (token) => {
  const res = await api.request('GET', `/api/auth/validate-reset-token?token=${token}`);
  return { status: res.status, body: await res.json() };
};
const mailsTo = (email) => sentMails.filter((m) => [m.to].flat().join().includes(email));
/** The 6-digit code printed on its own in the newest email to this address. */
const codeFor = (email) => {
  const code = mailsTo(email).at(-1)?.html.match(/>(\d{6})</)?.[1];
  assert.ok(code, `a 6-digit code was emailed to ${email}`);
  return code;
};
const wrong = (code) => (code === '111111' ? '222222' : '111111');
const register = (email) => post('/register', { firstName: 'Pat', lastName: 'Test', email, password: PASSWORD, termsAccepted: true });
const endCooldown = (email) => col('otps').updateMany({ email }, { $set: { cooldownUntil: new Date(Date.now() - 1000) } });
const minutesLeft = (doc) => (doc.expiresAt - doc.createdAt) / 60000;

before(async () => {
  delete process.env.TURNSTILE_SECRET_KEY;
  await openDatabase();
  api = await startServer({ '/api/auth': (await import('./authRoutes.js')).default });
});
after(async () => {
  await api?.close();
  await closeDatabase();
  assert.deepEqual(blockedConnections, [], 'nothing tried to reach the internet');
});

describe('sign-up code', () => {
  test('sign-up emails a 6-digit code, keeps only its hash, and gives no login token', async () => {
    const email = newEmail();
    const res = await register(email);
    assert.equal(res.status, 201);
    assert.equal(res.body.data.token, null);
    assert.equal(res.body.data.user.isEmailVerified, false);
    assert.equal(mailsTo(email).length, 1);
    const code = codeFor(email);
    assert.ok(!JSON.stringify(res.body).includes(code), 'the answer does not contain the code');
    const saved = await col('otps').find({ email }).toArray();
    assert.equal(saved.length, 1);
    assert.equal(saved[0].purpose, 'EMAIL_VERIFICATION');
    assert.ok(!JSON.stringify(saved).includes(code), 'the database does not contain the code');
    assert.ok(Math.abs(minutesLeft(saved[0]) - 10) < 0.2, 'works for 10 minutes');
  });

  test('the right code confirms the email once; it cannot be used again', async () => {
    const email = newEmail();
    await register(email);
    const code = codeFor(email);
    const ok = await post('/verify-email-otp', { email: `  ${email.toUpperCase()} `, otp: code });
    assert.equal(ok.status, 200);
    assert.equal(ok.body.data.isEmailVerified, true);
    assert.equal((await col('users').findOne({ email })).isEmailVerified, true);
    const again = await post('/verify-email-otp', { email, otp: code });
    assert.equal(again.status, 400);
    assert.equal(again.body.message, 'Email is already verified');
    await col('users').updateOne({ email }, { $set: { isEmailVerified: false } });
    assert.equal((await post('/verify-email-otp', { email, otp: code })).body.code, 'OTP_NOT_FOUND');
  });

  test('five wrong codes lock the code, even for the right one', async () => {
    const email = newEmail();
    await register(email);
    const code = codeFor(email);
    for (let i = 0; i < 5; i += 1) {
      const res = await post('/verify-email-otp', { email, otp: wrong(code) });
      assert.deepEqual([res.status, res.body.code], [400, 'OTP_INVALID']);
    }
    const locked = await post('/verify-email-otp', { email, otp: code });
    assert.deepEqual([locked.status, locked.body.code], [400, 'OTP_MAX_ATTEMPTS']);
    assert.notEqual((await col('users').findOne({ email })).isEmailVerified, true);
  });

  test('an expired code is refused', async () => {
    const email = newEmail();
    await register(email);
    await col('otps').updateMany({ email }, { $set: { expiresAt: new Date(Date.now() - 1000) } });
    const res = await post('/verify-email-otp', { email, otp: codeFor(email) });
    assert.equal(res.status, 400);
    assert.match(res.body.code, /^OTP_(EXPIRED|NOT_FOUND)$/); // NOT_FOUND when MongoDB already removed the expired record
  });

  for (const path of ['/generate-email-otp', '/resend-verification']) {
    test(`${path}: refused for 60 seconds, then a new code replaces the old one`, async () => {
      const email = newEmail();
      await register(email);
      const first = codeFor(email);
      const early = await post(path, { email });
      assert.deepEqual([early.status, early.body.code], [400, 'OTP_COOLDOWN']);
      assert.match(early.body.message, /wait (5\d|60)s/);
      assert.equal(mailsTo(email).length, 1, 'no second email during the wait');

      await endCooldown(email);
      assert.equal((await post(path, { email })).status, 200);
      assert.equal(mailsTo(email).length, 2);
      const second = codeFor(email);
      if (second !== first) assert.equal((await post('/verify-email-otp', { email, otp: first })).body.code, 'OTP_INVALID');
      assert.equal((await post('/verify-email-otp', { email, otp: second })).status, 200);
    });
  }

  test('bad input is a 400 before anything is looked up', async () => {
    assert.equal((await post('/verify-email-otp', { email: 'not-an-email', otp: '123456' })).status, 400);
    for (const otp of ['12345', '1234567', 'abcdef']) assert.equal((await post('/verify-email-otp', { email: newEmail(), otp })).status, 400);
  });

  test('more than 5 code requests in the window are refused with 429', async () => {
    const email = newEmail();
    const statuses = [];
    for (let i = 0; i < 6; i += 1) statuses.push((await post('/resend-verification', { email })).status);
    assert.deepEqual(statuses, [400, 400, 400, 400, 400, 429]);
    const res = await post('/resend-verification', { email });
    assert.equal(res.body.code, 'RATE_LIMITED');
    assert.ok(Number(res.headers.get('retry-after')) > 0);
  });
});

describe('password reset', () => {
  const NEW_PASSWORD = 'second-password-2';
  const requestCode = async () => {
    const email = newEmail();
    await register(email);
    await col('users').updateOne({ email }, { $set: { isEmailVerified: true } });
    assert.equal((await post('/forgot-password', { email })).status, 200);
    return { email, code: codeFor(email) };
  };
  const getToken = async () => {
    const { email, code } = await requestCode();
    const res = await post('/verify-reset-otp', { email, otp: code });
    assert.equal(res.status, 200);
    return { email, code, token: res.body.data.resetToken };
  };
  const reset = (token, newPassword = NEW_PASSWORD, confirmPassword = newPassword) => post('/reset-password', { token, newPassword, confirmPassword });

  test('the answer is the same whether or not the account exists; only a real account gets an email', async () => {
    const { email } = await requestCode();
    const stranger = newEmail();
    const unknown = await post('/forgot-password', { email: stranger });
    const repeat = await post('/forgot-password', { email }); // inside the 60-second wait
    assert.equal(unknown.status, 200);
    assert.deepEqual(unknown.body, repeat.body);
    assert.equal(mailsTo(stranger).length, 0);
    assert.equal(mailsTo(email).length, 2, 'the sign-up code and one reset code');
  });

  test('the reset code works for 5 minutes and is not a sign-up code', async () => {
    const { email, code } = await requestCode();
    const saved = await col('otps').findOne({ email, purpose: 'FORGOT_PASSWORD' });
    assert.ok(Math.abs(minutesLeft(saved) - 5) < 0.2);
    await col('users').updateOne({ email }, { $set: { isEmailVerified: false } });
    assert.notEqual((await post('/verify-email-otp', { email, otp: code })).status, 200);
  });

  test('a wrong code, and any code for an unknown account, are refused in the same way', async () => {
    const { email, code } = await requestCode();
    const bad = await post('/verify-reset-otp', { email, otp: wrong(code) });
    const unknown = await post('/verify-reset-otp', { email: newEmail(), otp: code });
    assert.deepEqual([bad.status, bad.body.code], [400, 'OTP_INVALID']);
    assert.deepEqual([unknown.status, unknown.body.code], [400, 'OTP_INVALID']);
  });

  test('full reset: the token changes the password once and ends old logins', async () => {
    const { email, code, token } = await getToken();
    assert.match(token, /^[0-9a-f]{64}$/);
    assert.equal((await post('/verify-reset-otp', { email, otp: code })).body.code, 'OTP_NOT_FOUND', 'the code works once');
    const sessions = await col('passwordresetsessions').find({}).toArray();
    assert.ok(sessions.length > 0 && !JSON.stringify(sessions).includes(token), 'only a hash of the token is saved');

    assert.deepEqual((await checkToken(token)).body, { success: true, data: { valid: true } });
    assert.equal((await checkToken(token)).status, 200, 'checking the link does not use it up');

    const before = await col('users').findOne({ email });
    assert.equal((await reset(token)).status, 200);
    const user = await col('users').findOne({ email });
    assert.equal(user.tokenVersion, (before.tokenVersion || 0) + 1);
    assert.notEqual((await post('/login', { email, password: PASSWORD })).status, 200);
    assert.equal((await post('/login', { email, password: NEW_PASSWORD })).status, 200);

    const again = await reset(token, 'third-password-3');
    assert.deepEqual([again.status, again.body.code], [400, 'RESET_TOKEN_INVALID']);
    assert.equal((await col('users').findOne({ email })).password, user.password);
  });

  test('two resets with the same token at the same moment do not break the account', async () => {
    const { email, token } = await getToken();
    const results = await Promise.all([reset(token, 'left-password-1'), reset(token, 'right-password-2')]);
    assert.ok(results.some((r) => r.status === 200));
    const logins = await Promise.all(['left-password-1', 'right-password-2'].map((password) => post('/login', { email, password })));
    assert.equal(logins.filter((r) => r.status === 200).length, 1);
  });

  test('an expired token is a 410 and changes nothing', async () => {
    const { email, token } = await getToken();
    const user = await col('users').findOne({ email });
    await col('passwordresetsessions').updateMany({ userId: user._id }, { $set: { expiresAt: new Date(Date.now() - 1000) } });
    for (const res of [await checkToken(token), await reset(token)]) {
      assert.ok((res.status === 410 && res.body.code === 'RESET_TOKEN_EXPIRED') || (res.status === 400 && res.body.code === 'RESET_TOKEN_INVALID'), JSON.stringify(res.body)); // the second when MongoDB already removed it
    }
    assert.equal((await col('users').findOne({ email })).password, user.password);
  });

  test('a new code cancels the earlier link', async () => {
    const { email, token } = await getToken();
    await endCooldown(email);
    await post('/forgot-password', { email });
    const next = await post('/verify-reset-otp', { email, otp: codeFor(email) });
    assert.equal(next.status, 200);
    assert.equal((await checkToken(token)).body.code, 'RESET_TOKEN_INVALID');
    assert.equal((await checkToken(next.body.data.resetToken)).status, 200);
  });

  test('bad input is refused and does not use up the token', async () => {
    const { token } = await getToken();
    assert.equal((await reset(token, 'short')).status, 400);
    assert.equal((await reset(token, NEW_PASSWORD, 'something-else')).status, 400);
    assert.equal((await reset('abc')).status, 400);
    assert.equal((await reset('0'.repeat(64))).body.code, 'RESET_TOKEN_INVALID');
    assert.deepEqual([(await checkToken('abc')).status, (await checkToken('abc')).body.code], [400, 'RESET_TOKEN_INVALID']);
    assert.equal((await reset(token)).status, 200);
  });

  test('after 5 requests the next one is a 429', async () => {
    const email = newEmail();
    const statuses = [];
    for (let i = 0; i < 6; i += 1) statuses.push((await post('/forgot-password', { email })).status);
    assert.deepEqual(statuses, [200, 200, 200, 200, 200, 429]);
  });
});

describe('robot check (Cloudflare Turnstile) on sign-up and forgot password', () => {
  let realFetch; let calls; let answer;
  beforeEach(() => {
    process.env.TURNSTILE_SECRET_KEY = 'fake-secret-for-tests';
    realFetch = globalThis.fetch; calls = [];
    globalThis.fetch = async (url, init) => {
      if (new URL(String(url)).hostname !== 'challenges.cloudflare.com') return realFetch(url, init);
      calls.push(JSON.parse(init.body));
      return new Response(JSON.stringify(answer), { status: 200 });
    };
  });
  afterEach(() => { globalThis.fetch = realFetch; delete process.env.TURNSTILE_SECRET_KEY; });

  const bodies = {
    '/register': (email) => ({ firstName: 'Pat', lastName: 'Test', email, password: PASSWORD, termsAccepted: true }),
    '/forgot-password': (email) => ({ email }),
  };
  for (const [path, body] of Object.entries(bodies)) {
    test(`${path}: no token or a rejected token is refused, a good one goes through`, async () => {
      const email = newEmail();
      const missing = await post(path, body(email));
      assert.deepEqual([missing.status, missing.body.code], [400, 'CAPTCHA_REQUIRED']);
      assert.equal(calls.length, 0);
      answer = { success: false, 'error-codes': ['invalid-input-response'] };
      const refused = await post(path, body(email), { 'X-Turnstile-Token': 'bad' });
      assert.ok(refused.status >= 400 && refused.status < 500);
      assert.equal(await col('users').countDocuments({ email }), 0);
      answer = { success: true };
      assert.ok((await post(path, body(email), { 'X-Turnstile-Token': 'good' })).status < 300);
      assert.deepEqual(calls.map((c) => c.response), ['bad', 'good']);
    });
  }
});
