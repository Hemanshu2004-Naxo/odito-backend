/**
 * Claude model per feature: ONE place.
 *
 * Every resolver keeps the env variable names and the default the feature used before this file existed, so the
 * model each feature sends is unchanged. The precedence is listed on each resolver (first set value wins).
 *
 * Model policy (owner decision 2026-12-05, tightened from Sonnet+Haiku on 2026-12-01): EVERY Claude call uses claude-haiku-5-5.
 * There is no override. A resolved model that is not claude-haiku-5-5 (Sonnet, Opus, Fable, Mythos, anything else) is REFUSED: one warning
 * is logged (per feature + model, per process) and the feature falls back to its own default below, which is always
 * claude-haiku-5-5. The HTTP clients also call assertAllowedModel() before every request, so a model that did not
 * come through a resolver (for example one stored on an older agent run) is never sent either.
 *
 * Every resolver takes `env` (default process.env), so it can be called at import time (module constants, as
 * before) or per call with an explicit env (config functions and tests).
 */

/** The only model Odito may send: claude-haiku-5-5 (owner decision 2026-12-05). */
export const ALLOWED_MODEL_PATTERN = /^claude-haiku-5-5$/i;

/** Each feature's built-in default (the value it had in code before this file). */
export const DEFAULT_MODELS = Object.freeze({
  agentSimple: 'claude-haiku-5-5',
  agentStandard: 'claude-haiku-5-5',
  agentComplex: 'claude-haiku-5-5',
  agentLegacy: 'claude-haiku-5-5', // agent with AGENT_COST_CONTROLS_ENABLED=false
  recommendations: 'claude-haiku-5-5',
  investigation: 'claude-haiku-5-5',
  weeklyTasks: 'claude-haiku-5-5',
  campaignGenerate: 'claude-haiku-5-5',
  campaignEdit: 'claude-haiku-5-5',
  campaignOptimize: 'claude-haiku-5-5',
  socialStrategy: 'claude-haiku-5-5',
  socialConcept: 'claude-haiku-5-5',
  googleAio: 'claude-haiku-5-5',
  authorSchemaFix: 'claude-haiku-5-5', // Author & Schema Auto-Fix judgments (author name kind, knowsAbout suggestions)
});

export const isAllowedModel = (model) => ALLOWED_MODEL_PATTERN.test(String(model || ''));

const warned = new Set();
let warn = (message) => console.warn(message);
/** Tests only: capture warnings (pass null to restore console.warn) and forget which ones were already logged. */
export function _setWarnForTests(fn) { warn = fn || ((message) => console.warn(message)); warned.clear(); }

/**
 * The guard. `model` is the value the feature's own precedence chain picked; `fallback` is what to use when it is
 * refused (the feature's default; null for an override that has no default of its own).
 */
export function guardModel(feature, model, fallback) {
  if (!model || isAllowedModel(model)) return model || fallback;
  const key = `${feature}:${model}`;
  if (!warned.has(key)) {
    warned.add(key);
    warn(`[LLM_MODELS] model "${String(model).slice(0, 100)}" refused for ${feature}: only claude-haiku-5-5 is allowed; using ${fallback ?? 'the per-task-type model'} instead`);
  }
  return fallback;
}

/**
 * Last line of defence in the HTTP clients: throws (never sends) when `model` is not claude-haiku-5-5.
 * The error carries claudeErrorCode 'CLAUDE_MODEL_NOT_ALLOWED' and is never retried by any caller.
 */
export function assertAllowedModel(model) {
  if (isAllowedModel(model)) return model;
  const err = new Error('CLAUDE_MODEL_NOT_ALLOWED');
  err.claudeErrorCode = 'CLAUDE_MODEL_NOT_ALLOWED';
  err.model = String(model || '').slice(0, 100);
  throw err;
}

/** The agent's own validation of a model setting (was costControls.js `model()`): trimmed, plain id, else null. */
const agentSetting = (raw) => (typeof raw === 'string' && /^[a-z0-9][a-z0-9.\-]{2,99}$/i.test(raw.trim()) ? raw.trim() : null);

// ── agent (cost controls on: the default) ───────────────────────────────────────────────────────────────────────
/** AGENT_MODEL forces ONE model for every agent task type. null when unset (or refused): the per-type model applies. */
export const agentForced = (env = process.env) => guardModel('agentForced', agentSetting(env.AGENT_MODEL), null, env);
/** AGENT_MODEL_SIMPLE -> claude-haiku-5-5 */
export const agentSimple = (env = process.env) => guardModel('agentSimple', agentSetting(env.AGENT_MODEL_SIMPLE) || DEFAULT_MODELS.agentSimple, DEFAULT_MODELS.agentSimple, env);
/** AGENT_MODEL_STANDARD -> claude-haiku-5-5 */
export const agentStandard = (env = process.env) => guardModel('agentStandard', agentSetting(env.AGENT_MODEL_STANDARD) || DEFAULT_MODELS.agentStandard, DEFAULT_MODELS.agentStandard, env);
/** AGENT_MODEL_COMPLEX -> claude-haiku-5-5 */
export const agentComplex = (env = process.env) => guardModel('agentComplex', agentSetting(env.AGENT_MODEL_COMPLEX) || DEFAULT_MODELS.agentComplex, DEFAULT_MODELS.agentComplex, env);

// ── agent (AGENT_COST_CONTROLS_ENABLED=false) ───────────────────────────────────────────────────────────────────
/** AGENT_MODEL -> CLAUDE_MODEL -> claude-haiku-5-5 (at most 100 characters) */
export const agentLegacy = (env = process.env) => guardModel('agentLegacy', String(env.AGENT_MODEL || env.CLAUDE_MODEL || DEFAULT_MODELS.agentLegacy).slice(0, 100), DEFAULT_MODELS.agentLegacy, env);

// ── shared Claude client users ──────────────────────────────────────────────────────────────────────────────────
/** CLAUDE_MODEL -> claude-haiku-5-5 (also claudeService's default for any caller that names no model) */
export const recommendations = (env = process.env) => guardModel('recommendations', env.CLAUDE_MODEL || DEFAULT_MODELS.recommendations, DEFAULT_MODELS.recommendations, env);
/** CLAUDE_MODEL -> claude-haiku-5-5 (no variable of its own) */
export const investigation = (env = process.env) => guardModel('investigation', env.CLAUDE_MODEL || DEFAULT_MODELS.investigation, DEFAULT_MODELS.investigation, env);
/** WEEKLY_TASKS_MODEL -> CLAUDE_MODEL -> claude-haiku-5-5 */
export const weeklyTasks = (env = process.env) => guardModel('weeklyTasks', env.WEEKLY_TASKS_MODEL || env.CLAUDE_MODEL || DEFAULT_MODELS.weeklyTasks, DEFAULT_MODELS.weeklyTasks, env);

// ── Google Ads campaigns ────────────────────────────────────────────────────────────────────────────────────────
/** CLAUDE_CAMPAIGN_MODEL -> CLAUDE_MODEL -> claude-haiku-5-5 */
export const campaignGenerate = (env = process.env) => guardModel('campaignGenerate', env.CLAUDE_CAMPAIGN_MODEL || env.CLAUDE_MODEL || DEFAULT_MODELS.campaignGenerate, DEFAULT_MODELS.campaignGenerate, env);
/** CLAUDE_EDIT_MODEL -> CLAUDE_CAMPAIGN_MODEL -> CLAUDE_MODEL -> claude-haiku-5-5 */
export const campaignEdit = (env = process.env) => guardModel('campaignEdit', env.CLAUDE_EDIT_MODEL || env.CLAUDE_CAMPAIGN_MODEL || env.CLAUDE_MODEL || DEFAULT_MODELS.campaignEdit, DEFAULT_MODELS.campaignEdit, env);
/** CLAUDE_OPTIMIZATION_MODEL -> claude-haiku-5-5 (does NOT follow CLAUDE_MODEL) */
export const campaignOptimize = (env = process.env) => guardModel('campaignOptimize', env.CLAUDE_OPTIMIZATION_MODEL || DEFAULT_MODELS.campaignOptimize, DEFAULT_MODELS.campaignOptimize, env);

// ── social ──────────────────────────────────────────────────────────────────────────────────────────────────────
/** SOCIAL_AI_STRATEGY_MODEL -> CLAUDE_MODEL -> claude-haiku-5-5 */
export const socialStrategy = (env = process.env) => guardModel('socialStrategy', env.SOCIAL_AI_STRATEGY_MODEL || env.CLAUDE_MODEL || DEFAULT_MODELS.socialStrategy, DEFAULT_MODELS.socialStrategy, env);
/** SOCIAL_AI_CALENDAR_MODEL -> the strategy model (its default is the guarded strategy model) */
export const socialCalendar = (env = process.env) => {
  const strategy = socialStrategy(env);
  return guardModel('socialCalendar', env.SOCIAL_AI_CALENDAR_MODEL || strategy, strategy, env);
};
/** SOCIAL_AI_CONCEPT_MODEL -> SOCIAL_AI_STRATEGY_MODEL -> CLAUDE_MODEL -> claude-haiku-5-5 */
export const socialConcept = (env = process.env) => guardModel('socialConcept', env.SOCIAL_AI_CONCEPT_MODEL || env.SOCIAL_AI_STRATEGY_MODEL || env.CLAUDE_MODEL || DEFAULT_MODELS.socialConcept, DEFAULT_MODELS.socialConcept, env);

// ── Google AI Overview Claude add-on (sent through DataForSEO, not Anthropic) ─────────────────────────────────────
/** GOOGLE_AIO_CLAUDE_MODEL -> claude-haiku-5-5 (trimmed, at most 100 characters) */
export const googleAio = (env = process.env) => guardModel('googleAio', (env.GOOGLE_AIO_CLAUDE_MODEL || DEFAULT_MODELS.googleAio).trim().slice(0, 100), DEFAULT_MODELS.googleAio, env);

export default {
  agentForced, agentSimple, agentStandard, agentComplex, agentLegacy, recommendations, investigation, weeklyTasks,
  campaignGenerate, campaignEdit, campaignOptimize, socialStrategy, socialCalendar, socialConcept, googleAio,
  DEFAULT_MODELS, ALLOWED_MODEL_PATTERN, guardModel, isAllowedModel, assertAllowedModel,
};
