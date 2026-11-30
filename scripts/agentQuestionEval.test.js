import { test } from 'node:test';
import assert from 'node:assert/strict';

import { QUESTIONS, evalQuestion, refuseUnsafe } from './agentQuestionEval.js';
import { CATALOG, MODULES } from '../src/modules/agent/data/catalog/index.js';
import { buildQuery, buildSummary } from '../src/modules/agent/data/queryBuilder.js';

test('at least 40 questions, every module covered, every expected dataset exists and every call is a valid catalog query', () => {
  assert.ok(QUESTIONS.length >= 40);
  const covered = new Set(QUESTIONS.map((q) => q.module));
  for (const m of MODULES) assert.ok(covered.has(m), `module ${m} has no question`);
  const used = new Set();
  for (const q of QUESTIONS) {
    for (const d of q.datasets) { assert.ok(CATALOG.has(d), `${q.id}: ${d}`); used.add(d); }
    if (q.supported === false) { assert.equal(q.calls.length, 0); continue; }
    assert.ok(q.calls.length >= 1, `${q.id} has no call`);
    for (const c of q.calls) {
      const ds = CATALOG.get(c.input.dataset);
      assert.ok(ds, `${q.id}: ${c.input.dataset}`);
      const build = c.tool === 'summarize_dataset' ? buildSummary : buildQuery;
      assert.doesNotThrow(() => build(ds, '0123456789abcdef01234567', c.input), `${q.id}`);
    }
  }
  assert.ok(used.size >= 35, `questions use ${used.size} datasets`);
});

test('Mode 1 classifies data found / partial / no data / error / not supported', async () => {
  const reg = { runTool: async (ctx, tool, input) => ({ code: input.dataset === 'bad' ? 'UNKNOWN_FIELD' : 'OK', content: JSON.stringify({ rows: input.dataset === 'empty' ? [] : [{ a: 1 }], latest_data: null }) }) };
  const ask = (datasets) => evalQuestion(reg, {}, { id: 1, calls: datasets.map((d) => ({ tool: 'query_dataset', input: { dataset: d } })) });
  assert.equal((await ask(['x', 'y'])).status, 'data found');
  assert.equal((await ask(['x', 'empty'])).status, 'partial');
  assert.equal((await ask(['empty'])).status, 'no data');
  assert.equal((await ask(['bad'])).status, 'error');
  assert.equal((await evalQuestion(reg, {}, { id: 2, supported: false, calls: [] })).status, 'not supported');
});

test('refuses production', () => {
  assert.match(refuseUnsafe({ NODE_ENV: 'production' }), /production/);
  assert.match(refuseUnsafe({ MONGO_URI: 'mongodb+srv://x.oditoai.com/odito' }), /production/);
  assert.match(refuseUnsafe({ MONGO_DB_NAME: 'odito_prod' }), /production/);
  assert.equal(refuseUnsafe({ MONGO_URI: 'mongodb://127.0.0.1:27017', MONGO_DB_NAME: 'odito_dev' }), null);
});
