/** What the browser does with an agent:run:text event (frontend lib/agent/liveAnswer.js), for tests. */
export function applyAnswerPart(prev, { turn, offset, text }) {
  const base = prev?.turn === turn ? prev.text : '';
  if (offset > base.length) return prev;
  return { turn, text: base.slice(0, offset) + text };
}
