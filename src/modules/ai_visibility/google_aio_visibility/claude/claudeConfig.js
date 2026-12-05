import { getGoogleAioConfig } from '../config/googleAioConfig.js';
import { googleAio } from '../../../../config/llmModels.js';

/**
 * Claude LLM Responses configuration (DataForSEO AI Optimization, Claude, Live). Server-side only, read lazily from the environment;
 * nothing here can come from a request body or from provider output.
 *
 * Claude is an OPT-IN add-on to a Google AI Overview run: when the run asks for it, every one of its five questions is also sent to
 * Claude with web search on, so one run makes five extra paid requests. `allowed` is the operator's kill switch (default on): with it
 * off, a run that asks for Claude is simply run without it.
 */

export const CLAUDE_ENDPOINT = 'https://api.dataforseo.com/v3/ai_optimization/claude/llm_responses/live';
export const CLAUDE_ENDPOINT_PATH = 'ai_optimization/claude/llm_responses/live';

const num = (v, dflt, { min = -Infinity, max = Infinity } = {}) => {
  const n = Number(v);
  return v !== '' && v != null && Number.isFinite(n) && n >= min && n <= max ? n : dflt;
};
const posInt = (v, dflt) => {
  const n = Math.floor(num(v, dflt, { min: 1 }));
  return n >= 1 ? n : dflt;
};
const bool = (v, dflt) => {
  if (v == null || String(v).trim() === '') return dflt;
  return ['true', '1', 'on', 'yes'].includes(String(v).trim().toLowerCase());
};

export function getClaudeConfig(env = process.env) {
  const base = getGoogleAioConfig(env);
  return Object.freeze({
    allowed: bool(env.GOOGLE_AIO_CLAUDE_ENABLED, true),
    // The same model the Postman check used. Changing it is an operator decision (price and behaviour differ per model).
    modelName: googleAio(env), // GOOGLE_AIO_CLAUDE_MODEL -> claude-haiku-5-5 (config/llmModels.js)
    maxOutputTokens: Math.floor(num(env.GOOGLE_AIO_CLAUDE_MAX_OUTPUT_TOKENS, 1500, { min: 100, max: 4096 })),
    // Not sent unless set: Claude Haiku 5.5 rejects a non-default temperature.
    temperature: num(env.GOOGLE_AIO_CLAUDE_TEMPERATURE, null, { min: 0, max: 1 }),
    // Web search is what makes Claude return source links (annotations); without it there is nothing to count as a citation.
    webSearch: bool(env.GOOGLE_AIO_CLAUDE_WEB_SEARCH, true),
    // A web-searching answer takes ~10-20 s; the default leaves room for a slow one.
    timeoutMs: posInt(env.GOOGLE_AIO_CLAUDE_TIMEOUT_MS, 120_000),
    maxRetries: base.maxRetries,
    retryBaseDelayMs: base.retryBaseDelayMs,
    retryMaxDelayMs: base.retryMaxDelayMs,
    costUnit: base.costUnit,
    maxConcurrent: posInt(env.GOOGLE_AIO_CLAUDE_MAX_CONCURRENT, base.maxConcurrentQuestions),
    // Shared with the Google part of the run: once the KNOWN cost of the whole run reaches this, no further question is sent.
    maxRunCost: base.maxRunCost,
  });
}

export default { getClaudeConfig, CLAUDE_ENDPOINT, CLAUDE_ENDPOINT_PATH };
