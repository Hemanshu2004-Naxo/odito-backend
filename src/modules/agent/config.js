import { toolConfig } from './tools/toolConfig.js';

/**
 * Agent change settings. Every value has a safe default; env variables only tune them.
 */
const num = (raw, fallback, { min = 1 } = {}) => {
  const n = Number(raw);
  return Number.isFinite(n) && n >= min ? n : fallback;
};

export function agentConfig(env = process.env) {
  const hour = 60 * 60 * 1000;
  return Object.freeze({
    /** How long an approval stays usable before it expires (default 24 h). */
    approvalTtlMs: num(env.AGENT_APPROVAL_TTL_HOURS, 24) * hour,
    /** How long an unapproved proposal stays open before it expires (default 7 days). */
    proposalTtlMs: num(env.AGENT_PROPOSAL_TTL_HOURS, 24 * 7) * hour,
    /** How long one write or undo may hold its lease before recovery treats the process as dead (default 2 min). */
    leaseMs: num(env.AGENT_CHANGE_LEASE_MS, 2 * 60 * 1000, { min: 1000 }),
    /** Every agent write needs the Odito SEO Bridge at least at this version. No core-REST fallback. */
    minBridgeVersion: '1.5.0',
    /** Expiry + stale-lease sweep interval (default 60 s). Opt-out: AGENT_CHANGE_SCHEDULER_ENABLED=false. */
    sweepIntervalMs: num(env.AGENT_CHANGE_SWEEP_INTERVAL_MS, 60 * 1000, { min: 1000 }),
    schedulerEnabled: env.AGENT_CHANGE_SCHEDULER_ENABLED !== 'false',
  });
}

const int = (raw, fallback, { min = 1, max = Number.MAX_SAFE_INTEGER } = {}) => {
  const n = Number.parseInt(raw, 10);
  return Number.isInteger(n) && n >= min && n <= max ? n : fallback;
};

/**
 * Agent RUN settings (Phase 4: the agent loop). Every value has a safe default; env variables only tune them.
 * Plan caps are not here: they stay in config/plans.js (null = unlimited), read through getAgentAllowance().
 */
export function agentRunConfig(env = process.env) {
  return Object.freeze({
    /** Model for agent runs: AGENT_MODEL, else the platform's CLAUDE_MODEL, else claude-sonnet-4-6 (claudeService's default). */
    model: String(env.AGENT_MODEL || env.CLAUDE_MODEL || 'claude-sonnet-4-6').slice(0, 100),
    /** Model calls per run. */
    maxSteps: int(env.AGENT_MAX_STEPS, 15, { max: 100 }),
    /** Tool calls per run: Phase 3's per-run cap (AGENT_MAX_TOOL_CALLS_PER_RUN, default 40) is the single source. */
    maxToolCalls: toolConfig(env).maxCallsPerRun,
    /** max_tokens for each model call. */
    maxOutputTokens: int(env.AGENT_MAX_OUTPUT_TOKENS, 4096, { min: 256, max: 64_000 }),
    /** Total tokens one run may use: input (uncached + cache read + cache write) + output, summed over its model calls. */
    runTokenBudget: int(env.AGENT_RUN_TOKEN_BUDGET, 300_000, { min: 1000 }),
    /** Wall clock for one run, from the moment it starts running. */
    runTimeoutMs: int(env.AGENT_RUN_TIMEOUT_SECONDS, 600, { min: 10 }) * 1000,
    /** Active (queued or running) runs per project, and in this process. */
    maxConcurrentPerProject: int(env.AGENT_MAX_CONCURRENT_PER_PROJECT, 2),
    maxConcurrentGlobal: int(env.AGENT_MAX_CONCURRENT_GLOBAL, 4),
    /** Tokens one user may spend on agent runs per UTC day (counted in agent_usage_counters). */
    dailyTokenCapPerUser: int(env.AGENT_DAILY_TOKEN_CAP_PER_USER, 2_000_000, { min: 1000 }),
    /** Run starts per user per rolling hour (checked in the database, so it holds across instances). */
    runStartsPerUserPerHour: int(env.AGENT_RUN_STARTS_PER_USER_PER_HOUR, 10),
    /** fix_issues: proposals the server asks for by default, and the most a request may ask for. */
    defaultMaxProposals: int(env.AGENT_DEFAULT_MAX_PROPOSALS, 5, { max: 20 }),
    maxProposalsCeiling: int(env.AGENT_MAX_PROPOSALS_CEILING, 10, { max: 30 }),
    /** custom task text, characters. */
    customTextMaxChars: 1000,
    /** Model-call attempts (429 / 529 / 5xx / timeout / network), the first included. */
    maxModelAttempts: int(env.AGENT_MAX_MODEL_ATTEMPTS, 3, { max: 6 }),
    /** Run lease: renewed every leaseRenewMs while working; recovery treats a lease older than leaseMs as a dead process. */
    leaseMs: int(env.AGENT_RUN_LEASE_MS, 90_000, { min: 5000 }),
    leaseRenewMs: int(env.AGENT_RUN_LEASE_RENEW_MS, 20_000, { min: 1000 }),
    /** Recovery sweep interval. Opt-out: AGENT_RUN_RECOVERY_ENABLED=false. */
    recoveryIntervalMs: int(env.AGENT_RUN_RECOVERY_INTERVAL_MS, 60_000, { min: 1000 }),
    recoveryEnabled: env.AGENT_RUN_RECOVERY_ENABLED !== 'false',
    /** Kill switch for starting runs. */
    runsEnabled: env.AGENT_RUNS_ENABLED !== 'false',
  });
}

/**
 * USD per 1M tokens (Anthropic first-party list prices; cache write = 1.25x input, cache read = 0.1x input unless listed).
 * Used for an ESTIMATE only; unknown models report pricingKnown: false.
 */
export const MODEL_PRICES = Object.freeze({
  'claude-opus-5-5': { input: 4, output: 20, cacheRead: 0.2 },
  'claude-opus-5': { input: 5, output: 25 },
  'claude-opus-4-8': { input: 5, output: 25 },
  'claude-opus-4-7': { input: 5, output: 25 },
  'claude-opus-4-6': { input: 5, output: 25 },
  'claude-sonnet-5-5': { input: 2, output: 10, cacheRead: 0.1 },
  'claude-sonnet-5': { input: 2, output: 10 },
  'claude-sonnet-4-6': { input: 3, output: 15 },
  'claude-haiku-5-5': { input: 0.1, output: 0.5 },
  'claude-haiku-4-5': { input: 1, output: 5 },
  'claude-fable-5-2': { input: 8, output: 40, cacheRead: 0.2 },
});

export function estimateCostUsd(model, { inputTokens = 0, outputTokens = 0, cacheReadTokens = 0, cacheWriteTokens = 0 } = {}) {
  const p = MODEL_PRICES[model];
  if (!p) return { usd: 0, pricingKnown: false };
  const perTok = (rate) => rate / 1_000_000;
  const usd = inputTokens * perTok(p.input) + outputTokens * perTok(p.output)
    + cacheReadTokens * perTok(p.cacheRead ?? p.input * 0.1) + cacheWriteTokens * perTok(p.input * 1.25);
  return { usd: Math.round(usd * 1_000_000) / 1_000_000, pricingKnown: true };
}

export default agentConfig;
