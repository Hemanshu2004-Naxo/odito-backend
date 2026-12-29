import { callClaude } from '../../../services/ai/llm.js';
import { computeCostUsd } from '../../../config/modelPrices.js';
import { assertAllowedModel } from '../../../config/llmModels.js';

/**
 * One direct Claude request with a JSON answer, for the profile and the questions (never for answers that are measured: those go through
 * DataForSEO). Retries only what can pass by itself. Throws a code-only error; `cost` is always the sum of every attempt.
 */
const HEADERS = (key) => ({ 'content-type': 'application/json', 'x-api-key': key, 'anthropic-version': '2023-06-01' });
const WEB_SEARCH_PRICE = 0.01;
const RETRY = new Set([408, 429, 500, 502, 503, 504, 529]);

export class AutoClaudeError extends Error {
  constructor(code, { retryable = false, cost = 0 } = {}) { super(code); this.name = 'AutoClaudeError'; this.code = code; this.retryable = retryable; this.cost = cost; }
}

export const costOf = (model, usage) => (computeCostUsd(model, usage || {}) || 0) + (usage?.server_tool_use?.web_search_requests || 0) * WEB_SEARCH_PRICE;

const defaultSend = (env) => async (body, { ctx, signal }) => {
  // Tests script this; the real one is refused under the test runner so a missing stub can never be billed.
  if (process.env.NODE_TEST_CONTEXT) throw new AutoClaudeError('REFUSED_IN_TESTS');
  const key = env.ANTHROPIC_API_KEY || env.CLAUDE_API_KEY || '';
  if (!key) throw new AutoClaudeError('CLAUDE_NOT_CONFIGURED');
  const res = await callClaude(body, ctx, { headers: HEADERS(key), signal });
  return { status: res.status, data: await res.json().catch(() => null) };
};

function parseJson(data) {
  const text = (data?.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('');
  const from = text.indexOf('{');
  if (from < 0) return null;
  try { return JSON.parse(text.slice(from, text.lastIndexOf('}') + 1)); } catch { return null; }
}

/** @returns {Promise<{ parsed: object, cost: number, attempts: number, model: string, raw: object }>} */
export async function askJson(body, { ctx = {}, timeoutMs, attempts = 2, env = process.env, send = defaultSend(env), sleep = (ms) => new Promise((r) => { setTimeout(r, ms); }), beforeSend = null } = {}) {
  assertAllowedModel(body.model);
  let cost = 0;
  let last = 'CLAUDE_FAILED';
  let retryable = true;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    if (attempt > 1) await sleep(2_000); // eslint-disable-line no-await-in-loop
    if (beforeSend) await beforeSend(attempt); // eslint-disable-line no-await-in-loop
    let res;
    try {
      res = await send(body, { ctx: { ...ctx, attempt }, signal: AbortSignal.timeout(timeoutMs) }); // eslint-disable-line no-await-in-loop
    } catch (error) {
      if (error instanceof AutoClaudeError) throw error;
      last = error?.name === 'TimeoutError' || error?.name === 'AbortError' ? 'CLAUDE_TIMEOUT' : 'CLAUDE_NETWORK';
      continue;
    }
    cost += costOf(body.model, res.data?.usage);
    if (res.status !== 200) {
      last = res.status === 401 || res.status === 403 ? 'CLAUDE_AUTH_FAILED' : res.status === 429 ? 'CLAUDE_RATE_LIMITED' : RETRY.has(res.status) ? 'CLAUDE_UNAVAILABLE' : 'CLAUDE_REJECTED';
      if (!RETRY.has(res.status)) { retryable = false; break; }
      continue;
    }
    const parsed = parseJson(res.data);
    if (parsed) return { parsed, cost, attempts: attempt, model: res.data?.model || body.model, raw: res.data };
    last = res.data?.stop_reason === 'refusal' ? 'CLAUDE_REFUSED' : 'CLAUDE_BAD_OUTPUT';
    if (last === 'CLAUDE_REFUSED') { retryable = false; break; }
  }
  throw new AutoClaudeError(last, { retryable, cost });
}

export default { askJson, costOf, AutoClaudeError };
