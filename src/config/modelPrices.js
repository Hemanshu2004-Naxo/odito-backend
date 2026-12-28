/**
 * Claude prices for the central usage log (src/services/ai/llm.js, the `llm_calls` collection and agent_runs.costEstimate).
 *
 * USD per 1M tokens. `input` / `output` are required; `cacheRead` is optional (default input x 0.1).
 * Cache writes are priced from `input`: x1.25 for the 5-minute TTL, x2 for the 1-hour TTL.
 *
 * A model that is missing here, or whose input/output is null, is logged with costUsd: null and one warning.
 *
 * TODO(owner): confirm every value below against https://www.anthropic.com/pricing before relying on the numbers.
 * None of them were invented for this file: they were copied from the agent's existing estimate table
 * (src/modules/agent/config.js MODEL_PRICES), which matches Anthropic's published list as of 2026-11-03.
 * Entries set to null are models this code can send that had no price anywhere in the repo: fill them in.
 */
export const MODEL_PRICES = Object.freeze({
  // TODO(owner): confirm. Sonnet 5.5 cache reads are listed at $0.10 (0.05x input), not the 0.1x default.
  'claude-sonnet-5-5': { input: 2, output: 10, cacheRead: 0.1 },
  // TODO(owner): confirm.
  'claude-sonnet-5': { input: 2, output: 10 },
  // TODO(owner): confirm.
  'claude-sonnet-4-6': { input: 3, output: 15 },
  // TODO(owner): fill in. No price for Sonnet 4.5 exists in the repo.
  'claude-sonnet-4-5': { input: null, output: null },
  // TODO(owner): confirm. Haiku 5.5 is listed at 0.10 / 0.50 for prompts up to 100K tokens and 0.50 / 2.50 beyond;
  // only the first tier is applied here (the agent's prompts stay well under 100K).
  'claude-haiku-5-5': { input: 0.1, output: 0.5 },
  // TODO(owner): confirm.
  'claude-haiku-4-5': { input: 1, output: 5 },
});

export const CACHE_WRITE_MULTIPLIER = Object.freeze({ '5m': 1.25, '1h': 2 });
export const CACHE_READ_DEFAULT_MULTIPLIER = 0.1;

/** Strips a date suffix (claude-haiku-4-5-20251001 -> claude-haiku-4-5) so a dated id finds its family price. */
const baseModel = (model) => String(model || '').replace(/-\d{8}$/, '');

/** @returns {{ input: number, output: number, cacheRead?: number } | null} the price, or null when unknown */
export function priceFor(model, prices = MODEL_PRICES) {
  const p = prices[model] || prices[baseModel(model)];
  if (!p || !Number.isFinite(p.input) || !Number.isFinite(p.output)) return null;
  return p;
}

const n = (v) => (Number.isFinite(v) && v > 0 ? v : 0);

/**
 * Cost of one call in USD, or null when the model has no price.
 *   input*in + cacheRead*(cacheRead price, default in*0.1) + cacheWrite*in*(1.25 for 5m, 2 for 1h) + output*out, per 1M.
 * When the usage carries the per-TTL split (usage.cache_creation.ephemeral_5m_input_tokens / ephemeral_1h_input_tokens)
 * that split is used; otherwise every cache write is priced at `cacheTtl` ('1h' or anything else = 5m).
 * Rounded to 8 decimals (a cheap call costs well under a cent).
 */
export function computeCostUsd(model, usage = {}, cacheTtl = null, prices = MODEL_PRICES) {
  const p = priceFor(model, prices);
  if (!p) return null;
  const u = usage || {};
  const perTok = (rate) => rate / 1_000_000;
  const readRate = Number.isFinite(p.cacheRead) ? p.cacheRead : p.input * CACHE_READ_DEFAULT_MULTIPLIER;

  const split = u.cache_creation && typeof u.cache_creation === 'object' ? u.cache_creation : null;
  let write5m; let write1h;
  if (split && (Number.isFinite(split.ephemeral_5m_input_tokens) || Number.isFinite(split.ephemeral_1h_input_tokens))) {
    write5m = n(split.ephemeral_5m_input_tokens); write1h = n(split.ephemeral_1h_input_tokens);
  } else if (cacheTtl === '1h') {
    write5m = 0; write1h = n(u.cache_creation_input_tokens);
  } else {
    write5m = n(u.cache_creation_input_tokens); write1h = 0;
  }

  const usd = n(u.input_tokens) * perTok(p.input)
    + n(u.cache_read_input_tokens) * perTok(readRate)
    + write5m * perTok(p.input * CACHE_WRITE_MULTIPLIER['5m'])
    + write1h * perTok(p.input * CACHE_WRITE_MULTIPLIER['1h'])
    + n(u.output_tokens) * perTok(p.output);
  return Math.round(usd * 1e8) / 1e8;
}

export default { MODEL_PRICES, priceFor, computeCostUsd, CACHE_WRITE_MULTIPLIER };
