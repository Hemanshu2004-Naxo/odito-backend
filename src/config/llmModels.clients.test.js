/**
 * The HTTP clients never send a model that is not Claude Sonnet / Haiku, even one that did not come through a
 * resolver (for example a model stored on an older agent run). fetch is stubbed: no network, no real key.
 */
import { describe, test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

const realFetch = globalThis.fetch;
let calls = 0;
const okBody = { model: 'claude-sonnet-4-6', stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 }, content: [{ type: 'text', text: '{}' }] };

let claudeService; let ClaudeStrategyProvider;
before(async () => {
  process.env.ANTHROPIC_API_KEY = 'sk-ant-test-llm-models';
  globalThis.fetch = async () => { calls += 1; return new Response(JSON.stringify(okBody), { status: 200, headers: { 'content-type': 'application/json' } }); };
  claudeService = (await import('../modules/recommendations/service/claudeService.js')).default;
  ({ ClaudeStrategyProvider } = await import('../modules/social_meta/service/aiStrategy/claudeStrategyProvider.js'));
});
after(() => { globalThis.fetch = realFetch; delete process.env.ANTHROPIC_API_KEY; });
beforeEach(() => { calls = 0; });

describe('HTTP clients: Sonnet / Haiku only', () => {
  test('claudeService._callAPI refuses Opus / Fable before any request', async () => {
    for (const model of ['claude-opus-5-5', 'claude-fable-5-2']) {
      await assert.rejects(claudeService._callAPI('hi', 10, null, { model }), (e) => e.claudeErrorCode === 'CLAUDE_MODEL_NOT_ALLOWED');
    }
    assert.equal(calls, 0);
    assert.equal(claudeService.retryDelayFor({ claudeErrorCode: 'CLAUDE_MODEL_NOT_ALLOWED' }, 1), null, 'never retried');
  });

  test('claudeService._callAPI still sends Sonnet / Haiku models', async () => {
    await claudeService._callAPI('hi', 10, null, { model: 'claude-haiku-5-5' });
    await claudeService._callAPI('hi', 10, null, {});
    assert.equal(calls, 2);
  });

  test('the social strategy provider refuses Opus before any request', async () => {
    const p = new ClaudeStrategyProvider();
    await assert.rejects(
      p.generateStructured({ system: 's', user: 'u', tool: { name: 't', description: 'd', schema: { type: 'object' } }, model: 'claude-opus-5-5' }),
      (e) => e.code === 'CLAUDE_MODEL_NOT_ALLOWED',
    );
    assert.equal(calls, 0);
  });
});
