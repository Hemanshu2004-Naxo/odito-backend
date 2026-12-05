import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { socialAiCallRecord, recordSocialAiCall } from './socialAiCallLog.js';

describe('socialAiCallLog', () => {
  test('the record carries tokens and the estimated cost from the agent price table', () => {
    const at = new Date('2026-12-01T00:00:00Z');
    const r = socialAiCallRecord({ model: 'claude-sonnet-4-6', purpose: 'emit_strategy', usage: { input_tokens: 1_000_000, output_tokens: 100_000, cache_read_input_tokens: 0 }, at });
    assert.equal(r.inputTokens, 1_000_000); assert.equal(r.outputTokens, 100_000);
    assert.deepEqual(r.costEstimate, { usd: 4.5, pricingKnown: true }); // $3 in + $1.5 out
    assert.equal(r.expiresAt.toISOString(), '2027-05-30T00:00:00.000Z');
    assert.equal(socialAiCallRecord({ model: 'unknown-model', usage: {} }).costEstimate.pricingKnown, false);
  });
  test('no database connected: nothing is written and nothing waits', async () => {
    let created = 0;
    await recordSocialAiCall({ model: 'm' }, { Model: { create: async () => { created += 1; } }, isConnected: () => false });
    assert.equal(created, 0);
    await recordSocialAiCall({ model: 'm' }, { Model: { create: async () => { created += 1; } }, isConnected: () => true });
    assert.equal(created, 1);
  });
});
