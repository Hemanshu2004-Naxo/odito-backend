/**
 * Cost function + central Claude client. No network, no database (rows are not written without a connection).
 * Run: node --test src/services/ai/llm.test.js
 */
import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { computeCostUsd, priceFor } from '../../config/modelPrices.js';
import { callClaude, streamClaude, cacheTtlOf, pickUsage, readStreamUsage, logClaudeCall, setLlmLogger, dataForSeoEndpoint, logDataForSeoCall } from './llm.js';

const PRICES = { 'm-test': { input: 3, output: 15 }, 'm-cheap-read': { input: 2, output: 10, cacheRead: 0.1 }, 'm-null': { input: null, output: null } };
const close = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} != ${b}`);

describe('computeCostUsd', () => {
  test('5m cache writes cost 1.25x input, 1h cache writes cost 2x input', () => {
    const usage = { input_tokens: 1_000_000, output_tokens: 1_000_000, cache_read_input_tokens: 1_000_000, cache_creation_input_tokens: 1_000_000 };
    // 3 + 15 + 0.3 (read 0.1x) + 3.75 (write 1.25x)
    close(computeCostUsd('m-test', usage, '5m', PRICES), 22.05);
    // 3 + 15 + 0.3 + 6 (write 2x)
    close(computeCostUsd('m-test', usage, '1h', PRICES), 24.3);
    // no TTL known: 5m
    close(computeCostUsd('m-test', usage, null, PRICES), 22.05);
  });

  test('the usage per-TTL split wins over the request TTL', () => {
    const usage = { cache_creation_input_tokens: 2_000_000, cache_creation: { ephemeral_5m_input_tokens: 1_000_000, ephemeral_1h_input_tokens: 1_000_000 } };
    close(computeCostUsd('m-test', usage, '1h', PRICES), 3.75 + 6);
  });

  test('a listed cache-read price overrides the 0.1x default', () => {
    close(computeCostUsd('m-cheap-read', { cache_read_input_tokens: 1_000_000 }, null, PRICES), 0.1);
  });

  test('a model with no price (missing or null) costs null', () => {
    assert.equal(computeCostUsd('claude-unknown-9', { input_tokens: 10 }, null, PRICES), null);
    assert.equal(computeCostUsd('m-null', { input_tokens: 10 }, null, PRICES), null);
    assert.equal(priceFor('m-null', PRICES), null);
  });

  test('zero or missing usage costs 0 for a priced model', () => {
    assert.equal(computeCostUsd('m-test', {}, null, PRICES), 0);
    assert.equal(computeCostUsd('m-test', null, null, PRICES), 0);
    assert.equal(computeCostUsd('m-test', { input_tokens: 0, output_tokens: 0 }, '1h', PRICES), 0);
  });

  test('a dated model id uses its family price (real table)', () => {
    assert.deepEqual(priceFor('claude-haiku-4-5-20251001'), priceFor('claude-haiku-4-5'));
  });
});

describe('helpers', () => {
  test('cacheTtlOf reads cache_control from system, tools and messages', () => {
    assert.equal(cacheTtlOf({ messages: [{ role: 'user', content: 'x' }] }), null);
    assert.equal(cacheTtlOf({ system: [{ type: 'text', text: 's', cache_control: { type: 'ephemeral' } }] }), '5m');
    assert.equal(cacheTtlOf({ tools: [{ name: 't', cache_control: { type: 'ephemeral', ttl: '1h' } }] }), '1h');
    assert.equal(cacheTtlOf({ system: [{ cache_control: { type: 'ephemeral', ttl: '1h' } }], messages: [{ role: 'user', content: [{ type: 'text', text: 'q', cache_control: { type: 'ephemeral' } }] }] }), '5m');
  });
  test('pickUsage keeps the four counts only', () => {
    assert.deepEqual(pickUsage({ input_tokens: 5, output_tokens: 2, service_tier: 'standard' }), { input_tokens: 5, output_tokens: 2, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 });
  });
});

describe('callClaude / streamClaude', () => {
  const realFetch = globalThis.fetch;
  afterEach(() => { globalThis.fetch = realFetch; });

  test('returns the API answer unchanged (status, body, headers), headers and body sent as given', async () => {
    let seen;
    globalThis.fetch = async (url, init) => { seen = { url, init }; return new Response(JSON.stringify({ model: 'm', usage: { input_tokens: 1 } }), { status: 200, headers: { 'content-type': 'application/json', 'request-id': 'req_1' } }); };
    const res = await callClaude({ model: 'claude-haiku-5-5', max_tokens: 5, messages: [] }, { purpose: 't' }, { headers: { 'x-api-key': 'k' } });
    assert.equal(seen.url, 'https://api.anthropic.com/v1/messages');
    assert.equal(seen.init.headers['x-api-key'], 'k');
    assert.equal(JSON.parse(seen.init.body).max_tokens, 5);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('request-id'), 'req_1');
    assert.equal((await res.json()).usage.input_tokens, 1);
  });

  test('an HTTP error is returned as-is for the caller to classify', async () => {
    globalThis.fetch = async () => new Response('{"error":{}}', { status: 429, headers: { 'retry-after': '7' } });
    const res = await callClaude({ model: 'claude-haiku-5-5' }, {}, { headers: {} });
    assert.equal(res.status, 429); assert.equal(res.ok, false); assert.equal(res.headers.get('retry-after'), '7');
  });

  test('a network error is rethrown unchanged (AbortError name kept)', async () => {
    globalThis.fetch = async () => { throw Object.assign(new Error('aborted'), { name: 'AbortError' }); };
    await assert.rejects(callClaude({ model: 'x' }, {}, { headers: {} }), (e) => e.name === 'AbortError');
  });

  test('a stream reaches the caller intact while its usage is read from a copy', async () => {
    const events = [
      { type: 'message_start', message: { model: 'claude-sonnet-5-5', usage: { input_tokens: 10, cache_read_input_tokens: 4 } } },
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 7 } },
    ];
    const sse = events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join('');
    globalThis.fetch = async () => new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    const res = await streamClaude({ model: 'claude-sonnet-5-5', stream: true }, {}, { headers: {} });
    assert.equal(await res.text(), sse);
    const parsed = await readStreamUsage(new Response(sse).body);
    assert.equal(parsed.model, 'claude-sonnet-5-5');
    assert.deepEqual({ i: parsed.usage.input_tokens, r: parsed.usage.cache_read_input_tokens, o: parsed.usage.output_tokens }, { i: 10, r: 4, o: 7 });
  });

  test('a model without a price logs one warning and never throws', async () => {
    const warnings = [];
    setLlmLogger((level, msg) => warnings.push({ level, msg }));
    await logClaudeCall({ ctx: {}, model: 'claude-sonnet-4-5', usage: { input_tokens: 1 } });
    await logClaudeCall({ ctx: {}, model: 'claude-sonnet-4-5', usage: { input_tokens: 1 } });
    assert.equal(warnings.filter((w) => w.level === 'warn' && /claude-sonnet-4-5/.test(w.msg)).length, 1);
  });
});

describe('DataForSEO logging', () => {
  test('dataForSeoEndpoint drops the host, /v3 and task ids so endpoints group', () => {
    assert.equal(dataForSeoEndpoint('https://api.dataforseo.com/v3/serp/google/organic/task_get/regular/03021234-1535-0066-0000-a1b2c3d4e5f6'), 'serp/google/organic/task_get/regular');
    assert.equal(dataForSeoEndpoint('https://api.dataforseo.com/v3/dataforseo_labs/google/ranked_keywords/live'), 'dataforseo_labs/google/ranked_keywords/live');
  });
  test('logDataForSeoCall never throws and returns at once (fire-and-forget)', () => {
    assert.equal(logDataForSeoCall({ url: 'https://api.dataforseo.com/v3/serp/google/organic/task_post', data: { cost: 0.0006, status_code: 20000 } }), null);
    assert.equal(logDataForSeoCall({ url: null, error: new Error('boom') }), null);
  });
});
