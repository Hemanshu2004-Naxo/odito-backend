/**
 * Records one social-media AI Claude call (model, purpose, tokens, estimated cost) in social_ai_calls.
 * Best effort: it never throws and never delays the caller beyond one insert; a failed write is only logged.
 */
import mongoose from 'mongoose';
import { estimateCostUsd } from '../../../agent/config.js';
import SocialAICall, { SOCIAL_AI_CALL_RETENTION_DAYS } from '../../model/SocialAICall.js';

const n = (v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : 0);

/** The record for one call, from the provider's raw usage block (input/output/cache tokens). Pure. */
export function socialAiCallRecord({ model, purpose, usage = {}, ok = true, errorCode = null, attempt = 1, durationMs = 0, at = new Date() }) {
  const tokens = {
    inputTokens: n(usage.input_tokens), outputTokens: n(usage.output_tokens),
    cacheReadTokens: n(usage.cache_read_input_tokens), cacheWriteTokens: n(usage.cache_creation_input_tokens),
  };
  return {
    model: model ? String(model).slice(0, 100) : null,
    purpose: purpose ? String(purpose).slice(0, 80) : null,
    ok: ok === true,
    errorCode: errorCode ? String(errorCode).slice(0, 64) : null,
    attempt, durationMs: n(durationMs), ...tokens,
    costEstimate: estimateCostUsd(model, tokens),
    expiresAt: new Date(at.getTime() + SOCIAL_AI_CALL_RETENTION_DAYS * 24 * 60 * 60 * 1000),
  };
}

export async function recordSocialAiCall(call, { Model = SocialAICall, log = console, isConnected = () => mongoose.connection.readyState === 1 } = {}) {
  // No database (unit tests, scripts): skip, never wait on Mongoose's buffering.
  if (!isConnected()) return;
  try {
    await Model.create(socialAiCallRecord(call));
  } catch (e) {
    log?.warn?.('[SOCIAL_AI] call record failed', e?.message);
  }
}

export default { recordSocialAiCall, socialAiCallRecord };
