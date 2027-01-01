/**
 * Live answer text for one agent run: turns "all the text so far" updates from the model into small socket events.
 *
 *   send({ turn, offset, text })  = replace everything from `offset` on with `text`.
 *
 * Normally only the new piece is sent, at most once per flushMs. Every SNAPSHOT_EVERY-th event carries the whole text
 * (offset 0), so a page opened or reconnected in the middle of an answer catches up within about a second.
 * clean(text) removes what must not be shown (a tool call the model wrote as text).
 */
const SNAPSHOT_EVERY = 20;
const MAX_CHARS = 8000; // the saved answer is cut at the same length

export function createAnswerStream({ send, clean = (t) => t, flushMs = 50 }) {
  let turn = 0; let latest = ''; let sent = ''; let sends = 0; let timer = null;

  const flush = () => {
    clearTimeout(timer); timer = null;
    const text = clean(latest).slice(0, MAX_CHARS);
    if (text === sent) return;
    const whole = !text.startsWith(sent) || sends % SNAPSHOT_EVERY === 0;
    const offset = whole ? 0 : sent.length;
    sends += 1; sent = text;
    send({ turn, offset, text: text.slice(offset) });
  };

  return {
    /** A new model call starts: its text replaces the previous one's. */
    begin(nextTurn) { clearTimeout(timer); timer = null; turn = nextTurn; latest = ''; sent = ''; sends = 0; },
    /** All the text written so far ('' again when a failed call is retried). */
    update(text) { latest = text; if (!timer) { timer = setTimeout(flush, flushMs); timer.unref?.(); } },
    flush,
    /** Nothing more is sent (the run was stopped or the call failed). */
    drop() { clearTimeout(timer); timer = null; },
  };
}

export default { createAnswerStream };
