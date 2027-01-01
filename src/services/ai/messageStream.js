/**
 * Reads a streamed Messages API answer (server-sent events) into the same message object a non-streamed call returns,
 * and reports the answer text while it is being written. Thinking blocks keep their signature, so the message can be
 * sent back to the API unchanged.
 *
 * onText(text) gets ALL the text written so far (text blocks joined with a new line), not only the newest piece.
 * Throws an error with claudeErrorCode when the API reports an error inside the stream, or when the stream ends early.
 */
const fail = (code) => Object.assign(new Error(code), { claudeErrorCode: code });

const STREAM_ERRORS = Object.freeze({
  overloaded_error: 'CLAUDE_OVERLOADED',
  rate_limit_error: 'CLAUDE_RATE_LIMITED',
  invalid_request_error: 'CLAUDE_HTTP_400',
  authentication_error: 'CLAUDE_HTTP_401',
  permission_error: 'CLAUDE_HTTP_403',
});

export async function readMessageStream(body, { onText = null } = {}) {
  let message = null;
  let finished = false;
  const content = [];
  const toolJson = new Map(); // block index -> streamed JSON fragments of a tool_use input

  const report = () => {
    if (!onText) return;
    // Showing progress must never break the answer itself.
    try { onText(content.filter((b) => b?.type === 'text').map((b) => b.text).join('\n')); } catch { /* ignored */ }
  };

  const onDelta = (index, delta) => {
    const block = content[index];
    if (!block || !delta) return;
    if (delta.type === 'text_delta') { block.text = (block.text || '') + (delta.text || ''); report(); }
    else if (delta.type === 'input_json_delta') toolJson.get(index)?.push(delta.partial_json || '');
    else if (delta.type === 'thinking_delta') block.thinking = (block.thinking || '') + (delta.thinking || '');
    else if (delta.type === 'signature_delta') block.signature = (block.signature || '') + (delta.signature || '');
    else if (delta.type === 'citations_delta') block.citations = [...(block.citations || []), delta.citation];
  };

  const handle = (raw) => {
    const line = raw.split('\n').find((l) => l.startsWith('data:'));
    if (!line) return;
    let ev;
    try { ev = JSON.parse(line.slice(5).trim()); } catch { return; }
    if (ev.type === 'message_start') message = { ...ev.message, usage: { ...(ev.message?.usage || {}) } };
    else if (ev.type === 'content_block_start') {
      content[ev.index] = { ...ev.content_block };
      if (ev.content_block?.type === 'tool_use') toolJson.set(ev.index, []);
    } else if (ev.type === 'content_block_delta') onDelta(ev.index, ev.delta);
    else if (ev.type === 'message_delta' && message) {
      for (const [k, v] of Object.entries(ev.delta || {})) message[k] = v;
      for (const [k, v] of Object.entries(ev.usage || {})) if (v !== null && v !== undefined) message.usage[k] = v;
    } else if (ev.type === 'message_stop') finished = true;
    else if (ev.type === 'error') throw fail(STREAM_ERRORS[ev.error?.type] || 'CLAUDE_HTTP_500');
  };

  const decoder = new TextDecoder();
  const reader = body.getReader();
  let buffer = '';
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer = (buffer + decoder.decode(value, { stream: true })).replace(/\r\n/g, '\n');
      let i;
      while ((i = buffer.indexOf('\n\n')) !== -1) { const raw = buffer.slice(0, i); buffer = buffer.slice(i + 2); handle(raw); }
    }
    if (buffer.trim()) handle(buffer);
  } catch (error) {
    reader.cancel().catch(() => {});
    throw error;
  }
  // The connection closed before the answer was complete: a network failure (retried), never a short answer.
  if (!message || !finished) throw fail('CLAUDE_NETWORK_ERROR');

  for (const [index, parts] of toolJson) {
    const json = parts.join('');
    // Unreadable only when the answer was cut off (max_tokens); such a call is never run.
    try { content[index].input = json ? JSON.parse(json) : (content[index].input || {}); } catch { content[index].input = {}; }
  }
  return { ...message, content: content.filter(Boolean) };
}

export default { readMessageStream };
