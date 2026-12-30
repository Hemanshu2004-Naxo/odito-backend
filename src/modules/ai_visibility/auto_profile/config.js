import { DEFAULT_MODELS } from '../../../config/llmModels.js';

const bool = (v, d) => (v == null || String(v).trim() === '' ? d : ['true', '1', 'yes', 'on'].includes(String(v).trim().toLowerCase()));

/** "id, id" -> the valid project ids. Anything else is dropped, so a typing mistake can never switch on more than was meant. */
const idList = (v) => Object.freeze([...new Set(String(v || '').toLowerCase().split(/[\s,;]+/).filter((x) => /^[0-9a-f]{24}$/.test(x)))]);

/**
 * AI Visibility without user input. OFF for everybody until AI_VISIBILITY_AUTO_ENABLED=true; the manual flow never reads it.
 * For the staged launch AI_VISIBILITY_AUTO_PROJECTS names single projects while the main switch stays off: each gets one automatic run and
 * no monthly repeats. Taking a project off the list pauses it. With the main switch on, new projects start by themselves and the list gives
 * projects that already existed their first run.
 */
export function getAutoConfig(env = process.env) {
  return Object.freeze({
    enabled: bool(env.AI_VISIBILITY_AUTO_ENABLED, false),
    projects: idList(env.AI_VISIBILITY_AUTO_PROJECTS),
    model: DEFAULT_MODELS.googleAio,
    reader: Object.freeze({ maxPages: 6, pageTimeoutMs: 15_000, siteTimeoutMs: 60_000, maxBytes: 2 * 1024 * 1024 }),
    // One call normally costs $0.002 to $0.006; the reserve covers a retry of the longest site tested.
    profile: Object.freeze({ timeoutMs: 60_000, attempts: 2, maxTokens: 16_000, reserve: 0.03 }),
    webTools: Object.freeze({ timeoutMs: 90_000, maxTokens: 6_000, searches: 1, fetches: 3, fetchTokens: 6_000, reserve: 0.04 }),
    questions: Object.freeze({ timeoutMs: 60_000, attempts: 2, maxTokens: 8_000, reserve: 0.01 }),
    /** Most the profile and the questions of one automatic run may cost together. Normally about $0.01. */
    setupCap: 0.15,
    retryDelaysMs: Object.freeze([5 * 60_000, 30 * 60_000, 2 * 3600_000, 6 * 3600_000]),
    leaseMs: 5 * 60_000,
    parallel: 3,
    repeatEveryMs: 30 * 86_400_000,
    activeWithinMs: 30 * 86_400_000,
  });
}

/** Is automatic AI Visibility on for this project? */
export const autoOnFor = (config, projectId) => config.enabled || Boolean(config.projects?.includes(String(projectId)));
/** Is it on for anybody? */
export const autoOnAtAll = (config) => config.enabled || Boolean(config.projects?.length);

export default { getAutoConfig, autoOnFor, autoOnAtAll };
