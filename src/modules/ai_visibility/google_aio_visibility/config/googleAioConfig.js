/**
 * Google AI Overview Visibility configuration. Server-side only, read lazily from the environment; nothing here can come from a
 * request body or from provider output.
 *
 * QUESTIONS_PER_RUN is a CONSTANT, not configuration: every run asks exactly five questions, so no environment variable, request or
 * stored document can change the number of paid Google SERP requests a run makes.
 */

export const QUESTIONS_PER_RUN = 5; // what a manually approved set asks; also what a run without a recorded count asked
/** Every run stores its own number of questions (its snapshot). These are the bounds. */
export const MIN_QUESTIONS_PER_RUN = 3;
export const MAX_QUESTIONS_PER_RUN = 6;

/** Longest question that is ever sent: Claude's limit (Google allows 700), so one question always fits both. */
export const MAX_QUESTION_LENGTH = 500;

/** The most one run may cost, Google and Claude together. The cap can be changed but never switched off. */
export const DEFAULT_MAX_RUN_COST = 0.4;

/** The two ways a question reaches Google through DataForSEO. A run keeps the one it was created with. */
export const GOOGLE_AIO_ENDPOINTS = Object.freeze({ live: 'serp/google/organic/live/advanced', queue: 'serp/google/organic/task_post' });
export const PRIORITY = Object.freeze({ NORMAL: 1, HIGH: 2 });

const num = (v, dflt, { min = 0 } = {}) => {
  const n = Number(v);
  return Number.isFinite(n) && n >= min && v !== '' && v != null ? n : dflt;
};
const posInt = (v, dflt) => {
  const n = Math.floor(num(v, dflt, { min: 1 }));
  return n >= 1 ? n : dflt;
};
const bool = (v, dflt) => {
  if (v == null || String(v).trim() === '') return dflt;
  return ['true', '1', 'on', 'yes'].includes(String(v).trim().toLowerCase());
};

export function getGoogleAioConfig(env = process.env) {
  const depth = Math.min(100, posInt(env.GOOGLE_AIO_VISIBILITY_DEPTH, 10));
  const cap = num(env.GOOGLE_AIO_VISIBILITY_MAX_RUN_COST, DEFAULT_MAX_RUN_COST);
  return Object.freeze({
    // Nothing paid happens until an operator opts in.
    enabled: bool(env.GOOGLE_AIO_VISIBILITY_ENABLED, false),

    // ── provider request (server-chosen) ──
    // depth is the number of organic results requested. The AI Overview sits above them, so the smallest page keeps the task cheap.
    depth,
    // false = DataForSEO returns an ai_overview item only when it is cached. true asks it to load the overview asynchronously
    // (+$0.002 per request, refunded by the provider when no overview element comes back). Default on.
    loadAsyncAiOverview: bool(env.GOOGLE_AIO_VISIBILITY_LOAD_ASYNC, true),
    timeoutMs: posInt(env.GOOGLE_AIO_VISIBILITY_TIMEOUT_MS, 90_000),
    // queue (default) = DataForSEO task queue: 12 of 12 answered first time in the test, results survive a restart, cheaper.
    // live = one long request per question (the earlier method), kept as a manual fallback.
    method: String(env.GOOGLE_AIO_VISIBILITY_METHOD || '').trim().toLowerCase() === 'live' ? 'live' : 'queue',
    queue: Object.freeze({
      firstPollMs: Object.freeze({ high: 20_000, normal: 60_000 }),
      pollMs: Object.freeze({ high: 10_000, normal: 30_000 }),
      // How long a worker keeps a run open while waiting. After that the run is parked and picked up again by the sweep.
      holdMs: Object.freeze({ high: 240_000, normal: 0 }),
      maxWaitMs: Object.freeze({ high: 45 * 60_000, normal: 3 * 3_600_000 }),
      // A post without an answer is looked up by its tag this long before it may be posted again. The provider's list lags: in a real
      // kill test the last of five high-priority tasks appeared after 111 s; the normal queue is slower.
      confirmGraceMs: Object.freeze({ high: 15 * 60_000, normal: 60 * 60_000 }),
      notFoundGraceMs: 10 * 60_000,
      repostDelayMs: 60_000,
      maxReposts: 2,
      getConcurrency: 5,
      minParkMs: 30_000,
      outageBackoffMs: Object.freeze([60_000, 120_000, 300_000, 600_000, 900_000, 1_800_000]),
      outageGiveUpMs: 24 * 3_600_000,
    }),
    // Retries are for TRANSIENT transport failures only (429 / 5xx / timeout / network). An absent AI Overview is never retried.
    maxRetries: Math.min(2, Math.floor(num(env.GOOGLE_AIO_VISIBILITY_MAX_RETRIES, 1))),
    retryBaseDelayMs: posInt(env.GOOGLE_AIO_VISIBILITY_RETRY_BASE_DELAY_MS, 2_000),
    retryMaxDelayMs: posInt(env.GOOGLE_AIO_VISIBILITY_RETRY_MAX_DELAY_MS, 20_000),
    costUnit: (env.GOOGLE_AIO_VISIBILITY_COST_UNIT || 'USD').trim().slice(0, 20),

    // ── concurrency (PER PROCESS) ──
    maxConcurrentQuestions: posInt(env.GOOGLE_AIO_VISIBILITY_MAX_CONCURRENT_QUESTIONS, 2),
    maxConcurrentRuns: posInt(env.GOOGLE_AIO_VISIBILITY_MAX_CONCURRENT_RUNS, 2),
    maxGlobalRunning: posInt(env.GOOGLE_AIO_VISIBILITY_MAX_GLOBAL_RUNNING, 4),

    // ── lease / recovery ──
    leaseMs: posInt(env.GOOGLE_AIO_VISIBILITY_LEASE_MS, 180_000),
    maxClaims: posInt(env.GOOGLE_AIO_VISIBILITY_MAX_CLAIMS, 3),
    sweepCron: (env.GOOGLE_AIO_VISIBILITY_SWEEP_CRON || '* * * * *').trim(),
    sweepEnabled: bool(env.GOOGLE_AIO_VISIBILITY_SWEEP_ENABLED, true),

    // ── cost and abuse controls (off by default, like the other visibility features) ──
    limitsEnabled: bool(env.GOOGLE_AIO_VISIBILITY_LIMITS_ENABLED, false),
    maxRunsPerProjectPerDay: posInt(env.GOOGLE_AIO_VISIBILITY_MAX_RUNS_PER_PROJECT, 3),
    // Always on: a paid request is sent only when its reserve still fits under this. 0 or an invalid value means the default, never "no cap".
    maxRunCost: cap > 0 ? cap : DEFAULT_MAX_RUN_COST,
    // Reserved before each Google request. Highest price measured at depth 10 is $0.006; every further 10 results adds $0.002.
    callReserve: Math.round((0.008 + 0.002 * (Math.ceil(depth / 10) - 1)) * 1e6) / 1e6,

    evidenceRetentionDays: Math.floor(num(env.AI_VISIBILITY_EVIDENCE_RETENTION_DAYS, 365)),
  });
}

export default { getGoogleAioConfig, QUESTIONS_PER_RUN, GOOGLE_AIO_ENDPOINTS };
