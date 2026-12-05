/**
 * Weekly Tasks configuration (design: docs/weekly-tasks-design.md, §9 overrides).
 *
 * Plan-tier caps are constants for now (user decision 2026-11-30): every plan gets DEFAULT_PLAN_LIMITS until a tier
 * overrides it in PLAN_LIMITS. Env values only tune operational knobs, never billing.
 */
import { weeklyTasks } from '../../config/llmModels.js';
const num = (v, fallback) => {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
};

export const RULES_VERSION = 'weekly-rules-2026-11-30.1';
export const GENERATOR_VERSION = 'weekly-gen-1';

/** Per plan tier. Keys match config/plans.js plan ids; anything not listed uses DEFAULT_PLAN_LIMITS. */
export const DEFAULT_PLAN_LIMITS = Object.freeze({
  appliedTasksPerDay: 5,     // auto tasks applied per site per rolling 24 h
  appliedTasksPerWeek: 15,   // per site per rolling 7 days
  fieldWritesPerDay: 50,     // individual field writes per site per rolling 24 h
  llmTokensPerPlan: 20000,   // used by the LLM layer (a later step)
});
export const PLAN_LIMITS = Object.freeze({});

export function planLimitsFor(planId) {
  return { ...DEFAULT_PLAN_LIMITS, ...(planId && PLAN_LIMITS[planId] ? PLAN_LIMITS[planId] : {}) };
}

/**
 * Relaxed freshness for DEVELOPMENT data only (local crawls are often weeks old). Off by default; ignored when
 * NODE_ENV=production. Production defaults (crawl 14 d, GBP posts 3 d, ranks 8 d) never change because of it.
 */
export const DEV_FRESHNESS = Object.freeze({ crawlDays: 60, gbpDays: 7, ranksDays: 30, scDays: 30 });
export function devFreshnessOn(env = process.env) {
  return env.WEEKLY_TASKS_DEV_FRESHNESS === 'true' && env.NODE_ENV !== 'production';
}

export function weeklyConfig(env = process.env) {
  const dev = devFreshnessOn(env);
  return Object.freeze({
    devFreshness: dev,
    enabled: env.WEEKLY_TASKS_ENABLED !== 'false',
    autofixEnabled: env.WEEKLY_TASKS_AUTOFIX_ENABLED !== 'false',
    defaultTimezone: env.WEEKLY_TASKS_DEFAULT_TIMEZONE || 'UTC',
    maxTasks: 7,
    minTasks: 5,
    // Freshness limits in days (design §2.3). GBP posts and reviews share gbpDays.
    freshness: Object.freeze(dev ? { ...DEV_FRESHNESS } : {
      crawlDays: num(env.WEEKLY_TASKS_CRAWL_MAX_AGE_DAYS, 14),
      gbpDays: num(env.WEEKLY_TASKS_GBP_MAX_AGE_DAYS, 3),
      ranksDays: num(env.WEEKLY_TASKS_RANKS_MAX_AGE_DAYS, 8),
      scDays: num(env.WEEKLY_TASKS_SC_MAX_AGE_DAYS, 7),
    }),
    // Spacing between two field writes of one task (ms).
    writeSpacingMs: num(env.WEEKLY_TASKS_WRITE_SPACING_MS, 2000),
    siteLockMs: 5 * 60 * 1000,
    generationLeaseMs: 2 * 60 * 1000,
    manualGenerateCooldownMs: num(env.WEEKLY_TASKS_MANUAL_COOLDOWN_MINUTES, 10) * 60 * 1000,
    // Claude layer (Step 2B): explanations + ordering of borderline candidates only. Off -> template text.
    llm: Object.freeze({
      enabled: env.WEEKLY_TASKS_LLM_ENABLED !== 'false',
      model: weeklyTasks(env), // WEEKLY_TASKS_MODEL -> CLAUDE_MODEL -> claude-haiku-5-5 (config/llmModels.js)
      maxOutputTokens: num(env.WEEKLY_TASKS_LLM_MAX_OUTPUT_TOKENS, 4000),
      timeoutMs: num(env.WEEKLY_TASKS_LLM_TIMEOUT_MS, 60000),
    }),
    // Scheduler (Step 2B). OFF unless WEEKLY_TASKS_SCHEDULER_ENABLED=true: it creates plans, queues rechecks/syncs and
    // buys rank rescans for every active project, so it is switched on deliberately per environment.
    scheduler: Object.freeze({
      enabled: env.WEEKLY_TASKS_SCHEDULER_ENABLED === 'true',
      cron: env.WEEKLY_TASKS_CRON || '7 * * * *',
      refreshLeadMs: num(env.WEEKLY_TASKS_REFRESH_LEAD_HOURS, 3) * 60 * 60 * 1000,
      activeWithinDays: num(env.WEEKLY_TASKS_ACTIVE_WITHIN_DAYS, 30),
      maxProjectsPerTick: num(env.WEEKLY_TASKS_MAX_PROJECTS_PER_TICK, 200),
    }),
    rankRescan: Object.freeze({
      enabled: env.WEEKLY_TASKS_RANK_RESCAN_ENABLED !== 'false',
      maxKeywords: 50, // hard ceiling; the per-project setting may only lower it
      // One position per keyword (2026-12-04): one Standard task per keyword, desktop default only. Mobile is no longer scanned.
      devices: Object.freeze(['desktop']),
    }),
    email: Object.freeze({
      enabled: env.WEEKLY_TASKS_EMAIL_ENABLED !== 'false',
      appUrl: (env.WEEKLY_TASKS_APP_URL || env.CORS_ORIGIN || '').split(',')[0].trim().replace(/\/+$/, ''),
    }),
  });
}

export default { weeklyConfig, planLimitsFor, RULES_VERSION, GENERATOR_VERSION, DEFAULT_PLAN_LIMITS };
