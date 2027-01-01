/**
 * agentLlm — the agent loop's adapter over the EXISTING Claude client (recommendations/service/claudeService.js
 * `_callAPI`, extended with messages/tools/model/signal options). No second client and no second key handling.
 * Tests inject a fake with the same `create()` shape.
 *
 * Retries (per model call, the first attempt included, at most maxAttempts):
 *   429 / 529 / timeout / network  -> claudeService.retryDelayFor (honours Retry-After)
 *   HTTP 5xx                       -> exponential backoff (retryDelayFor does not retry 500-503)
 *   anything else, or a delay that would pass the run's deadline -> no retry
 * Only the MODEL call is ever retried; this module never runs tools.
 */
import claudeService from '../../recommendations/service/claudeService.js';

export const AGENT_LLM_ERROR = Object.freeze({
  NOT_CONFIGURED: 'LLM_NOT_CONFIGURED',
  ABORTED: 'LLM_ABORTED',
  RATE_LIMITED: 'LLM_RATE_LIMITED',
  OVERLOADED: 'LLM_OVERLOADED',
  TIMEOUT: 'LLM_TIMEOUT',
  NETWORK: 'LLM_NETWORK_ERROR',
  SERVER: 'LLM_SERVER_ERROR',
  BAD_REQUEST: 'LLM_BAD_REQUEST',
  // The provider account has no credit left (Anthropic: "credit balance is too low"). Never retried.
  NO_CREDIT: 'LLM_NO_CREDIT',
  AUTH: 'LLM_AUTH_ERROR',
  PROVIDER: 'LLM_PROVIDER_ERROR',
});

export class AgentLlmError extends Error {
  constructor(code, message, extra = {}) { super(message); this.name = 'AgentLlmError'; this.code = code; Object.assign(this, extra); }
}

export function classify(error) {
  const code = error?.claudeErrorCode || error?.message || '';
  if (code === 'CLAUDE_ABORTED') return AGENT_LLM_ERROR.ABORTED;
  if (code === 'CLAUDE_RATE_LIMITED') return AGENT_LLM_ERROR.RATE_LIMITED;
  if (code === 'CLAUDE_OVERLOADED') return AGENT_LLM_ERROR.OVERLOADED;
  if (code === 'CLAUDE_TIMEOUT') return AGENT_LLM_ERROR.TIMEOUT;
  if (code === 'CLAUDE_NETWORK_ERROR') return AGENT_LLM_ERROR.NETWORK;
  if (error?.providerReason === 'credit_balance') return AGENT_LLM_ERROR.NO_CREDIT;
  const m = /^CLAUDE_HTTP_(\d{3})$/.exec(code);
  if (m) {
    const status = Number(m[1]);
    if (status >= 500) return AGENT_LLM_ERROR.SERVER;
    if (status === 401 || status === 403) return AGENT_LLM_ERROR.AUTH;
    return AGENT_LLM_ERROR.BAD_REQUEST;
  }
  return AGENT_LLM_ERROR.PROVIDER;
}

const abortableSleep = (ms, signal) => new Promise((resolve, reject) => {
  if (signal?.aborted) { reject(new AgentLlmError(AGENT_LLM_ERROR.ABORTED, 'The model call was cancelled.')); return; }
  const t = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
  const onAbort = () => { clearTimeout(t); reject(new AgentLlmError(AGENT_LLM_ERROR.ABORTED, 'The model call was cancelled.')); };
  signal?.addEventListener('abort', onAbort, { once: true });
});

/**
 * @param {{ callApi?, retryDelayFor?, isAvailable?, sleep?, maxAttempts?, serverBackoffMs?, maxDelayMs? }} [deps]
 */
export function createAgentLlm({
  callApi = (args) => claudeService._callAPI(null, args.maxTokens, args.requestId, {
    system: args.system, messages: args.messages, tools: args.tools, model: args.model, signal: args.signal, timeoutMs: args.timeoutMs,
    thinking: args.thinking, outputConfig: args.outputConfig, onText: args.onText,
    // Central usage log (src/services/ai/llm.js): the run's ids + step, and which attempt this is (1, 2, ...).
    llmContext: { purpose: 'agent:step', ...(args.llmContext || {}), attempt: args.attempt },
  }),
  retryDelayFor = (error, attempt) => claudeService.retryDelayFor(error, attempt),
  isAvailable = () => claudeService.isAvailable(),
  sleep = abortableSleep,
  maxAttempts = 3,
  serverBackoffMs = 2000,
  maxDelayMs = 30_000,
} = {}) {
  return Object.freeze({
    isAvailable,
    /**
     * One Messages API call with retries. Returns the raw response ({ content, stop_reason, usage, model, ... }).
     * onText(textSoFar) streams the answer while it is written; a retry starts again from ''.
     * @param {{ model, system, tools, messages, maxTokens, signal?, deadline?: number (epoch ms), requestId?, onRetry?, onText? }} args
     */
    async create(args) {
      if (!isAvailable()) throw new AgentLlmError(AGENT_LLM_ERROR.NOT_CONFIGURED, 'The AI provider is not configured.');
      let attempt = 0;
      for (;;) {
        attempt += 1;
        try {
          const remaining = args.deadline ? args.deadline - Date.now() : null;
          return await callApi({ ...args, attempt, timeoutMs: remaining !== null ? Math.max(1000, Math.min(remaining, 120_000)) : undefined });
        } catch (error) {
          if (error instanceof AgentLlmError) throw error;
          const code = classify(error);
          if (code === AGENT_LLM_ERROR.ABORTED || args.signal?.aborted) throw new AgentLlmError(AGENT_LLM_ERROR.ABORTED, 'The model call was cancelled.', { attempts: attempt });
          let delay = code === AGENT_LLM_ERROR.SERVER ? serverBackoffMs * 2 ** (attempt - 1) : retryDelayFor(error, attempt);
          const retryable = delay !== null && delay !== undefined && [AGENT_LLM_ERROR.RATE_LIMITED, AGENT_LLM_ERROR.OVERLOADED, AGENT_LLM_ERROR.TIMEOUT, AGENT_LLM_ERROR.NETWORK, AGENT_LLM_ERROR.SERVER].includes(code);
          if (retryable) delay = Math.min(delay, maxDelayMs);
          const pastDeadline = args.deadline && Date.now() + (delay || 0) >= args.deadline;
          if (!retryable || attempt >= maxAttempts || pastDeadline) {
            // Messages are fixed text: provider details (request ids, bodies) never reach the run record.
            const message = code === AGENT_LLM_ERROR.NO_CREDIT
              ? 'The AI provider account has no credit left.'
              : `The AI provider call failed (${code}) after ${attempt} attempt(s).`;
            throw new AgentLlmError(code, message, { attempts: attempt, retryAfter: error?.retryAfter ?? null });
          }
          args.onText?.('');
          args.onRetry?.({ attempt, code, delayMs: delay });
          await sleep(delay, args.signal);
        }
      }
    },
  });
}

let defaultLlm = null;
export const getAgentLlm = (maxAttempts) => (defaultLlm ||= createAgentLlm({ maxAttempts }));

export default { createAgentLlm, getAgentLlm, AgentLlmError, AGENT_LLM_ERROR, classify };
