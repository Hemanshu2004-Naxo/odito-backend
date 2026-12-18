import '../../../testing/testDbGuard.js'; // refuses odito_dev / remote MongoDB in tests (must stay first)
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import dotenv from 'dotenv';
import mongoose from 'mongoose';
import AgentRun from '../model/AgentRun.js';
import AgentRunStep from '../model/AgentRunStep.js';
import AgentUsageCounter from '../model/AgentUsageCounter.js';
import AgentChange from '../model/AgentChange.js';
import AgentToolCall from '../model/AgentToolCall.js';
import { createHarness, toolUse, text, reply } from '../testSupport/agentRunHarness.js';
import { looksLikeTextToolCall, stripTextToolCalls } from './agentRunner.js';
import { FOCUS_TOOLS } from '../costControls.js';

// A model that WRITES a tool call as text ("<invoke_tool> name: summarize_dataset ...") instead of calling it: the
// text must never become the owner's answer. Seen live 2026-12-18 on a "Summarise my Google reviews" chat.
const SEEN_LIVE = '<invoke_tool>\nname: summarize_dataset\narguments: {"dataset": "reviews"}\n</invoke_tool>';

describe('text tool-call detection (pure)', () => {
  test('detects the live case and other written-out tool call shapes', () => {
    for (const s of [SEEN_LIVE, '<function_calls><invoke name="read_reviews"></invoke></function_calls>', '<tool_call>{"name":"x"}</tool_call>', 'name: read_reviews\narguments: {}']) {
      assert.equal(looksLikeTextToolCall(s), true, s);
    }
  });
  test('plain answers are not flagged', () => {
    for (const s of ['You have 12 reviews, average 4.6 stars. 3 have no reply yet.', 'Use the Reviews page to reply.', '', null]) {
      assert.equal(looksLikeTextToolCall(s), false, String(s));
    }
  });
  test('strip removes the call and keeps real words', () => {
    assert.equal(stripTextToolCalls(SEEN_LIVE), '');
    assert.equal(stripTextToolCalls(`Let me check.\n${SEEN_LIVE}`), 'Let me check.');
  });
  test('review questions get the review datasets the prompt points to', () => {
    for (const n of ['read_reviews', 'summarize_dataset', 'query_dataset', 'list_datasets']) assert.ok(FOCUS_TOOLS.reviews.includes(n), n);
  });
});

dotenv.config();
const DB_NAME = `odito_agentrun_test_${crypto.randomBytes(4).toString('hex')}`;
let up = false;
before(async () => {
  try {
    await mongoose.connect(process.env.MONGO_URI || 'mongodb://127.0.0.1:27017', { dbName: DB_NAME, serverSelectionTimeoutMS: 1500 });
    await Promise.all([AgentRun.init(), AgentRunStep.init(), AgentUsageCounter.init(), AgentChange.init(), AgentToolCall.init()]);
    up = true;
  } catch { /* skipped */ }
});
after(async () => {
  if (up) {
    await Promise.all(Object.values(mongoose.models).map((m) => m.init().catch(() => {})));
    await mongoose.connection.dropDatabase().catch(() => {});
  }
  await mongoose.disconnect().catch(() => {});
});
const skip = (t) => !up && t.skip('local MongoDB not reachable');
const finished = async (h, runId) => { await h.runner.waitFor(runId); return AgentRun.findById(runId).lean(); };

describe('runner: a written-out tool call is never the answer', () => {
  test('asks once for a real tool call, then finishes with the real answer', async (t) => {
    if (skip(t)) return;
    const seen = [];
    const h = createHarness({
      script: [
        () => reply([text(SEEN_LIVE)], 'end_turn'),
        (args) => { seen.push(args); return reply([toolUse('read_issues', { limit: 5 })]); },
        () => reply([text('You have no open issues to report.')], 'end_turn'),
      ],
    });
    const { runId } = await h.start();
    const run = await finished(h, runId);
    assert.equal(run.status, 'completed');
    assert.equal(run.finalSummary, 'You have no open issues to report.');
    const nudge = JSON.stringify(seen[0].messages.at(-1));
    assert.match(nudge, /wrote a tool call as plain text/);
  });

  test('a second written-out call ends with a clean message, never the raw call', async (t) => {
    if (skip(t)) return;
    const h = createHarness({ script: [() => reply([text(SEEN_LIVE)], 'end_turn'), () => reply([text(SEEN_LIVE)], 'end_turn')] });
    const { runId } = await h.start();
    const run = await finished(h, runId);
    assert.equal(run.status, 'completed');
    assert.doesNotMatch(run.finalSummary, /invoke_tool|summarize_dataset/);
    assert.ok(run.finalSummary.length > 0);
  });
});
