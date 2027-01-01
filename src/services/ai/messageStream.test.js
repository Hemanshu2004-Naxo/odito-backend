import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readMessageStream } from './messageStream.js';

const sse = (events) => events.map((e) => `event: ${e.type}\r\ndata: ${JSON.stringify(e)}\r\n\r\n`).join('');
/** The stream cut into n-byte pieces, so events, line ends and multi-byte letters are split across reads. */
const body = (text, n = 7) => {
  const bytes = new TextEncoder().encode(text);
  return new ReadableStream({ start(c) { for (let i = 0; i < bytes.length; i += n) c.enqueue(bytes.slice(i, i + n)); c.close(); } });
};
const start = { type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-haiku-5-5', content: [], stop_reason: null, usage: { input_tokens: 10, cache_read_input_tokens: 4, output_tokens: 1 } } };
const textDelta = (index, text) => ({ type: 'content_block_delta', index, delta: { type: 'text_delta', text } });
const end = (stop_reason) => [{ type: 'message_delta', delta: { stop_reason }, usage: { output_tokens: 22 } }, { type: 'message_stop' }];

describe('readMessageStream', () => {
  test('rebuilds the full message (thinking + signature, text, tool input) and reports the text as it grows', async () => {
    const seen = [];
    const m = await readMessageStream(body(sse([
      start,
      { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'hm' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig' } },
      { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } },
      textDelta(1, 'Café '), { type: 'ping' }, textDelta(1, 'नमस्ते'),
      { type: 'content_block_start', index: 2, content_block: { type: 'tool_use', id: 't1', name: 'read_issues', input: {} } },
      { type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '{"lim' } },
      { type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: 'it":5}' } },
      ...end('tool_use'),
    ])), { onText: (t) => { seen.push(t); throw new Error('a broken listener must not matter'); } });
    assert.deepEqual(m.content, [
      { type: 'thinking', thinking: 'hm', signature: 'sig' },
      { type: 'text', text: 'Café नमस्ते' },
      { type: 'tool_use', id: 't1', name: 'read_issues', input: { limit: 5 } },
    ]);
    assert.equal(m.stop_reason, 'tool_use'); assert.equal(m.model, 'claude-haiku-5-5');
    assert.deepEqual(m.usage, { input_tokens: 10, cache_read_input_tokens: 4, output_tokens: 22 });
    assert.deepEqual(seen, ['Café ', 'Café नमस्ते']);
  });
  test('an error inside the stream and a stream that ends early both throw a code', async () => {
    const code = (events) => readMessageStream(body(sse(events))).then(() => null, (e) => e.claudeErrorCode);
    assert.equal(await code([start, { type: 'error', error: { type: 'overloaded_error' } }]), 'CLAUDE_OVERLOADED');
    assert.equal(await code([start, { type: 'error', error: { type: 'api_error' } }]), 'CLAUDE_HTTP_500');
    assert.equal(await code([start, { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }, textDelta(0, 'half')]), 'CLAUDE_NETWORK_ERROR');
  });
});
