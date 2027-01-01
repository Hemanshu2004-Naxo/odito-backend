import { describe, test, after, before } from 'node:test';
import assert from 'node:assert/strict';
import { createAnswerStream } from './answerStream.js';
import { liveAnswerText } from './agentRunner.js';
import { createAgentLlm } from '../llm/agentLlm.js';
import claudeService from '../../recommendations/service/claudeService.js';

describe('createAnswerStream', () => {
  test('sends only new text, whole text at the start, and starts again after a retry', () => {
    const out = [];
    const s = createAnswerStream({ send: (p) => out.push(p) });
    s.begin(1); s.update('Hi'); s.flush(); s.update('Hi there'); s.flush(); s.flush();
    s.update(''); s.flush(); s.update('Again'); s.flush();
    assert.deepEqual(out, [
      { turn: 1, offset: 0, text: 'Hi' }, { turn: 1, offset: 2, text: ' there' },
      { turn: 1, offset: 0, text: '' }, { turn: 1, offset: 0, text: 'Again' },
    ]);
  });
  test('many updates in one interval are one event; nothing is sent after drop()', async () => {
    const out = [];
    const s = createAnswerStream({ send: (p) => out.push(p), flushMs: 5 });
    s.begin(1); for (const t of ['a', 'ab', 'abc']) s.update(t);
    await new Promise((r) => setTimeout(r, 30));
    assert.deepEqual(out, [{ turn: 1, offset: 0, text: 'abc' }]);
    s.update('abcd'); s.drop();
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(out.length, 1);
  });
  test('a tool call written as text is never shown, not even its first letters', () => {
    const full = 'Let me look.\n<invoke_tool> name: read_issues </invoke_tool>';
    for (let i = 1; i <= full.length; i += 1) assert.ok('Let me look.\n'.startsWith(liveAnswerText(full.slice(0, i))), full.slice(0, i));
    assert.equal(liveAnswerText('Clicks went from 5 to <b>9</b> this week'), 'Clicks went from 5 to <b>9</b> this week');
  });
});

describe('streamed agent model call (stubbed fetch)', () => {
  const real = { fetch: globalThis.fetch, log: console.log, err: console.error, warn: console.warn, key: process.env.ANTHROPIC_API_KEY };
  before(() => { process.env.ANTHROPIC_API_KEY = 'test-key-not-real'; claudeService._keyChecked = false; console.log = console.error = console.warn = () => {}; });
  after(() => {
    globalThis.fetch = real.fetch; console.log = real.log; console.error = real.err; console.warn = real.warn;
    if (real.key === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = real.key;
  });
  const ev = (e) => `data: ${JSON.stringify(e)}\n\n`;
  const head = ev({ type: 'message_start', message: { role: 'assistant', model: 'claude-haiku-5-5', usage: { input_tokens: 3 } } }) + ev({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
  const say = (text) => ev({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } });
  const tail = ev({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 2 } }) + ev({ type: 'message_stop' });
  const sse = (s) => new Response(s, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  const args = { model: 'claude-haiku-5-5', messages: [{ role: 'user', content: 'hi' }], maxTokens: 10 };

  test('text arrives while it is written; a broken stream is retried from an empty text', async () => {
    const bodies = []; const answers = [sse(head + say('Hal')), sse(head + say('Hello ') + say('you') + tail)];
    globalThis.fetch = async (_u, init) => { bodies.push(JSON.parse(init.body)); return answers.shift(); };
    const seen = [];
    const r = await createAgentLlm({ isAvailable: () => true, sleep: async () => {} }).create({ ...args, onText: (t) => seen.push(t) });
    assert.deepEqual(seen, ['Hal', '', 'Hello ', 'Hello you']);
    assert.deepEqual(r.content, [{ type: 'text', text: 'Hello you' }]);
    assert.equal(r.stop_reason, 'end_turn'); assert.equal(r.usage.output_tokens, 2);
    assert.ok(bodies.every((b) => b.stream === true));
  });
  test('Stop in the middle of an answer ends the call as aborted', async () => {
    const controller = new AbortController();
    globalThis.fetch = async (_u, init) => new Response(new ReadableStream({ start(c) {
      c.enqueue(new TextEncoder().encode(head + say('Hal')));
      init.signal.addEventListener('abort', () => c.error(new DOMException('aborted', 'AbortError')));
    } }), { status: 200, headers: { 'content-type': 'text/event-stream' } });
    const p = createAgentLlm({ isAvailable: () => true }).create({ ...args, signal: controller.signal, onText: () => controller.abort() });
    await assert.rejects(p, (e) => e.code === 'LLM_ABORTED');
  });
  test('without onText the request is unchanged (no stream)', async () => {
    let sent;
    globalThis.fetch = async (_u, init) => { sent = JSON.parse(init.body); return new Response(JSON.stringify({ content: [], usage: {} }), { status: 200 }); };
    await createAgentLlm({ isAvailable: () => true }).create(args);
    assert.equal('stream' in sent, false);
  });
});
