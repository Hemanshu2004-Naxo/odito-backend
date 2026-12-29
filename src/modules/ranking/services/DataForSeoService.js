import axios from 'axios';
import { randomUUID } from 'crypto';
import { resolveSerpDepth, DEFAULT_SERP_DEVICE, resolveSerpDevice, createLimiter } from './serpDevices.js';
import {
  classifyDataForSeoError, computeBackoffMs, parseEnvelope, readRetryConfig, resolveMaxAttempts, DFS_TASK_CODES,
} from './dataForSeoRetry.js';
import {
  ORGANIC_ACCEPTED_TASK_CODES, ORGANIC_OUTCOMES, assessOrganicOutcome, summarizeOrganicResponse, toSerpMeta,
} from './serpResponseOutcome.js';

import { buildStepDownPlan, formatLocationCoordinate, resolveKeywordDepth, runStepDown, toScanParams } from './serpStepDown.js';
import mongoose from 'mongoose';
import { logDataForSeoCall } from '../../../services/ai/llm.js';
import { isStandardWorkerActive } from '../standard/serpStandardWorker.js';

import { providerFor, fallbackToLive } from '../standard/config.js';
import { fetchSerpViaStandard } from '../standard/serpStandardFetcher.js';

const BASE_URL = 'https://api.dataforseo.com/v3';

const ENDPOINTS = {
  KEYWORD_SUGGESTIONS: `${BASE_URL}/dataforseo_labs/google/keyword_suggestions/live`,
  KEYWORD_IDEAS:       `${BASE_URL}/dataforseo_labs/google/keyword_ideas/live`,
  RELATED_KEYWORDS:    `${BASE_URL}/dataforseo_labs/google/related_keywords/live`,
  // Keyword rank checks (getSerpOrganic, every step-down step): Live REGULAR. Items are organic / paid / featured_snippet only; the other
  // SERP features are listed in result[].item_types but not returned. Only type === 'organic' counts toward a ranking (serpRankCalculator).
  SERP_ORGANIC_REGULAR: `${BASE_URL}/serp/google/organic/live/regular`,
  // Google AI Overview Visibility only (postGoogleOrganicLiveAdvanced): Live ADVANCED, which carries the ai_overview element.
  SERP_ORGANIC_ADVANCED: `${BASE_URL}/serp/google/organic/live/advanced`,
  MAPS:                `${BASE_URL}/serp/google/maps/live/advanced`,
  // Backlinks: referring domains (live). Used by the Referring Domains page (modules/dataforseo-api/domain_overview, sections referring-domains / rd-*).
  BACKLINKS_REFERRING_DOMAINS: `${BASE_URL}/backlinks/referring_domains/live`,
  // Domain Overview page (modules/dataforseo-api/domain_overview): four Labs endpoints + the backlinks summary.
  LABS_DOMAIN_RANK_OVERVIEW:       `${BASE_URL}/dataforseo_labs/google/domain_rank_overview/live`,
  LABS_HISTORICAL_RANK_OVERVIEW:   `${BASE_URL}/dataforseo_labs/google/historical_rank_overview/live`,
  LABS_RANKED_KEYWORDS:            `${BASE_URL}/dataforseo_labs/google/ranked_keywords/live`,
  LABS_COMPETITORS_DOMAIN:         `${BASE_URL}/dataforseo_labs/google/competitors_domain/live`,
  // My Competitors enrichment: the keywords BOTH the project and one competitor rank for (head-to-head, one competitor per call).
  LABS_DOMAIN_INTERSECTION:        `${BASE_URL}/dataforseo_labs/google/domain_intersection/live`,
  // Tracked Keywords details: one keyword's volume, 12-month volume, KD, intent, CPC, competition, bids and SERP features.
  LABS_KEYWORD_OVERVIEW:           `${BASE_URL}/dataforseo_labs/google/keyword_overview/live`,
  // Competitors page, Compare section.
  LABS_BULK_TRAFFIC_ESTIMATION:   `${BASE_URL}/dataforseo_labs/google/bulk_traffic_estimation/live`,
  BACKLINKS_SUMMARY:              `${BASE_URL}/backlinks/summary/live`,
  // Backlinks page: the individual links.
  BACKLINKS_LIST:                 `${BASE_URL}/backlinks/backlinks/live`,
  // Top Pages page: one row per page of the domain, with its link summary.
  BACKLINKS_DOMAIN_PAGES:         `${BASE_URL}/backlinks/domain_pages/live`,
  // Anchors page: one row per anchor text.
  BACKLINKS_ANCHORS:              `${BASE_URL}/backlinks/anchors/live`,
  // Google AI Overview Visibility: the same approved questions asked to Claude with web search (AI Optimization, LLM Responses, Live).
  CLAUDE_LLM_RESPONSES:           `${BASE_URL}/ai_optimization/claude/llm_responses/live`,
};

function getAuthHeader() {
  const login    = process.env.DATAFORSEO_LOGIN    || '';
  const password = process.env.DATAFORSEO_PASSWORD || '';
  if (!login || !password) {
    console.warn('[DATAFORSEO] DATAFORSEO_LOGIN or DATAFORSEO_PASSWORD is not set');
  }
  return `Basic ${Buffer.from(`${login}:${password}`).toString('base64')}`;
}

function makeHeaders() {
  return { Authorization: getAuthHeader(), 'Content-Type': 'application/json' };
}

// Bounds how many organic SERP requests Odito has in flight at once. A scan of
// N keywords now issues 2N organic requests (desktop + mobile); this keeps that
// from becoming an unbounded burst against the provider.
const serpLimiter = createLimiter(parseInt(process.env.DATAFORSEO_SERP_MAX_CONCURRENT, 10) || 6);

/**
 * Build the organic SERP request body for one device. Pure — exported for tests.
 * Throws UNSUPPORTED_SERP_DEVICE for anything other than "desktop" | "mobile".
 */
export function buildSerpOrganicPayload(keyword, locationCode, languageCode, device = DEFAULT_SERP_DEVICE, { depth = resolveSerpDepth(), locationCoordinate = null } = {}) {
  const config = resolveSerpDevice(device);
  // location_coordinate REPLACES location_code (the API takes one location field); used only by the last step-down attempt.
  const location = locationCoordinate ? { location_coordinate: locationCoordinate } : { location_code: locationCode };
  // Desktop sends no device / os: DataForSEO's default is desktop (windows), the one position Odito tracks since 2026-12-04.
  return [{
    keyword,
    ...location,
    language_code: languageCode,
    depth,
    ...(config.device === 'desktop' ? {} : { device: config.device, os: config.os }),
  }];
}

const flagOff = (raw) => ['false', '0', 'off', 'no'].includes(String(raw ?? '').trim().toLowerCase());
const flagOn = (raw) => ['true', '1', 'on', 'yes'].includes(String(raw ?? '').trim().toLowerCase());

/** Organic rank check: the first request + at most 3 retries (only after a transient error), waiting these delays before each retry. */
export const SERP_MAX_REQUESTS = 4;
export const SERP_RETRY_DELAYS_MS = Object.freeze([2_000, 5_000, 10_000]);

/**
 * Which provider path a request takes. A scan a user is waiting for (row Refresh, Add keyword, onboarding / keyword-research checks)
 * is always Live; a background / scheduled scan is always Standard (cheaper, no one waiting); everything else keeps the configured
 * DATAFORSEO_SERP_MODE behaviour.
 */
const LIVE_TRIGGERS = new Set(['manual_rescan', 'manual_add', 'manual_check']);
export function serpPathFor(trigger, { keyword, locationCode, languageCode }) {
  if (LIVE_TRIGGERS.has(trigger)) return 'live';
  if (trigger === 'background') return 'standard';
  return providerFor({ keyword, locationCode, languageCode });
}

const DEFAULT_BASE_DELAY_MS = 2_000;

function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}

/**
 * ONE authenticated POST plus the response-envelope checks, no retry. Shared by post() below (flat retry, unchanged
 * behaviour) and by callers that run their own retry policy (e.g. the ChatGPT LLM Responses provider).
 *
 * Throws on DataForSEO API-level errors (status_code !== 20000) and on task-level errors (tasks[0].status_code !== 20000),
 * attaching the provider codes (apiStatusCode / taskStatusCode) so callers can classify without parsing messages.
 * Network/HTTP errors are axios errors: err.response.status, err.response.headers, err.code are intact.
 *
 * `acceptTaskCodes`: task codes that mean "the task completed" for this caller (e.g. 40106 partial results for organic
 * SERPs) — returned as data instead of thrown. Every other caller keeps the strict 20000-only behaviour.
 * The returned object carries non-enumerable `dfsHttpStatus`.
 */
async function postOnce(url, payload, { timeoutMs = 60_000, acceptTaskCodes = null } = {}) {
  let response;
  try {
    response = await axios.post(url, payload, {
      headers: makeHeaders(),
      timeout: timeoutMs,
    });
  } catch (error) {
    logDataForSeoCall({ url, error });
    throw error;
  }

  let data;
  try { data = parseEnvelope(response.data); } catch (error) { logDataForSeoCall({ url, error }); throw error; }
  // Central usage log (src/services/ai/llm.js): one llm_calls row per request, costUsd = the envelope's `cost`.
  // A failed task inside an OK envelope (e.g. 40101) is logged with its task code too, so the usage row shows the error.
  const loggedTaskCode = data?.tasks?.[0]?.status_code;
  const loggedTaskFailed = loggedTaskCode != null && loggedTaskCode !== DFS_TASK_CODES.OK && !acceptTaskCodes?.has(loggedTaskCode);
  logDataForSeoCall({ url, data, error: data?.status_code !== 20000 ? { apiStatusCode: data?.status_code } : loggedTaskFailed ? { apiStatusCode: loggedTaskCode } : null });
  Object.defineProperty(data, 'dfsHttpStatus', { value: response.status ?? null, enumerable: false });

  if (data?.status_code !== 20000) {
    throw Object.assign(
      new Error(`DataForSEO API error: ${data?.status_message ?? 'unknown'} (code ${data?.status_code})`),
      { isApiError: true, apiStatusCode: data?.status_code, apiStatusMessage: typeof data?.status_message === 'string' ? data.status_message.slice(0, 300) : null }
    );
  }

  // The envelope's own status_code can be 20000 ("Ok.") while the
  // individual task still failed — every caller in this codebase sends
  // exactly one task per request, so tasks[0] is checked directly
  // (matches actual usage; no need to iterate). A task-level failure
  // (e.g. 40201 "temporarily paused for unusual activity" on the
  // account) carries result: null. Without this check, that null was
  // silently treated as a successful-but-empty response — downstream,
  // RankingParserService._collectAllItems() turns a non-array `result`
  // into `[]`, which is indistinguishable from "the keyword was
  // searched and the target domain genuinely wasn't found". Caught
  // here instead, before any parsing happens.
  const task = data?.tasks?.[0];
  if (task && task.status_code !== DFS_TASK_CODES.OK && !acceptTaskCodes?.has(task.status_code)) {
    throw Object.assign(
      new Error(`DataForSEO task error: ${task.status_message ?? 'unknown'} (code ${task.status_code})`),
      {
        isApiError: true, isTaskError: true, taskStatusCode: task.status_code,
        taskStatusMessage: typeof task.status_message === 'string' ? task.status_message.slice(0, 300) : null,
        taskId: typeof task.id === 'string' ? task.id : null,
        taskCost: typeof task.cost === 'number' ? task.cost : null,
      }
    );
  }

  return data;
}

/** One structured line per attempt. No credentials, no request body, no response body beyond a short summary. */
function logAttempt(fields, { failed = true } = {}) {
  (failed ? console.warn : console.log)(`[DATAFORSEO_ATTEMPT] ${JSON.stringify(fields)}`);
}

/**
 * POST with classified retry (see dataForSeoRetry.js).
 *
 * Retried (exponential backoff + jitter, at most `maxRetries` attempts, further bounded by DATAFORSEO_MAX_ATTEMPTS):
 *   network / timeout errors, HTTP 408/429/5xx, malformed (non-JSON) bodies, and provider errors that are transient by
 *   code range or message (e.g. task 40101 "Internal SE Server Error").
 * Thrown immediately, never retried: 401/402/403 and other 4xx, and provider errors that cannot succeed as sent
 *   (auth, credits, paused account, invalid fields). Every attempt may be billed, so a permanent error is never repeated.
 *
 * A successful response is returned as-is and is never re-requested. `dfsAttempts` (non-enumerable) on the returned object
 * and `attempts` on a thrown error tell the caller how many requests this call used.
 *
 * Every retry of a live endpoint is a NEW provider task (new task id). DataForSEO bills completed tasks only, so a retried
 * 40101/40103 is not a duplicate charge; a completed task (20000, or an accepted 40102/40106) is never resubmitted.
 * `logContext` (e.g. { requestId, device }) is added to every attempt line so one logical request can be followed across
 * its attempts.
 */
async function post(url, payload, {
  timeoutMs = 60_000, maxRetries = 3, retryDelayMs = DEFAULT_BASE_DELAY_MS, acceptTaskCodes = null, logContext = null,
} = {}) {
  const cfg         = readRetryConfig();
  const maxAttempts = resolveMaxAttempts(maxRetries, cfg.maxAttemptsCap);
  const baseDelayMs = cfg.baseDelayMs ?? retryDelayMs;
  const endpoint    = url.split('/v3/')[1];
  let lastError, lastVerdict;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const startedAt = Date.now();
    try {
      console.log(`[DATAFORSEO] POST attempt ${attempt}/${maxAttempts} | ${endpoint}`);

      const data = await postOnce(url, payload, { timeoutMs, acceptTaskCodes });
      Object.defineProperty(data, 'dfsAttempts', { value: attempt, enumerable: false });
      if (logContext) {
        const task = data?.tasks?.[0];
        logAttempt({
          ...logContext, endpoint, attempt, maxAttempts, kind: 'completed', retryable: false, willRetry: false, delayMs: 0,
          httpStatus: data.dfsHttpStatus ?? null, providerCode: task?.status_code ?? null, taskId: task?.id ?? null,
          cost: task?.cost ?? null, durationMs: Date.now() - startedAt,
        }, { failed: false });
      }
      return data;

    } catch (err) {
      lastError = err;
      const verdict = classifyDataForSeoError(err, { extraRetryableCodes: cfg.extraRetryableCodes });
      lastVerdict = verdict;
      const willRetry = verdict.retryable && attempt < maxAttempts;
      const delayMs   = willRetry
        ? computeBackoffMs(attempt, { baseDelayMs, maxDelayMs: cfg.maxDelayMs, retryAfterMs: verdict.retryAfterMs })
        : 0;

      logAttempt({
        ...(logContext || {}), endpoint, attempt, maxAttempts, kind: verdict.kind, retryable: verdict.retryable, willRetry, delayMs,
        httpStatus: verdict.httpStatus, providerCode: verdict.providerCode, taskId: err.taskId ?? null,
        durationMs: Date.now() - startedAt, message: String(err.message ?? '').slice(0, 200),
      });

      if (!verdict.retryable) {
        if (verdict.kind === 'auth' && !err.isApiError) throw Object.assign(new Error('DataForSEO authentication failed — check DATAFORSEO_LOGIN and DATAFORSEO_PASSWORD'), { attempts: attempt, errorKind: verdict.kind });
        if (verdict.kind === 'credits')                 throw Object.assign(new Error('DataForSEO account has insufficient credits'), { attempts: attempt, errorKind: verdict.kind });
        throw Object.assign(err, { attempts: attempt, errorKind: verdict.kind });
      }

      if (willRetry) await sleep(delayMs);
    }
  }

  // Retries exhausted. Provider-reported errors keep their own message (callers and the stored scan error read it);
  // transport errors keep the historical "failed after N attempts" wrapper.
  if (lastError?.isApiError) {
    throw Object.assign(lastError, { attempts: maxAttempts, errorKind: lastVerdict?.kind, retryExhausted: true });
  }
  throw Object.assign(
    new Error(`DataForSEO failed after ${maxAttempts} attempts: ${lastError?.message}`),
    { attempts: maxAttempts, errorKind: lastVerdict?.kind, retryExhausted: true, response: lastError?.response, code: lastError?.code }
  );
}

export const DataForSeoService = {
  /**
   * Keyword suggestions for a seed query (legacy — kept for backward compatibility).
   */
  getKeywordSuggestions(keyword, locationCode, languageCode) {
    console.log(`[DATAFORSEO] getKeywordSuggestions | keyword="${keyword}" | loc=${locationCode}`);
    const payload = [{
      keyword,
      location_code:        locationCode,
      language_code:        languageCode,
      limit:                10,
      include_seed_keyword: true,
      include_serp_info:    false,
    }];
    return post(ENDPOINTS.KEYWORD_SUGGESTIONS, payload, { timeoutMs: 30_000, maxRetries: 2, retryDelayMs: 2_000 });
  },

  /**
   * Keyword ideas for onboarding generate-keywords flow.
   * Uses dataforseo_labs/google/keyword_ideas/live — combines suggestions,
   * related keywords, and co-occurrence data for broader, higher-intent results.
   * Handles city-prefixed seeds ("software company Nashik") better than
   * keyword_suggestions/live which degrades on specific phrases.
   */
  getKeywordIdeas(keyword, locationCode, languageCode) {
    console.log(`[DATAFORSEO] getKeywordIdeas | keyword="${keyword}" | loc=${locationCode}`);
    const payload = [{
      keyword,
      location_code:        locationCode,
      language_code:        languageCode,
      limit:                50,
      include_seed_keyword: true,
      include_serp_info:    false,
    }];
    return post(ENDPOINTS.KEYWORD_IDEAS, payload, { timeoutMs: 30_000, maxRetries: 2, retryDelayMs: 2_000 });
  },

  /**
   * Related keywords (keyword research async job pipeline).
   */
  getRelatedKeywords(keyword, locationCode, languageCode, depth = 2, limit = 50) {
    console.log(`[DATAFORSEO] getRelatedKeywords | keyword="${keyword}" | loc=${locationCode}`);
    const payload = [{
      keyword,
      location_code: locationCode,
      language_code: languageCode,
      depth,
      limit,
    }];
    return post(ENDPOINTS.RELATED_KEYWORDS, payload, { timeoutMs: 60_000, maxRetries: 3, retryDelayMs: 2_000 });
  },

  /**
   * Google organic SERP for domain ranking check. Live requests go to serp/google/organic/live/regular; the Standard queue posts to
   * task_post and reads task_get/regular (serpStandardClient), so both paths return the same Regular result shape.
   *
   * Live path (2026-12-04, single-position scan): the FIRST request is depth 100 and a successful scan is exactly that one request.
   * Only a transient failure (task 40101, HTTP 5xx, 50000-range codes, timeout, network) moves to the error fallback: at most 3 retries,
   * each smaller (depth 30 -> 10 -> 10 with GPS coordinates when context.coordinate is known, else depth 10 again), waiting
   * 2 s / 5 s / 10 s before them (SERP_RETRY_DELAYS_MS). Permanent errors (auth, credits, invalid request) are never retried.
   * The Standard queue is no longer a step of this plan (DATAFORSEO_SERP_STEPDOWN_STANDARD=true restores it).
   * DATAFORSEO_MAX_ATTEMPTS caps the number of Live requests.
   * Path: a manual trigger ('manual_rescan' | 'manual_add' | 'manual_check') -> Live; 'background' -> Standard; otherwise
   * DATAFORSEO_SERP_MODE (see serpPathFor).
   *
   * @param {string} keyword
   * @param {number} locationCode
   * @param {string} languageCode
   * @param {{ device?: 'desktop'|'mobile', context?: { trigger?: string, coordinate?: { lat: number, lng: number }, projectId?: any, keywordId?: any } }} [options]
   * @throws UNSUPPORTED_SERP_DEVICE for any other device value (no request sent).
   *
   * The returned data carries non-enumerable dfsAttempts, dfsSerpMeta and dfsScanParams (the effective params: method, depth,
   * location mode, step, attempts, cost). A thrown error carries attempts, stepsTried, cost and scanParams.
   */
  async getSerpOrganic(keyword, locationCode, languageCode, { device = DEFAULT_SERP_DEVICE, context = {} } = {}) {
    resolveSerpDevice(device); // an unsupported device fails before any request is sent or task recorded
    const configuredDepth = resolveKeywordDepth(keyword, resolveSerpDepth(), process.env, { brandName: context?.brandName ?? null });
    const path = serpPathFor(context?.trigger, { keyword, locationCode, languageCode });

    // Standard as the PRIMARY path (background scans, or DATAFORSEO_SERP_MODE=standard). Same output shape as Live, so nothing downstream
    // changes. Live only if explicitly enabled (DATAFORSEO_SERP_FALLBACK_TO_LIVE) after Standard has FINALLY failed. Never both at once.
    if (path === 'standard') {
      try {
        const data = await fetchSerpViaStandard({ keyword, locationCode, languageCode, device, context, depth: configuredDepth });
        const scanParams = toScanParams({ step: { method: 'standard', depth: configuredDepth, locationMode: 'code', step: 1 }, attempts: data.dfsAttempts ?? 1, cost: data?.tasks?.[0]?.cost ?? null, configuredDepth });
        Object.defineProperty(data, 'dfsScanParams', { value: scanParams, enumerable: false });
        return data;
      } catch (err) {
        if (!(err?.standardFinal === true && fallbackToLive())) {
          err.scanParams ??= toScanParams({ step: { method: 'standard', depth: configuredDepth, locationMode: 'code', step: 1 }, attempts: err.attempts ?? 1, cost: 0, configuredDepth });
          throw err;
        }
        console.warn(`[DATAFORSEO_STANDARD_FALLBACK] device=${device} | keyword="${keyword}" | reason=${err.code ?? err.message} | falling back to Live once`);
      }
    }

    const endpointPath = ENDPOINTS.SERP_ORGANIC_REGULAR.split('/v3/')[1];
    const cfg = readRetryConfig();
    const coordinate = flagOff(process.env.DATAFORSEO_SERP_COORDINATE_STEP) ? null : formatLocationCoordinate(context?.coordinate);
    // The Standard step is OFF unless DATAFORSEO_SERP_STEPDOWN_STANDARD=true (2026-12-04: one Live call per keyword, no Standard
    // fallback). When on, it also needs its MongoDB task store AND a worker that collects the task.
    const standardStep = path === 'live' && flagOn(process.env.DATAFORSEO_SERP_STEPDOWN_STANDARD)
      && mongoose.connection?.readyState === 1 && isStandardWorkerActive();
    // context.maxSteps bounds the plan further (e.g. 1 = exactly one request, no retry).
    const maxSteps = Number.isInteger(context?.maxSteps) && context.maxSteps >= 1 ? context.maxSteps : null;
    const maxLive = Math.min(resolveMaxAttempts(SERP_MAX_REQUESTS, cfg.maxAttemptsCap), maxSteps ?? SERP_MAX_REQUESTS);
    const plan = buildStepDownPlan({ depth: configuredDepth, coordinate, maxLiveSteps: maxLive, standard: false });
    // 1 request + up to 3 retries: without a business coordinate the step-down has only 100 -> 30 -> 10, so the last retry repeats depth 10.
    while (plan.length < maxLive) plan.push({ ...plan[plan.length - 1], step: plan.length + 1 });
    if (standardStep && !maxSteps) plan.push({ method: 'standard', depth: configuredDepth, locationMode: 'code', step: plan.length + 1 });
    const requestId = randomUUID();

    console.log(`[DATAFORSEO] getSerpOrganic | keyword="${keyword}" | loc=${locationCode} | device=${device}`);
    console.log(
      `[DATAFORSEO_ORGANIC_REQUEST] keyword="${keyword}" | locationCode=${locationCode} | endpoint=${endpointPath} | device=${device} | ` +
      `language=${languageCode} | depth=${configuredDepth} | trigger=${context?.trigger ?? 'unspecified'} | ` +
      `plan=${plan.map((s) => `${s.method}:${s.depth}:${s.locationMode}`).join('>')}`
    );
    console.log(`[DATAFORSEO_CALL] type=organic | device=${device} | keyword="${keyword}" | timestamp=${new Date().toISOString()}`);

    const startedAt = Date.now();
    try {
      const run = await runStepDown(plan, {
        // 40102 (no search results) and 40106 (partial results) are COMPLETED tasks: accepted as data, never resubmitted.
        runLive: (step) => serpLimiter(() => postOnce(
          ENDPOINTS.SERP_ORGANIC_REGULAR,
          buildSerpOrganicPayload(keyword, locationCode, languageCode, device, { depth: step.depth, locationCoordinate: step.locationMode === 'coordinate' ? coordinate : null }),
          { timeoutMs: 90_000, acceptTaskCodes: ORGANIC_ACCEPTED_TASK_CODES },
        )),
        runStandard: (step) => fetchSerpViaStandard(
          { keyword, locationCode, languageCode, device, context, depth: step.depth },
          // An interactive caller does not wait for the queue by default: the task is recorded and collected by the worker; an identical
          // request reuses its result (no second purchase). DATAFORSEO_SERP_STEPDOWN_STANDARD_WAIT_MS lets it wait.
          { waitMs: Math.max(1, Number.parseInt(process.env.DATAFORSEO_SERP_STEPDOWN_STANDARD_WAIT_MS, 10) || 1) },
        ),
        classify: (e) => classifyDataForSeoError(e, { extraRetryableCodes: cfg.extraRetryableCodes }),
        stepDelayMs: cfg.baseDelayMs ?? SERP_RETRY_DELAYS_MS[0],
        // 2 s before retry 1, 5 s before retry 2, 10 s before retry 3 (DATAFORSEO_RETRY_BASE_DELAY_MS, when set, replaces them all; tests).
        stepDelaysMs: cfg.baseDelayMs ? null : SERP_RETRY_DELAYS_MS,
        log: (f) => logAttempt({ requestId, device, endpoint: f.method === 'standard' ? 'serp/google/organic/task_post' : endpointPath, maxAttempts: plan.length, ...f }, { failed: f.outcome !== 'ok' }),
      });
      const data = run.data;
      const depth = run.step.depth;
      // A Standard envelope already carries its own (non-configurable) dfsAttempts; scanParams.attempts counts the steps.
      if (run.step.method !== 'standard') Object.defineProperty(data, 'dfsAttempts', { value: run.attempts, enumerable: false });
      const scanParams = toScanParams({ step: run.step, attempts: run.attempts, cost: run.cost, configuredDepth });
      Object.defineProperty(data, 'dfsScanParams', { value: scanParams, enumerable: false });
      const responseTimeMs = Date.now() - startedAt;
      // requested_depth is the depth of the request that ANSWERED, so the page says "checked top 10" after a step-down, never "top 100".
      const summary = summarizeOrganicResponse(data, { httpStatus: data.dfsHttpStatus, requestedDepth: depth });
      const outcome = assessOrganicOutcome(summary);

      console.log(
        `[DATAFORSEO_ORGANIC_RESPONSE] device=${device} | status=${data?.status_code} | outcome=${outcome} | ` +
        `responseTimeMs=${responseTimeMs} | tasksCount=${data?.tasks?.length ?? 0} | resultCount=${summary.resultLength} | ` +
        `method=${scanParams.method} | depth=${depth} | locationMode=${scanParams.location_mode} | step=${scanParams.step}/${plan.length} | cost=${scanParams.cost}`
      );
      console.log(`[DATAFORSEO_ORGANIC_RESPONSE_SHAPE] ${JSON.stringify({ requestId, device, attempts: run.attempts, outcome, scanParams, ...summary })}`);

      if (outcome === ORGANIC_OUTCOMES.PARTIAL_WITHOUT_RESULTS) {
        // A completed task with nothing usable in it: a failed scan (previous ranks preserved downstream), not "not found".
        throw Object.assign(
          new Error(`DataForSEO task error: partial results with no organic items returned (code ${DFS_TASK_CODES.PARTIAL})`),
          {
            isApiError: true, isTaskError: true, taskStatusCode: DFS_TASK_CODES.PARTIAL, taskId: summary.taskId,
            attempts: run.attempts, errorKind: 'partial_results', serpMeta: toSerpMeta(summary, outcome), scanParams,
          }
        );
      }

      if (!data.dfsSerpMeta) Object.defineProperty(data, 'dfsSerpMeta', { value: toSerpMeta(summary, outcome), enumerable: false });
      return data;
    } catch (err) {
      const responseTimeMs = Date.now() - startedAt;
      const lastStep = err.stepsTried?.[err.stepsTried.length - 1] ?? plan[0];
      err.scanParams ??= toScanParams({ step: lastStep, attempts: err.attempts ?? 1, cost: err.cost ?? 0, configuredDepth });
      // Never swallowed — logged for visibility, then rethrown unchanged so
      // the caller (processKeyword, seoOnboardingController.js) still sees
      // the real failure and records it as scan_error rather than silently
      // deriving rank=null from an empty result.
      console.error(
        `[DATAFORSEO_ORGANIC_ERROR] device=${device} | message="${err.message}" | ` +
        `status=${err.response?.status ?? (err.isTaskError ? 'task_error' : 'unknown')} | ` +
        `taskStatusCode=${err.taskStatusCode ?? 'null'} | kind=${err.errorKind ?? 'unknown'} | attempts=${err.attempts ?? 'null'} | ` +
        `retryExhausted=${err.retryExhausted === true} | responseTimeMs=${responseTimeMs} | ` +
        `steps=${(err.stepsTried ?? []).map((s) => `${s.method}:${s.depth}:${s.locationMode}=${s.outcome}`).join('>') || 'none'} | ` +
        `responseBodySummary="${JSON.stringify(err.response?.data ?? {}).slice(0, 200)}"`
      );
      throw err;
    }
  },

  /**
   * Google Maps SERP for local business rank. Completely separate endpoint/
   * request from getSerpOrganic above — see the "STEP 6" call-flow
   * investigation notes for why the two must never be conflated.
   */
  async getMapsResults(keyword, locationCode, languageCode) {
    const endpointPath = ENDPOINTS.MAPS.split('/v3/')[1];

    console.log(`[DATAFORSEO] getMapsResults | keyword="${keyword}" | loc=${locationCode}`);
    console.log(
      `[DATAFORSEO_MAPS_REQUEST] keyword="${keyword}" | locationCode=${locationCode} | endpoint=${endpointPath}`
    );
    console.log(`[DATAFORSEO_CALL] type=maps | keyword="${keyword}" | timestamp=${new Date().toISOString()}`);

    const payload = [{
      keyword,
      location_code: locationCode,
      language_code: languageCode,
      depth:         100,
    }];
    return post(ENDPOINTS.MAPS, payload, { timeoutMs: 60_000, maxRetries: 3, retryDelayMs: 5_000 });
  },

  /**
   * Google Organic SERP Live Advanced for AI Overview Visibility: ONE attempt, no retry here (every request is billed; the caller owns
   * the retry policy). `body` is the single task object; it is wrapped in the array the API expects. 40106 (completed with partial results,
   * billed) is returned, not thrown: the caller decides whether the overview in it is usable. Neither the request (it carries
   * the question) nor credentials are logged. Errors keep err.response, err.code, err.apiStatusCode and err.taskStatusCode.
   */
  postGoogleOrganicLiveAdvanced(body, { timeoutMs = 90_000 } = {}) {
    return postOnce(ENDPOINTS.SERP_ORGANIC_ADVANCED, [body], { timeoutMs, acceptTaskCodes: new Set([DFS_TASK_CODES.PARTIAL]) });
  },

  /**
   * Claude LLM Responses (live): ONE attempt, no retry here (every request is billed; the caller owns the retry policy). `body` is the single
   * task object ({ user_prompt, model_name, max_output_tokens, temperature, web_search ... }); it is wrapped in the array the API expects.
   * Neither the prompt nor credentials are logged. Errors keep err.response, err.code, err.apiStatusCode and err.taskStatusCode.
   */
  postClaudeLlmResponsesLive(body, { timeoutMs = 120_000 } = {}) {
    return postOnce(ENDPOINTS.CLAUDE_LLM_RESPONSES, [body], { timeoutMs });
  },

  /**
   * Backlinks Referring Domains (live): ONE attempt, no retry — every call is billed, and the user can rerun the check.
   * `body` is the single task object ({ target, limit, offset, order_by }); it is wrapped in the array the API expects.
   * Errors keep err.response (HTTP status / headers), err.code, err.apiStatusCode and err.taskStatusCode for classification.
   */
  postBacklinksReferringDomains(body, { timeoutMs = 60_000 } = {}) {
    return postOnce(ENDPOINTS.BACKLINKS_REFERRING_DOMAINS, [body], { timeoutMs });
  },

  /**
   * The Domain Overview calls (all "live", all billed): ONE attempt each, no retry here — the cache layer and the user's Retry
   * button own that decision. `body` is the single task object; it is wrapped in the array the API expects. Errors keep
   * err.response, err.code, err.apiStatusCode and err.taskStatusCode for classification.
   */
  postDomainRankOverview(body, { timeoutMs = 60_000 } = {}) {
    return postOnce(ENDPOINTS.LABS_DOMAIN_RANK_OVERVIEW, [body], { timeoutMs });
  },
  postHistoricalRankOverview(body, { timeoutMs = 60_000 } = {}) {
    return postOnce(ENDPOINTS.LABS_HISTORICAL_RANK_OVERVIEW, [body], { timeoutMs });
  },
  postRankedKeywords(body, { timeoutMs = 60_000 } = {}) {
    return postOnce(ENDPOINTS.LABS_RANKED_KEYWORDS, [body], { timeoutMs });
  },
  postCompetitorsDomain(body, { timeoutMs = 60_000 } = {}) {
    return postOnce(ENDPOINTS.LABS_COMPETITORS_DOMAIN, [body], { timeoutMs });
  },
  postDomainIntersection(body, { timeoutMs = 60_000 } = {}) {
    return postOnce(ENDPOINTS.LABS_DOMAIN_INTERSECTION, [body], { timeoutMs });
  },
  postKeywordOverview(body, { timeoutMs = 60_000 } = {}) {
    return postOnce(ENDPOINTS.LABS_KEYWORD_OVERVIEW, [body], { timeoutMs });
  },
  postBulkTrafficEstimation(body, { timeoutMs = 60_000 } = {}) {
    return postOnce(ENDPOINTS.LABS_BULK_TRAFFIC_ESTIMATION, [body], { timeoutMs });
  },
  postBacklinksList(body, { timeoutMs = 60_000 } = {}) {
    return postOnce(ENDPOINTS.BACKLINKS_LIST, [body], { timeoutMs });
  },
  postBacklinksDomainPages(body, { timeoutMs = 60_000 } = {}) {
    return postOnce(ENDPOINTS.BACKLINKS_DOMAIN_PAGES, [body], { timeoutMs });
  },
  postBacklinksAnchors(body, { timeoutMs = 60_000 } = {}) {
    return postOnce(ENDPOINTS.BACKLINKS_ANCHORS, [body], { timeoutMs });
  },
  postBacklinksSummary(body, { timeoutMs = 60_000 } = {}) {
    return postOnce(ENDPOINTS.BACKLINKS_SUMMARY, [body], { timeoutMs });
  },

};
