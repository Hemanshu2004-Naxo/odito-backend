import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import { createToolRegistry, fitToLimit, ToolRefusal } from './registry.js';
import { assertToolDefinition } from './toolDefinition.js';
import { buildToolContext } from './context.js';
import { ChangeError } from '../service/changeService.js';

// No database and no network: fake tools, an in-memory policy store, a hand-built frozen ctx.
const schema = (props = {}, required = []) => ({ type: 'object', properties: props, required, additionalProperties: false });
const tool = (over = {}) => ({
  name: 'read_thing',
  description: 'Reads a thing for tests. Use it in tests only; it cannot change anything.',
  kind: 'read',
  risk: 'low',
  requires: [],
  inputSchema: schema({ q: { type: 'string', maxLength: 50 } }),
  outputFields: ['items', 'count'],
  siteTextFields: [],
  maxResultChars: 2000,
  handler: async () => ({ items: [1, 2], count: 2, secret: 'internal-only' }),
  ...over,
});
const policies = (entries = {}) => ({ getPolicies: async () => new Map(Object.entries(entries)) });
const ctxWith = (connections = {}) => Object.freeze({
  projectId: '64b00000000000000000000a',
  userId: '64a00000000000000000000a',
  runId: null,
  project: Object.freeze({ id: '64b00000000000000000000a', mainUrl: 'https://shop.example', industry: null }),
  plan: Object.freeze({ id: 'pro', status: 'active' }),
  connections: Object.freeze({
    wordpress: Object.freeze({ connected: false, bridgeInstalled: false, bridgeVersion: null, ...(connections.wordpress || {}) }),
    searchConsole: Object.freeze({ connected: false, siteUrl: null, ...(connections.searchConsole || {}) }),
    businessProfile: Object.freeze({ connected: false, ...(connections.businessProfile || {}) }),
  }),
});
const parse = (r) => JSON.parse(r.content);

describe('tool definitions are checked at registration', () => {
  test('a well-formed tool passes', () => { assert.doesNotThrow(() => assertToolDefinition(tool())); });
  const bad = {
    'bad name': { name: 'Read-Thing' },
    'short description': { description: 'too short' },
    'unknown kind': { kind: 'write' },
    'unknown requirement': { requires: ['cpanel'] },
    'string without maxLength': { inputSchema: schema({ q: { type: 'string' } }) },
    'object accepting unknown properties': { inputSchema: { type: 'object', properties: {} } },
    'array without maxItems': { inputSchema: schema({ list: { type: 'array', items: { type: 'string', maxLength: 5 } } }) },
    'nested string without maxLength': { inputSchema: schema({ pairs: { type: 'array', maxItems: 3, items: schema({ question: { type: 'string' } }) } }) },
    'no output whitelist': { outputFields: [] },
    'unbounded result': { maxResultChars: 10_000_000 },
  };
  for (const [label, over] of Object.entries(bad)) {
    test(`refused: ${label}`, () => { assert.throws(() => assertToolDefinition(tool(over))); });
  }
  test('duplicate names are refused', () => {
    assert.throws(() => createToolRegistry({ tools: [tool(), tool()], policyStore: policies() }), /Duplicate tool name/);
  });
});

describe('listTools / toAnthropicTools', () => {
  const tools = [
    tool({ name: 'read_always' }),
    tool({ name: 'read_wp', requires: ['wordpress'] }),
    tool({ name: 'propose_bridge', kind: 'propose', requires: ['bridge'] }),
    tool({ name: 'read_gsc', requires: ['search_console'] }),
    tool({ name: 'read_gbp', requires: ['business_profile'] }),
    tool({ name: 'read_off', requires: [] }),
    tool({ name: 'read_premium' }),
  ];
  const registry = createToolRegistry({ tools, policyStore: policies({ read_off: 'never' }), planAllows: (ctx, def) => def.name !== 'read_premium' || ctx.plan.id === 'premium' });

  test('missing connections, policy "never" and plan restrictions remove tools from the list', async () => {
    assert.deepEqual((await registry.listTools(ctxWith())).map((t) => t.name), ['read_always']);
    const all = ctxWith({ wordpress: { connected: true, bridgeInstalled: true }, searchConsole: { connected: true }, businessProfile: { connected: true } });
    assert.deepEqual((await registry.listTools(all)).map((t) => t.name), ['propose_bridge', 'read_always', 'read_gbp', 'read_gsc', 'read_wp']);
    const wpNoBridge = ctxWith({ wordpress: { connected: true, bridgeInstalled: false } });
    assert.deepEqual((await registry.listTools(wpNoBridge)).map((t) => t.name), ['read_always', 'read_wp']);
  });

  test('toAnthropicTools has exactly name, description and input_schema, for listed tools only', async () => {
    const out = await registry.toAnthropicTools(ctxWith());
    assert.deepEqual(out, [{ name: 'read_always', description: tools[0].description, input_schema: tools[0].inputSchema }]);
    assert.deepEqual(Object.keys(out[0]).sort(), ['description', 'input_schema', 'name']);
  });
});

describe('runTool', () => {
  const calls = [];
  const registry = createToolRegistry({
    tools: [
      tool(),
      tool({ name: 'read_off' }),
      tool({ name: 'read_wp', requires: ['wordpress'] }),
      tool({ name: 'read_boom', handler: async () => { throw new Error('connection string mongodb://user:pass@host leaked?'); } }),
      tool({ name: 'read_refuse', handler: async () => { throw new ToolRefusal('TARGET_NOT_FOUND', 'No such page on this site.', { field: 'pageUrl' }); } }),
      tool({ name: 'read_change', handler: async () => { throw new ChangeError('VALUE_OUT_OF_BOUNDS', 422, 'Title must be 10-70 characters.'); } }),
      tool({ name: 'read_big', maxResultChars: 300, handler: async () => ({ items: Array.from({ length: 200 }, (_, i) => `item ${i}`), count: 200 }) }),
      tool({ name: 'read_ctx', handler: async (ctx) => { ctx.projectId = 'hijacked'; return { count: 1 }; } }),
    ],
    policyStore: policies({ read_off: 'never' }),
    onCall: (r) => calls.push(r),
  });

  test('success: only whitelisted fields reach the model', async () => {
    const r = await registry.runTool(ctxWith(), 'read_thing', { q: 'x' });
    assert.equal(r.isError, false);
    assert.equal(r.code, 'OK');
    assert.deepEqual(parse(r), { items: [1, 2], count: 2 });
    assert.ok(!r.content.includes('internal-only'));
  });

  test('unknown tool (including prototype names and non-strings): UNKNOWN_TOOL', async () => {
    for (const name of ['delete_site', '__proto__', 'constructor', 'toString', 42, null, undefined, { name: 'read_thing' }]) {
      const r = await registry.runTool(ctxWith(), name, {});
      assert.equal(r.code, 'UNKNOWN_TOOL', String(name));
      assert.equal(r.isError, true);
    }
  });

  test('a tool set to "never": TOOL_DISABLED; a tool whose connection is missing: NOT_AVAILABLE', async () => {
    assert.equal((await registry.runTool(ctxWith(), 'read_off', {})).code, 'TOOL_DISABLED');
    assert.equal((await registry.runTool(ctxWith(), 'read_wp', {})).code, 'NOT_AVAILABLE');
    assert.equal((await registry.runTool(ctxWith({ wordpress: { connected: true } }), 'read_wp', {})).code, 'OK');
  });

  test('a missing or mutable ctx is refused: INVALID_CONTEXT', async () => {
    assert.equal((await registry.runTool(null, 'read_thing', {})).code, 'INVALID_CONTEXT');
    assert.equal((await registry.runTool({ ...ctxWith() }, 'read_thing', {})).code, 'INVALID_CONTEXT', 'not frozen');
    assert.equal((await registry.runTool(Object.freeze({ ...ctxWith(), projectId: '' }), 'read_thing', {})).code, 'INVALID_CONTEXT');
  });

  test('a handler crash becomes UPSTREAM_ERROR with a fixed message (no internals leak); never throws', async () => {
    const r = await registry.runTool(ctxWith(), 'read_boom', {});
    assert.equal(r.code, 'UPSTREAM_ERROR');
    assert.ok(!r.content.includes('mongodb'));
    assert.equal(parse(r).error.retryable, true);
  });

  test('a deliberate refusal and a change-service refusal pass their code and short message', async () => {
    const r1 = await registry.runTool(ctxWith(), 'read_refuse', {});
    assert.deepEqual(parse(r1).error, { code: 'TARGET_NOT_FOUND', message: 'No such page on this site.', field: 'pageUrl', retryable: false });
    const r2 = await registry.runTool(ctxWith(), 'read_change', {});
    assert.equal(r2.code, 'VALUE_OUT_OF_BOUNDS');
  });

  test('a result over maxResultChars is cut to fit and stays valid JSON', async () => {
    const r = await registry.runTool(ctxWith(), 'read_big', {});
    assert.ok(r.content.length <= 300);
    const body = parse(r);
    assert.equal(body.truncated, true);
    assert.ok(body.items.length < 200);
  });

  test('a handler cannot change ctx (it is frozen)', async () => {
    const ctx = ctxWith();
    const r = await registry.runTool(ctx, 'read_ctx', {});
    assert.equal(r.code, 'UPSTREAM_ERROR', 'assigning to a frozen ctx throws in strict mode');
    assert.equal(ctx.projectId, '64b00000000000000000000a');
  });

  test('a broken policy store does not throw out of runTool', async () => {
    const broken = createToolRegistry({ tools: [tool()], policyStore: { getPolicies: async () => { throw new Error('db down'); } } });
    const r = await broken.runTool(ctxWith(), 'read_thing', {});
    assert.equal(r.code, 'UPSTREAM_ERROR');
  });

  test('every call, allowed or refused, reaches the call hook once with its code', async () => {
    calls.length = 0;
    await registry.runTool(ctxWith(), 'read_thing', {});
    await registry.runTool(ctxWith(), 'nope', {});
    assert.deepEqual(calls.map((c) => [c.tool, c.code]), [['read_thing', 'OK'], ['nope', 'UNKNOWN_TOOL']]);
    assert.ok(calls.every((c) => typeof c.durationMs === 'number'));
  });
});

describe('fitToLimit', () => {
  test('small values pass through untouched', () => {
    assert.deepEqual(fitToLimit({ a: 1 }, 100), { text: '{"a":1}', truncated: false });
  });
  test('a long string is shortened and marked', () => {
    const { text, truncated } = fitToLimit({ text: 'x'.repeat(5000) }, 400);
    assert.ok(truncated && text.length <= 400 && JSON.parse(text).truncated === true);
  });
});

describe('buildToolContext (server-side)', () => {
  const project = { _id: '64b00000000000000000000a', user_id: '64a00000000000000000000a', project_name: 'Shop', main_url: 'https://shop.example', industry: 'healthcare' };
  const user = { _id: '64a00000000000000000000a', subscription: { plan: 'pro', status: 'active' } };
  const loadConnections = async () => ({ wordpress: { connected: true, bridgeInstalled: true, bridgeVersion: '1.7.0' }, searchConsole: { connected: true, siteUrl: 'sc-domain:shop.example' } });

  test('builds a deeply frozen ctx with facts only (no connection documents or credentials)', async () => {
    const ctx = await buildToolContext({ project, user, runId: '64c0000000000000000000a1', loadConnections });
    assert.ok(Object.isFrozen(ctx) && Object.isFrozen(ctx.connections) && Object.isFrozen(ctx.connections.wordpress));
    assert.equal(ctx.projectId, project._id);
    assert.equal(ctx.project.industry, 'healthcare');
    assert.equal(ctx.plan.id, 'pro');
    assert.deepEqual(ctx.connections.businessProfile, { connected: false });
    assert.ok(!JSON.stringify(ctx).match(/password|token|secret/i));
  });

  test('refuses a runId that is not a 24-character hex ObjectId (12-character strings included)', async () => {
    for (const runId of ['run-1', '123456789012', 'zz0000000000000000000000']) {
      await assert.rejects(buildToolContext({ project, user, runId, loadConnections }), /runId must be/);
    }
    assert.equal((await buildToolContext({ project, user, loadConnections })).runId, null);
  });

  test('refuses a project that is not the user\'s, and a missing project or user', async () => {
    await assert.rejects(buildToolContext({ project: { ...project, user_id: '64a00000000000000000000b' }, user, loadConnections }));
    await assert.rejects(buildToolContext({ project: null, user, loadConnections }));
    await assert.rejects(buildToolContext({ project, user: null, loadConnections }));
  });
});
