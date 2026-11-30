/**
 * Socket.IO progress events for agent runs. Same transport and room as the other long-running features:
 * global.io -> room `project-{projectId}` (joined through server.js's `join-project` handler).
 *
 * Payloads are built from explicit field lists and carry NO site text, tool input, prompts or credentials: the
 * join-project handler currently admits sockets without a token (see the Phase 4 report), so nothing sensitive is sent.
 *   agent:run:status    { runId, status, stopReason, counters, proposals, error.code }
 *   agent:run:step      { runId, index, type, toolName, code, isError, chars }
 *   agent:run:proposal  { runId, changeId, tool, page, field }
 */
export const AGENT_EVENTS = Object.freeze({ status: 'agent:run:status', step: 'agent:run:step', proposal: 'agent:run:proposal' });

const PAGE_MAX = 300;
const str = (v, max = 64) => (typeof v === 'string' ? v.slice(0, max) : null);

export function buildAgentEventPayload(kind, run, extra = {}) {
  const base = { projectId: String(run.projectId), runId: String(run._id ?? run.runId), timestamp: new Date().toISOString() };
  if (kind === 'status') {
    const c = run.counters || {};
    return {
      ...base,
      status: str(run.status, 20),
      stopReason: str(run.stopReason),
      counters: { steps: c.steps || 0, toolCalls: c.toolCalls || 0, inputTokens: c.inputTokens || 0, outputTokens: c.outputTokens || 0 },
      proposals: Array.isArray(run.proposalIds) ? run.proposalIds.length : 0,
      errorCode: str(run.error?.code),
    };
  }
  if (kind === 'step') {
    return {
      ...base,
      index: Number.isInteger(extra.index) ? extra.index : null,
      type: str(extra.type, 20),
      toolName: str(extra.toolName),
      code: str(extra.code),
      isError: extra.isError === true,
      chars: Number.isFinite(extra.chars) ? extra.chars : null,
    };
  }
  if (kind === 'proposal') {
    let page = null;
    try { const u = new URL(extra.page); if (u.protocol === 'http:' || u.protocol === 'https:') page = u.href.slice(0, PAGE_MAX); } catch { /* not a URL */ }
    return { ...base, changeId: str(extra.changeId, 24), tool: str(extra.tool), page, field: str(extra.field, 40) };
  }
  return base;
}

/** Never throws: a missing socket server must not affect a run. */
export function emitAgentEvent(kind, run, extra = {}) {
  try {
    const io = global.io;
    const event = AGENT_EVENTS[kind];
    if (!io || !event || !run?.projectId) return false;
    io.to(`project-${String(run.projectId)}`).emit(event, buildAgentEventPayload(kind, run, extra));
    return true;
  } catch {
    return false;
  }
}

export default { emitAgentEvent, buildAgentEventPayload, AGENT_EVENTS };
