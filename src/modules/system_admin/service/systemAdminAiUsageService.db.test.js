import '../../../testing/testDbGuard.js'; // refuses odito_dev / remote MongoDB in tests (must stay first)
/**
 * AI Usage aggregations on a THROWAWAY database (forced dbName, asserted; never odito_dev). Skipped without MongoDB.
 * Run: node --test src/modules/system_admin/service/systemAdminAiUsageService.db.test.js
 */
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import mongoose from 'mongoose';
import { getSummary, listUsers, listRuns, listCalls, getFilterOptions, getRunDetail, parseRange, AiUsageInputError } from './systemAdminAiUsageService.js';
import { recordLlmCall } from '../../../services/ai/llm.js';

const DB_NAME = `odito_aiusage_test_${crypto.randomBytes(4).toString('hex')}`;
// Never MONGO_URI (it names odito_dev): a local server, with a forced throwaway dbName below.
const base = process.env.MONGO_TEST_URI || 'mongodb://localhost:27017';
let ok = false;
const id = () => new mongoose.Types.ObjectId();
const NOW = new Date('2026-12-03T12:00:00Z');
const at = (h) => new Date(NOW.getTime() - h * 3600_000);
const usage = (i, o, r = 0, w = 0) => ({ input_tokens: i, output_tokens: o, cache_read_input_tokens: r, cache_creation_input_tokens: w });

const alice = id(); const bob = id(); const proj = id(); const run1 = id(); const run2 = id(); const run3 = id();

before(async () => {
  try {
    await mongoose.connect(base, { dbName: DB_NAME, serverSelectionTimeoutMS: 1500 });
    assert.equal(mongoose.connection.db.databaseName, DB_NAME);
    ok = true;
  } catch { ok = false; return; }
  const db = mongoose.connection.db;
  await db.collection('users').insertMany([
    { _id: alice, email: 'alice@example.test', firstName: 'Alice', lastName: 'A' },
    { _id: bob, email: 'bob@example.test', firstName: 'Bob', lastName: 'B' },
  ]);
  await db.collection('seoprojects').insertOne({ _id: proj, main_url: 'https://shop.example', project_name: 'Shop' });
  await db.collection('agent_runs').insertMany([
    { _id: run1, userId: alice, projectId: proj, task: { kind: 'custom', text: 'Fix my titles' }, model: 'claude-sonnet-5-5', status: 'completed', counters: { steps: 2 }, createdAt: at(5) },
    { _id: run2, userId: alice, projectId: proj, task: { kind: 'custom', text: 'How is my traffic?' }, model: 'claude-haiku-5-5', status: 'failed', counters: { steps: 1 }, createdAt: at(3) },
    { _id: run3, userId: bob, projectId: proj, task: { kind: 'custom', text: 'old' }, model: 'claude-haiku-5-5', status: 'completed', counters: { steps: 1 }, createdAt: at(24 * 20) },
  ]);
  const row = (o) => ({ purpose: 'agent:step', attempt: 1, step: 1, requestId: null, cacheTtl: null, error: null, ...o });
  await db.collection('llm_calls').insertMany([
    row({ runId: run1, userId: alice, projectId: proj, model: 'claude-sonnet-5-5', usage: usage(1000, 100, 500, 0), costUsd: 0.004, createdAt: at(5), requestId: 'req_a' }),
    row({ runId: run1, userId: alice, projectId: proj, model: 'claude-sonnet-5-5', usage: usage(200, 50, 1500, 0), costUsd: 0.003, step: 2, createdAt: at(4.9) }),
    row({ runId: run2, userId: alice, projectId: proj, model: 'claude-haiku-5-5', usage: usage(0, 0), costUsd: 0, error: 'HTTP_529', createdAt: at(3) }),
    row({ runId: run2, userId: alice, projectId: proj, model: 'claude-haiku-5-5', usage: usage(300, 30), costUsd: 0.0001, attempt: 2, createdAt: at(2.9) }),
    row({ runId: null, userId: bob, projectId: null, model: 'claude-sonnet-4-5', usage: usage(10, 10), costUsd: null, purpose: 'recommendations:issue_fix', createdAt: at(1) }),
    // DataForSEO request (model null): counts in totalCost/dataforseoCost only; costs more than alice's Claude use so
    // it would win topModel if not sorted last
    row({ runId: null, userId: alice, projectId: proj, model: null, usage: usage(0, 0), costUsd: 0.01, purpose: 'dataforseo:serp/google/organic/task_post', createdAt: at(2) }),
    row({ runId: run3, userId: bob, projectId: proj, model: 'claude-haiku-5-5', usage: usage(5, 5), costUsd: 1, createdAt: at(24 * 20) }), // outside 7d
  ]);
});
after(async () => {
  if (!ok) return;
  assert.equal(mongoose.connection.db.databaseName, DB_NAME);
  await mongoose.connection.db.dropDatabase();
  await mongoose.disconnect();
});
const skip = (t) => { if (!ok) { t.skip('MongoDB not available'); return true; } return false; };
const close = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} != ${b}`);
const range = { from: at(24 * 7).toISOString(), to: NOW.toISOString() };

describe('AI usage service', () => {
  test('summary: totals, queries = distinct runs, per model, zero-filled days, unpriced calls counted', async (t) => {
    if (skip(t)) return;
    const s = await getSummary(range);
    assert.equal(s.calls, 6);
    close(s.totalCost, 0.0171);
    close(s.aiCost, 0.0071);
    close(s.dataforseoCost, 0.01);
    assert.equal(s.aiCalls, 5); assert.equal(s.dataforseoCalls, 1);
    assert.equal(s.queries, 2);
    close(s.avgCostPerQuery, 0.0071 / 2);
    assert.equal(s.tokens, 1600 + 1750 + 0 + 330 + 20);
    assert.equal(s.unpricedCalls, 1);
    assert.equal(s.errorCalls, 1);
    assert.equal(s.byModel[0].model, 'dataforseo');
    assert.equal(s.byModel[1].model, 'claude-sonnet-5-5');
    assert.equal(s.byDay.length, 8);
    close(s.byDay.reduce((a, d) => a + d.cost, 0), 0.0171);
    close(s.byDay.reduce((a, d) => a + d.dataforseoCost, 0), 0.01);
  });

  test('users: cost desc by default, top model, search, sort, pagination', async (t) => {
    if (skip(t)) return;
    const u = await listUsers(range);
    assert.deepEqual(u.users.map((x) => x.email), ['alice@example.test', 'bob@example.test']);
    assert.equal(u.users[0].queries, 2); assert.equal(u.users[0].calls, 5); assert.equal(u.users[0].topModel, 'claude-sonnet-5-5');
    close(u.users[0].aiCost, 0.0071); close(u.users[0].dataforseoCost, 0.01);
    assert.equal(u.users[1].queries, 0);
    assert.equal((await listUsers({ ...range, search: 'BOB' })).users.length, 1);
    assert.equal((await listUsers({ ...range, sort: 'email', dir: 'desc' })).users[0].email, 'bob@example.test');
    const p = await listUsers({ ...range, limit: '1', page: '2' });
    assert.equal(p.users[0].email, 'bob@example.test'); assert.equal(p.pagination.pages, 2);
  });

  test('runs: only runs with llm_calls in range, cost summed from rows, filters', async (t) => {
    if (skip(t)) return;
    const r = await listRuns({ ...range, userId: String(alice) });
    assert.deepEqual(r.runs.map((x) => x.runId), [String(run2), String(run1)]);
    const first = r.runs.find((x) => x.runId === String(run1));
    assert.equal(first.query, 'Fix my titles'); assert.equal(first.project.domain, 'https://shop.example');
    assert.equal(first.calls, 2); close(first.cost, 0.007); assert.equal(first.steps, 2);
    assert.equal((await listRuns({ ...range, status: 'failed' })).runs.length, 1);
    assert.equal((await listRuns({ ...range, model: 'claude-sonnet-5-5' })).runs.length, 1);
  });

  test('run detail: every call in time order', async (t) => {
    if (skip(t)) return;
    const d = await getRunDetail(String(run2));
    assert.equal(d.run.query, 'How is my traffic?'); assert.equal(d.run.user.email, 'alice@example.test');
    assert.deepEqual(d.calls.map((c) => [c.index, c.attempt, c.error]), [[1, 1, 'HTTP_529'], [2, 2, null]]);
    assert.equal(await getRunDetail(String(id())), null);
  });

  test('validation: bad ids, bad sort, ranges over 90 days, default 7 days', async () => {
    await assert.rejects(listRuns({ userId: 'nope' }), AiUsageInputError);
    await assert.rejects(listUsers({ sort: 'password' }), AiUsageInputError);
    await assert.rejects(getRunDetail('x'), AiUsageInputError);
    assert.throws(() => parseRange({ from: '2026-01-01', to: '2026-06-01' }), /at most 90 days/);
    assert.throws(() => parseRange({ from: '2026-02-01', to: '2026-01-01' }), /before/);
    assert.throws(() => parseRange({ from: 'yesterday' }), /valid date/);
    const d = parseRange({}, NOW);
    assert.equal(NOW.getTime() - d.from.getTime(), 7 * 24 * 3600_000);
    assert.equal(parseRange({ to: '2026-12-03' }).to.toISOString(), '2026-12-03T23:59:59.999Z');
  });
});

// Runs after the suite above (node:test runs top-level suites in order), so the extra rows below do not change its totals.
describe('AI usage: filters, calls list, background attribution', () => {
  test('a background row with a project is charged to the project owner; without one it stays "no user"', async (t) => {
    if (skip(t)) return;
    const db = mongoose.connection.db;
    const owned = id(); const orphanProj = id();
    await db.collection('seoprojects').insertMany([{ _id: owned, main_url: 'https://owned.example', user_id: bob }, { _id: orphanProj, main_url: 'https://orphan.example' }]);
    const base = { runId: null, step: null, attempt: 1, model: null, requestId: null, usage: usage(0, 0), cacheTtl: null, error: null, createdAt: at(1.5) };
    const a = await recordLlmCall({ ...base, userId: null, projectId: owned, purpose: 'dataforseo:backlinks/summary/live', costUsd: 0.02 });
    const b = await recordLlmCall({ ...base, userId: null, projectId: null, purpose: 'dataforseo:serp/google/organic/task_post', costUsd: 0.003, error: 'DFS_40501' });
    const rowA = await db.collection('llm_calls').findOne({ _id: a });
    assert.equal(String(rowA.userId), String(bob)); assert.equal(rowA.userFromProject, true);
    assert.equal((await db.collection('llm_calls').findOne({ _id: b })).userId, null);
  });

  test('type / user / model / purpose / status filters apply to summary, users and calls', async (t) => {
    if (skip(t)) return;
    const dfs = await getSummary({ ...range, type: 'dataforseo' });
    assert.equal(dfs.calls, 3); close(dfs.totalCost, 0.033); assert.equal(dfs.aiCost, 0);
    const ai = await getSummary({ ...range, type: 'ai' });
    assert.equal(ai.calls, 5); close(ai.totalCost, 0.0071); assert.equal(ai.dataforseoCost, 0);
    assert.equal((await listCalls({ ...range, userId: 'none' })).calls.length, 1);
    const bobCalls = await listCalls({ ...range, userId: String(bob), type: 'dataforseo' });
    assert.equal(bobCalls.calls.length, 1); assert.equal(bobCalls.calls[0].project, 'https://owned.example'); assert.equal(bobCalls.calls[0].userFromProject, true);
    assert.equal(bobCalls.calls[0].endpoint, 'backlinks/summary/live'); assert.equal(bobCalls.calls[0].type, 'dataforseo');
    assert.equal((await listCalls({ ...range, status: 'error' })).calls.length, 2); // HTTP_529 + DFS_40501
    assert.equal((await listCalls({ ...range, model: 'dataforseo' })).totals.calls, 3);
    assert.equal((await listCalls({ ...range, purpose: 'recommendations:issue_fix' })).calls[0].userEmail, 'bob@example.test');
    const users = await listUsers({ ...range, type: 'dataforseo' });
    assert.deepEqual(users.users.map((u) => u.email), ['bob@example.test', 'alice@example.test', null]);
    const page = await listCalls({ ...range, limit: '2' });
    assert.equal(page.calls.length, 2); assert.equal(page.pagination.total, 8); assert.ok(page.calls[0].createdAt >= page.calls[1].createdAt);
    await assert.rejects(listCalls({ ...range, type: 'gpt' }), AiUsageInputError);
    await assert.rejects(listCalls({ ...range, status: 'maybe' }), AiUsageInputError);
  });

  test('filter options list models (dataforseo as one), purposes with their type, and projects', async (t) => {
    if (skip(t)) return;
    const f = await getFilterOptions(range);
    assert.ok(f.models.some((m) => m.model === 'dataforseo' && m.calls === 3));
    assert.ok(f.models.some((m) => m.model === 'claude-sonnet-5-5'));
    assert.ok(f.purposes.some((p) => p.purpose === 'dataforseo:backlinks/summary/live' && p.type === 'dataforseo'));
    assert.ok(f.purposes.some((p) => p.purpose === 'agent:step' && p.type === 'ai'));
    assert.ok(f.projects.some((p) => p.project === 'https://owned.example'));
  });
});
