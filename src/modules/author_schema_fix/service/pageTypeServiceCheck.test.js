import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkPageTypeService, runPageTypeStartupCheck } from './pageTypeServiceCheck.js';

const workerUrl = 'http://worker.test';
const answers = (status, data) => async () => ({ status, data });
const fails = (code) => async () => { throw Object.assign(new Error('x'), { code }); };

test('each failure has its own code', async () => {
  const cases = [
    [answers(200, { page_types: true }), null], [answers(404, {}), 'OUTDATED'], [answers(401, {}), 'AUTH_FAILED'], [answers(503, {}), 'AUTH_FAILED'],
    [answers(500, {}), 'BAD_RESPONSE'], [answers(200, {}), 'BAD_RESPONSE'], [fails('ECONNREFUSED'), 'UNREACHABLE'], [fails('ECONNABORTED'), 'TIMEOUT'],
  ];
  for (const [get, code] of cases) assert.equal((await checkPageTypeService({ get, workerUrl })).code, code); // eslint-disable-line no-await-in-loop
  assert.equal((await checkPageTypeService({ workerUrl: '' })).code, 'NOT_CONFIGURED');
});

test('a worker that starts a little later is not reported; one that stays wrong logs one clear error', async () => {
  const run = async (results) => {
    const lines = []; const errors = [];
    await runPageTypeStartupCheck({ check: async () => results.shift(), delays: [1, 1], workerUrl, log: { log: (l) => lines.push(l), error: (l) => errors.push(l) } });
    return { lines, errors };
  };
  const bad = { ok: false, code: 'OUTDATED', status: 404 };
  const late = await run([bad, { ok: true }]);
  assert.deepEqual([late.lines.length, late.errors.length], [1, 0]);
  const wrong = await run([bad, bad, bad]);
  assert.equal(wrong.errors.length, 1);
  assert.match(wrong.errors[0], /OUTDATED.*404.*worker\.test.*deploy and restart/);
});
