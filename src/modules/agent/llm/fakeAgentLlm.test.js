import '../../../testing/testDbGuard.js'; // refuses odito_dev / remote MongoDB in tests (must stay first)
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import dotenv from 'dotenv';
import mongoose from 'mongoose';

import { createFakeAgentLlm, isFakeLlmEnabled, nextFakeTurn, fakeTitle, fakeDescription, FAKE_MODEL_NAME } from './fakeAgentLlm.js';
import { chooseAgentLlm } from '../service/agentRunner.js';
import { createHarness } from '../testSupport/agentRunHarness.js';
import AgentRun from '../model/AgentRun.js';
import AgentChange from '../model/AgentChange.js';
import AgentRunStep from '../model/AgentRunStep.js';
import { AGENT_TEXT_BOUNDS } from '../tools/writers/seoFieldWriters.js';

// The dev-only fake model: it can never be enabled in production; in dev it drives a REAL run (real registry, real
// change service, fake site) end to end. Throwaway MongoDB (random name, dropped at the end). No network.
describe('production guard', () => {
  test('enabled only with AGENT_FAKE_LLM=true AND NODE_ENV not production', () => {
    assert.equal(isFakeLlmEnabled({ AGENT_FAKE_LLM: 'true', NODE_ENV: 'development' }), true);
    assert.equal(isFakeLlmEnabled({ AGENT_FAKE_LLM: 'true' }), true);
    for (const env of [{ AGENT_FAKE_LLM: 'true', NODE_ENV: 'production' }, { AGENT_FAKE_LLM: 'true', NODE_ENV: 'Production' }, { AGENT_FAKE_LLM: '1' }, { AGENT_FAKE_LLM: 'false' }, {}]) {
      assert.equal(isFakeLlmEnabled(env), false, JSON.stringify(env));
    }
  });
  test('constructing the fake under NODE_ENV=production throws, whatever the flag says', () => {
    assert.throws(() => createFakeAgentLlm({ env: { NODE_ENV: 'production', AGENT_FAKE_LLM: 'true' } }), /cannot run in production/);
  });
  test('the default runner picks the real client in production even with the flag set, and logs the refusal', async () => {
    const logs = [];
    const prod = await chooseAgentLlm({ NODE_ENV: 'production', AGENT_FAKE_LLM: 'true' }, { log: (l, e) => logs.push([l, e]) });
    assert.equal(prod.fake, false);
    assert.equal(prod.llm.fake, undefined);
    assert.deepEqual(logs, [['error', 'agent_fake_llm_refused']]);
    const dev = await chooseAgentLlm({ NODE_ENV: 'development', AGENT_FAKE_LLM: 'true' });
    assert.equal(dev.fake, true);
    assert.equal(dev.model, FAKE_MODEL_NAME);
    assert.equal((await chooseAgentLlm({ NODE_ENV: 'development' })).fake, false);
  });
});

describe('scripted turns', () => {
  test('generated values are plain text inside the Phase 2 bounds', () => {
    for (const url of ['https://shop.example/', 'https://www.naxonify.com/services/white-label-website-design-agency', 'https://a.example/x']) {
      const t = fakeTitle(url); const d = fakeDescription(url);
      assert.ok(t.length >= AGENT_TEXT_BOUNDS.title.min && t.length <= AGENT_TEXT_BOUNDS.title.max, t);
      assert.ok(d.length >= AGENT_TEXT_BOUNDS.meta_description.min && d.length <= AGENT_TEXT_BOUNDS.meta_description.max, d);
      assert.doesNotMatch(t + d, /[<>%\n]/);
    }
  });
  test('first turn reads issues; with no issues it ends without proposing', () => {
    const first = nextFakeTurn([{ role: 'user', content: [{ type: 'text', text: 'task' }] }]);
    assert.equal(first.content.find((b) => b.type === 'tool_use').name, 'read_issues');
    const tu = first.content.find((b) => b.type === 'tool_use');
    const second = nextFakeTurn([
      { role: 'user', content: [{ type: 'text', text: 'task' }] },
      { role: 'assistant', content: first.content },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: tu.id, content: JSON.stringify({ issues: [], returned: 0, total: 0 }) }] },
    ]);
    assert.equal(second.stop_reason, 'end_turn');
  });
  test('earlier chat turns before the newest task do not count as this run\'s turns', () => {
    const turn = nextFakeTurn([
      { role: 'user', content: [{ type: 'text', text: 'EARLIER REQUEST IN THIS CHAT: one' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'answer one' }] },
      { role: 'user', content: [{ type: 'text', text: 'EARLIER REQUEST IN THIS CHAT: two' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'answer two' }] },
      { role: 'user', content: [{ type: 'text', text: 'NEW TASK' }] },
    ]);
    assert.equal(turn.content.find((b) => b.type === 'tool_use')?.name, 'read_issues');
  });
  test('a cancel aborts the fake\'s wait', async () => {
    const llm = createFakeAgentLlm({ env: {}, stepDelayMs: 10_000 });
    const c = new AbortController();
    const p = llm.create({ messages: [], signal: c.signal });
    setTimeout(() => c.abort(), 10);
    await assert.rejects(p, (e) => e.claudeErrorCode === 'CLAUDE_ABORTED');
  });
});

dotenv.config();
const DB_NAME = `odito_agentfake_test_${crypto.randomBytes(4).toString('hex')}`;
let up = false;
before(async () => {
  try {
    await mongoose.connect(process.env.MONGO_URI || 'mongodb://127.0.0.1:27017', { dbName: DB_NAME, serverSelectionTimeoutMS: 1500 });
    await Promise.all([AgentRun.init(), AgentChange.init(), AgentRunStep.init()]);
    up = true;
  } catch { /* skipped */ }
});
after(async () => {
  if (up) { await Promise.all(Object.values(mongoose.models).map((m) => m.init().catch(() => {}))); await mongoose.connection.dropDatabase().catch(() => {}); }
  await mongoose.disconnect().catch(() => {});
});

describe('a fake run end to end (real registry and change service, fake site)', () => {
  test('reads issues, reads the page, proposes title + description, ends with a summary; nothing written', async (t) => {
    if (!up) return t.skip('MongoDB not available');
    const h = createHarness({
      llm: createFakeAgentLlm({ env: {}, stepDelayMs: 5 }),
      issues: [{ issue_code: 'title_too_long', rule_id: 'title_too_long', severity: 'high', category: 'on_page', page_url: 'https://shop.example/services/eye-care', issue_message: 'Title too long', detected_value: '80', expected_value: '50-60' }],
    });
    const { runId } = await h.start();
    await h.runner.waitFor(runId);
    const run = await AgentRun.findById(runId).lean();
    assert.equal(run.status, 'completed', JSON.stringify(run.error));
    assert.equal(run.proposalIds.length, 2);
    assert.match(run.finalSummary, /dev fake run/);
    const changes = await AgentChange.find({ _id: { $in: run.proposalIds } }).lean();
    assert.deepEqual(changes.map((c) => c.tool).sort(), ['meta_description', 'meta_title']);
    assert.ok(changes.every((c) => c.status === 'proposed'));
    assert.deepEqual(h.writes(), []);
  });
});

import { nextFakeAuthorFixTurn } from './fakeAgentLlm.js';
test('Fix with AI chats: previews first, then explains the plan', () => {
  const task = { role: 'user', content: 'Please fix the author photo issue' };
  const first = nextFakeAuthorFixTurn([task]);
  const use = first.content.find((b) => b.type === 'tool_use');
  assert.equal(use.name, 'author_fix_preview');
  const result = { role: 'user', content: [{ type: 'tool_result', tool_use_id: use.id, content: JSON.stringify({ page_url: 'https://a.test/p', status: 'needs_input', approval_required: false, pages_in_this_fix: 2, issues: [{ issue: 'Author photo', status: 'needs_input', needs_from_owner: ['photo'], heading_changes: 0 }] }) }] };
  const second = nextFakeAuthorFixTurn([task, first, result]);
  assert.equal(second.stop_reason, 'end_turn');
  assert.match(second.content[0].text, /Author photo\*\*: needs input \(I need: photo\)/);
  assert.match(second.content[0].text, /1 more page/);
});
