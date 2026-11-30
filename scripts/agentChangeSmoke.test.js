import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkSmokeSafety, defaultSmokeDescription, REQUIRED_ENV } from './agentChangeSmoke.js';

// Only the pure safety gate is tested here. The smoke flow itself is never run by tests (it writes to a real dev site).
const good = {
  AGENT_SMOKE_API_BASE: 'http://localhost:5000',
  AGENT_SMOKE_TOKEN: 'placeholder-not-a-token',
  AGENT_SMOKE_PROJECT_ID: '64b00000000000000000000a',
  AGENT_SMOKE_PAGE_URL: 'http://localhost:8080/sample-page/',
};

test('a complete dev configuration passes the gate', () => {
  assert.equal(checkSmokeSafety(good).ok, true);
});

test('refuses when NODE_ENV is production', () => {
  const r = checkSmokeSafety({ ...good, NODE_ENV: 'production' });
  assert.equal(r.ok, false);
  assert.match(r.reason, /production/);
});

test('refuses any oditoai.com API host (including subdomains)', () => {
  for (const base of ['https://api.oditoai.com', 'https://oditoai.com', 'http://staging.oditoai.com:5000']) {
    assert.equal(checkSmokeSafety({ ...good, AGENT_SMOKE_API_BASE: base }).ok, false, base);
  }
});

test('lists every missing variable by name', () => {
  const r = checkSmokeSafety({});
  assert.equal(r.ok, false);
  for (const name of REQUIRED_ENV) assert.ok(r.reason.includes(name), name);
});

test('refuses a bad API URL, project id or page URL', () => {
  assert.equal(checkSmokeSafety({ ...good, AGENT_SMOKE_API_BASE: 'not a url' }).ok, false);
  assert.equal(checkSmokeSafety({ ...good, AGENT_SMOKE_API_BASE: 'ftp://localhost' }).ok, false);
  assert.equal(checkSmokeSafety({ ...good, AGENT_SMOKE_PROJECT_ID: '123' }).ok, false);
  assert.equal(checkSmokeSafety({ ...good, AGENT_SMOKE_PAGE_URL: '/sample-page' }).ok, false);
});

test('the default description is within the agent bounds (50-320)', () => {
  const d = defaultSmokeDescription(new Date('2026-11-24T10:00:00Z'));
  assert.ok(d.length >= 50 && d.length <= 320, String(d.length));
});
