import { test, describe, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import * as m from './llmModels.js';

const warnings = [];
beforeEach(() => { warnings.length = 0; m._setWarnForTests((msg) => warnings.push(msg)); });
after(() => m._setWarnForTests(null));

const HAIKU = 'claude-haiku-5-5';
const RESOLVERS = ['agentSimple', 'agentStandard', 'agentComplex', 'agentLegacy', 'recommendations', 'investigation', 'weeklyTasks',
  'campaignGenerate', 'campaignEdit', 'campaignOptimize', 'socialStrategy', 'socialCalendar', 'socialConcept', 'googleAio'];

describe('llmModels: every Claude call uses Haiku 5.5 (owner decision 2026-12-05)', () => {
  test('every resolver defaults to claude-haiku-5-5, with no warning', () => {
    for (const r of RESOLVERS) assert.equal(m[r]({}), HAIKU, r);
    assert.equal(m.agentForced({}), null);
    assert.equal(warnings.length, 0);
  });

  test('every DEFAULT_MODELS entry is claude-haiku-5-5', () => {
    for (const [k, v] of Object.entries(m.DEFAULT_MODELS)) assert.equal(v, HAIKU, k);
  });

  test('claude-haiku-5-5 set in any variable is accepted', () => {
    const env = {
      CLAUDE_MODEL: HAIKU, AGENT_MODEL_SIMPLE: HAIKU, AGENT_MODEL_STANDARD: HAIKU, AGENT_MODEL_COMPLEX: HAIKU, WEEKLY_TASKS_MODEL: HAIKU,
      CLAUDE_CAMPAIGN_MODEL: HAIKU, CLAUDE_EDIT_MODEL: HAIKU, CLAUDE_OPTIMIZATION_MODEL: HAIKU, SOCIAL_AI_STRATEGY_MODEL: HAIKU,
      SOCIAL_AI_CALENDAR_MODEL: HAIKU, SOCIAL_AI_CONCEPT_MODEL: HAIKU, GOOGLE_AIO_CLAUDE_MODEL: `  ${HAIKU}  `,
    };
    for (const r of RESOLVERS) assert.equal(m[r](env), HAIKU, r);
    assert.equal(m.agentForced({ AGENT_MODEL: ` ${HAIKU} ` }), HAIKU);
    assert.equal(warnings.length, 0);
  });

  test('Sonnet, older Haiku, Opus, Fable, Mythos and anything else are refused and fall back to Haiku 5.5', () => {
    const bad = ['claude-sonnet-5-5', 'claude-sonnet-4-6', 'claude-sonnet-5', 'claude-haiku-4-5', 'claude-opus-5-5', 'claude-fable-5-2', 'Claude-Mythos-1', 'gpt-4.1-mini'];
    for (const v of bad) {
      assert.equal(m.recommendations({ CLAUDE_MODEL: v }), HAIKU, v);
      assert.equal(m.agentComplex({ AGENT_MODEL_COMPLEX: v }), HAIKU, v);
      assert.equal(m.googleAio({ GOOGLE_AIO_CLAUDE_MODEL: v }), HAIKU, v);
    }
    assert.match(warnings[0], /\[LLM_MODELS\] model "claude-sonnet-5-5" refused for recommendations: only claude-haiku-5-5 is allowed/);
  });

  test('there is no override: ALLOW_PREMIUM_MODELS (or anything else) does not let another model through', () => {
    const env = { ALLOW_PREMIUM_MODELS: 'true', AGENT_MODEL_COMPLEX: 'claude-opus-5-5', CLAUDE_MODEL: 'claude-sonnet-5-5' };
    assert.equal(m.agentComplex(env), HAIKU);
    assert.equal(m.recommendations(env), HAIKU);
  });

  test('a refused AGENT_MODEL is dropped (null), so each task type uses its own (Haiku) model', () => {
    assert.equal(m.agentForced({ AGENT_MODEL: 'claude-sonnet-5-5' }), null);
    assert.equal(m.agentLegacy({ AGENT_MODEL: 'claude-sonnet-5-5' }), HAIKU);
    assert.equal(m.agentSimple({ AGENT_MODEL_SIMPLE: 'bad model!' }), HAIKU);
  });

  test('the warning is logged once per feature + model, not on every call', () => {
    for (let i = 0; i < 3; i += 1) m.agentComplex({ AGENT_MODEL_COMPLEX: 'claude-opus-5-5' });
    m.agentSimple({ AGENT_MODEL_SIMPLE: 'claude-opus-5-5' });
    assert.equal(warnings.length, 2);
  });

  test('assertAllowedModel (HTTP clients) returns claude-haiku-5-5 and throws CLAUDE_MODEL_NOT_ALLOWED for anything else', () => {
    assert.equal(m.assertAllowedModel(HAIKU), HAIKU);
    for (const bad of ['claude-sonnet-5-5', 'claude-sonnet-4-6', 'claude-haiku-4-5', 'claude-opus-5-5', 'claude-fable-5-2', 'claude-mythos-1', '', null, 'x']) {
      assert.throws(() => m.assertAllowedModel(bad), (e) => e.claudeErrorCode === 'CLAUDE_MODEL_NOT_ALLOWED' && e.message === 'CLAUDE_MODEL_NOT_ALLOWED');
    }
  });
});
