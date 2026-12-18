// node --test src/middleware/hideInternalErrors.test.js
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import hideInternalErrors, { GENERIC_ERROR } from './hideInternalErrors.js';

const before = process.env.NODE_ENV;
afterEach(() => { if (before === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = before; });

function respond(status, body, env = 'production') {
  process.env.NODE_ENV = env;
  let sent;
  const res = { statusCode: status, json(b) { sent = b; return this; } };
  hideInternalErrors({ method: 'GET', baseUrl: '/api', path: '/x' }, res, () => {});
  res.json(body);
  return sent;
}

test('internal text in a 5xx answer is replaced, and the stack is dropped', () => {
  for (const text of ['connect ECONNREFUSED 127.0.0.1:27017', 'E11000 duplicate key error collection: odito.users', "Cannot read properties of undefined (reading 'x')",
    'ENOENT: no such file, open /root/odito/.env', 'C:\\app\\server.js failed', 'ANTHROPIC_API_KEY is not set']) {
    assert.deepEqual(respond(500, { success: false, message: text, error: { message: text, stack: 'at x' } }), { success: false, message: GENERIC_ERROR, error: { message: GENERIC_ERROR } }, text);
  }
});

test('codes, data and messages written for the user are kept', () => {
  const body = { success: false, code: 'QUOTA_NOT_CONFIGURED', message: 'Google is busy. Please try again in a minute.', data: { when: new Date(0) } };
  assert.deepEqual(respond(503, body), body);
});

test('answers below 500, and development, are untouched', () => {
  const body = { message: 'connect ECONNREFUSED 127.0.0.1:1' };
  assert.equal(respond(400, body), body);
  assert.equal(respond(500, body, 'development'), body);
});
