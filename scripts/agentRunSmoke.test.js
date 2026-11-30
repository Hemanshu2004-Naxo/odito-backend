import { test } from 'node:test';
import assert from 'node:assert/strict';

import { checkRunSmokeSafety } from './agentRunSmoke.js';
import { checkBridgeDevSafety } from './bridge170DevChecks.js';

// Importing the scripts does not run them; only their pure safety gates are tested. No network, no database.
const ID = '64b00000000000000000000a';
const base = { AGENT_SMOKE_API_BASE: 'http://localhost:5000', AGENT_SMOKE_TOKEN: 'x', AGENT_SMOKE_PROJECT_ID: ID };

test('agentRunSmoke refuses production, oditoai.com anywhere, bad ids, missing page in injection mode', () => {
  assert.equal(checkRunSmokeSafety({ ...base, NODE_ENV: 'production' }).ok, false);
  assert.equal(checkRunSmokeSafety({ ...base, AGENT_SMOKE_API_BASE: 'https://api.oditoai.com' }).ok, false);
  assert.equal(checkRunSmokeSafety({ ...base, MONGO_URI: 'mongodb+srv://u:p@db.oditoai.com/x' }).ok, false);
  assert.equal(checkRunSmokeSafety({ ...base, AGENT_SMOKE_PAGE_URL: 'https://oditoai.com/p' }).ok, false);
  assert.equal(checkRunSmokeSafety({ ...base, AGENT_SMOKE_PROJECT_ID: '123456789012' }).ok, false);
  assert.equal(checkRunSmokeSafety({ ...base, AGENT_SMOKE_TOKEN_BUDGET: '10' }).ok, false);
  assert.equal(checkRunSmokeSafety(base, { injection: true }).ok, false);
  assert.equal(checkRunSmokeSafety(base).ok, true);
  assert.equal(checkRunSmokeSafety(base).budget, 60_000);
  const r = checkRunSmokeSafety({ ...base, MONGO_URI: 'mongodb+srv://user:secretpw@db.oditoai.com/x' });
  assert.doesNotMatch(r.reason, /secretpw/);
});

test('bridge170DevChecks refuses production, oditoai.com, missing values and a bad post id', () => {
  const env = { WP_DEV_URL: 'http://localhost:8080', WP_DEV_ADMIN_USER: 'a', WP_DEV_ADMIN_APP_PASSWORD: 'b', WP_DEV_LOW_USER: 'c', WP_DEV_LOW_APP_PASSWORD: 'd', WP_DEV_TEST_POST_ID: '7' };
  assert.equal(checkBridgeDevSafety({ ...env, NODE_ENV: 'production' }).ok, false);
  assert.equal(checkBridgeDevSafety({ ...env, WP_DEV_URL: 'https://wp.oditoai.com' }).ok, false);
  assert.equal(checkBridgeDevSafety({ ...env, WP_DEV_TEST_POST_ID: 'x' }).ok, false);
  assert.equal(checkBridgeDevSafety({ WP_DEV_URL: env.WP_DEV_URL }).ok, false);
  assert.deepEqual(checkBridgeDevSafety(env), { ok: true, siteUrl: 'http://localhost:8080', postId: 7 });
  assert.doesNotMatch(checkBridgeDevSafety({ WP_DEV_URL: 'x', WP_DEV_ADMIN_APP_PASSWORD: 'secret-app-pw' }).reason, /secret-app-pw/);
});

test('--propose-only needs no token and cannot be combined with --injection', () => {
  const { AGENT_SMOKE_TOKEN, ...noToken } = base;
  assert.equal(checkRunSmokeSafety(noToken).ok, false);
  assert.equal(checkRunSmokeSafety(noToken, { proposeOnly: true }).ok, true);
  assert.equal(checkRunSmokeSafety({ ...base, AGENT_SMOKE_PAGE_URL: 'https://shop.example/a' }, { proposeOnly: true, injection: true }).ok, false);
});
