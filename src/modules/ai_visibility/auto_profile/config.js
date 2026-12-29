import { DEFAULT_MODELS } from '../../../config/llmModels.js';

const bool = (v, d) => (v == null || String(v).trim() === '' ? d : ['true', '1', 'yes', 'on'].includes(String(v).trim().toLowerCase()));

/** AI Visibility without user input. Everything here is OFF until AI_VISIBILITY_AUTO_ENABLED=true; the manual flow never reads it. */
export function getAutoConfig(env = process.env) {
  return Object.freeze({
    enabled: bool(env.AI_VISIBILITY_AUTO_ENABLED, false),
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

export default { getAutoConfig };
