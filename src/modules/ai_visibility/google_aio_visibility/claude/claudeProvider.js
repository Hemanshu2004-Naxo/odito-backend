import { DataForSeoService } from '../../../ranking/services/DataForSeoService.js';
import { createLimiter } from '../../../ranking/services/serpDevices.js';
import { computeRetryDelayMs } from '../provider/googleAioProvider.js';
import { GoogleAioProviderError, GOOGLE_AIO_ERROR } from '../provider/providerErrors.js';
import { getClaudeConfig } from './claudeConfig.js';
import { toClaudeError } from './claudeErrors.js';
import { buildClaudeRequest } from './claudeRequestBuilder.js';
import { parseClaudeResponse } from './claudeResponseParser.js';

/**
 * Claude provider: ONE question = ONE paid LLM Responses request (plus bounded retries of transient transport failures). Same shape
 * as the Google AI Overview provider: requestBuilder (body), DataForSeoService.postClaudeLlmResponsesLive (transport), responseParser
 * (validation + answer and sources), claudeErrors (classification). A malformed response is a failed question, never a guess.
 */

const defaultSleep = (ms) => new Promise((r) => setTimeout(r, ms));
let limiter = null;
let limiterSize = 0;
function getLimiter(size) {
  if (!limiter || limiterSize !== size) { limiter = createLimiter(size); limiterSize = size; }
  return limiter;
}

/**
 * @param {{question:string, countryIso?:string|null, city?:string|null}} input
 * @param {{config?:object, send?:Function, sleep?:Function, random?:Function, beforeRetry?:() => Promise<boolean>}} [deps]
 * @returns {Promise<object>} parsed answer + { request: <body sent>, attempts, attemptLog, durationMs }
 * @throws {GoogleAioProviderError} with a CLAUDE_* code and .attempts = number of requests actually sent
 */
export async function fetchClaudeResponse({ question, countryIso = null, city = null }, deps = {}) {
  const config = deps.config || getClaudeConfig();
  const send = deps.send || ((body, opts) => DataForSeoService.postClaudeLlmResponsesLive(body, opts));
  const sleep = deps.sleep || defaultSleep;
  const random = deps.random || Math.random;
  const body = buildClaudeRequest({ question, countryIso, city, config });

  return getLimiter(config.maxConcurrent)(async () => {
    const maxAttempts = 1 + Math.max(0, config.maxRetries);
    const started = Date.now();
    let lastError = null;
    // One entry per request actually sent: what happened, how long it took. No body, no headers, no credentials.
    const attemptLog = [];
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      const t0 = Date.now();
      try {
        const data = await send(body, { timeoutMs: config.timeoutMs });
        const parsed = parseClaudeResponse(data);
        attemptLog.push({ attempt, outcome: 'ok', httpStatus: 200, providerCode: 20000, cost: parsed.cost ?? null, durationMs: Date.now() - t0 });
        const paidBefore = attemptLog.reduce((t, a) => t + (a.outcome === 'ok' ? 0 : a.cost ?? 0), 0);
        return { ...parsed, cost: typeof parsed.cost === 'number' ? Math.round((parsed.cost + paidBefore) * 1e6) / 1e6 : null, request: body, attempts: attempt, attemptLog, durationMs: Date.now() - started };
      } catch (raw) {
        const error = toClaudeError(raw);
        error.attempts = attempt;
        attemptLog.push({ attempt, outcome: error.code, httpStatus: error.httpStatus, providerCode: error.providerCode, providerMessage: error.providerMessage, cost: error.cost, durationMs: Date.now() - t0 });
        error.attemptLog = attemptLog;
        error.durationMs = Date.now() - started;
        lastError = error;
        if (!error.retryable || attempt >= maxAttempts || (deps.beforeRetry && !(await deps.beforeRetry()))) throw error;
        await sleep(computeRetryDelayMs(error, attempt, config, random));
      }
    }
    throw lastError || toClaudeError(new GoogleAioProviderError(GOOGLE_AIO_ERROR.UNEXPECTED));
  });
}

export default { fetchClaudeResponse };
