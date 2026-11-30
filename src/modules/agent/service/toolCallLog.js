/**
 * Logs every agent tool call (allowed or refused) to agent_tool_calls and LoggerUtil.
 * The input is SUMMARIZED: strings cut to 200 characters, arrays to 10 items, depth to 4, and the value of any key that
 * looks like a secret or a forbidden field (password, token, secret, key, credentials, projectId, ...) replaced by
 * "[redacted]" — so even a refused call that tried to pass credentials never stores them. No result is stored.
 */
import mongoose from 'mongoose';
import AgentToolCall from '../model/AgentToolCall.js';
import { LoggerUtil } from '../../../utils/LoggerUtil.js';
import { FORBIDDEN_FIELDS, normalizeKey } from '../tools/validation.js';

const REDACT_KEYS = new Set([...FORBIDDEN_FIELDS.map((k) => k.toLowerCase()), 'password', 'passwd', 'token', 'accesstoken', 'refreshtoken', 'secret', 'apikey', 'key', 'authorization', 'cookie']);
const SECRET_LIKE = /(password|secret|token|apikey|authorization|cookie)$/;

export function summarizeInput(value, depth = 0) {
  if (value === null || value === undefined) return value ?? null;
  if (typeof value === 'string') return value.length > 200 ? `${value.slice(0, 200)}…(${value.length})` : value;
  if (typeof value !== 'object') return value;
  if (depth >= 4) return '[…]';
  if (Array.isArray(value)) {
    const items = value.slice(0, 10).map((v) => summarizeInput(v, depth + 1));
    if (value.length > 10) items.push(`…(${value.length} items)`);
    return items;
  }
  const out = {};
  for (const [k, v] of Object.entries(value).slice(0, 30)) {
    const nk = normalizeKey(k);
    out[k.slice(0, 64)] = REDACT_KEYS.has(nk) || SECRET_LIKE.test(nk) ? '[redacted]' : summarizeInput(v, depth + 1);
  }
  return out;
}

export function createToolCallLogger({ Model = AgentToolCall, log = LoggerUtil } = {}) {
  return async function logToolCall({ ctx, tool, kind = null, input, code, durationMs, resultChars }) {
    const record = {
      projectId: mongoose.isValidObjectId(ctx?.projectId) ? ctx.projectId : null,
      userId: mongoose.isValidObjectId(ctx?.userId) ? ctx.userId : null,
      runId: ctx?.runId ? String(ctx.runId).slice(0, 64) : null,
      tool: tool ? String(tool).slice(0, 64) : null,
      kind,
      code,
      durationMs,
      resultChars,
      input: summarizeInput(input),
    };
    log.info?.('agent_tool_call', { runId: record.runId, projectId: record.projectId ? String(record.projectId) : null, tool: record.tool, code, durationMs, resultChars });
    if (record.projectId) await Model.create(record); // a call without a valid project (INVALID_CONTEXT) is logged, not stored
  };
}

export default { createToolCallLogger, summarizeInput };
