/**
 * Step-down plan for Google Organic SERP requests that fail with a transient provider error (task 40101 "Internal SE Server Error",
 * 5xxxx such as 50401, timeouts, network errors).
 *
 * Why (scripts/diagnose-serp.js, 2026-11-30, docs/serp-40101-report.md): for a local "near me" brand query in Mumbai, page 1 of the SERP
 * was always retrieved (depth 10 succeeded; a depth-100 40106 still carried page 1), while requests that need pages 2+ failed with
 * 40101 in 6 of 8 tries (depth 20, 30, 100, live/regular 20). DataForSEO already retries internally before answering 40101 (14-45 s
 * per failed request), so re-sending IDENTICAL params only repeats the same failure three times (~75-100 s per device). Instead every
 * further attempt asks for less: depth 100 -> 30 -> 10 (with GPS coordinates when the business location is known) -> Standard queue.
 * A shallower answer is stored with the depth that was really requested, so the page can honestly say "checked top 10".
 *
 * Pure (no I/O): plan building and the loop are separate from the HTTP call, so the loop is unit-tested with injected callers.
 */

import { classifyDataForSeoError } from './dataForSeoRetry.js';
import { nameTokens } from './mapsBusinessMatcher.js';

/**
 * Default depth for branded and local "near me" keywords (DATAFORSEO_SERP_LOCAL_DEPTH, 10..100): page 1 only. In the 2026-11-30
 * diagnosis page 1 was the only part of such a SERP that came back reliably; pages 2+ failed with 40101 in 6 of 8 requests.
 */
export const LOCAL_SERP_DEPTH = 10;
export const STEP_DOWN_DEPTHS = Object.freeze([30, 10]);
const DOMAIN_WORDS = new Set(['com', 'www', 'net', 'org', 'html', 'http', 'https']);
const NEAR_ME = /\bnear\s*me\b|\bnearby\b/i;

const intIn = (raw, min, max) => {
  const n = Number(String(raw ?? '').trim());
  return Number.isInteger(n) && n >= min && n <= max ? n : null;
};

export const isLocalIntentKeyword = (keyword) => NEAR_ME.test(String(keyword ?? ''));

/**
 * A keyword is BRANDED when it contains a distinctive word of the business name (generic category / legal words such as "eye", "centre",
 * "hospital", "pvt" are ignored, as in the Maps matcher; words under 3 letters too). "asg krishna eye center" is branded for
 * "ASG Krishna Eye Centre | An ASG Eye Hospital"; "eye hospital mumbai" is not.
 */
export function isBrandedKeyword(keyword, brandName) {
  if (!brandName) return false;
  // A project name derived from its domain ("Krishnaeyecentre-Com") must not make every keyword with "com" branded.
  const brand = [...nameTokens(brandName)].filter((t) => t.length >= 3 && !DOMAIN_WORDS.has(t));
  if (!brand.length) return false;
  const kw = nameTokens(keyword);
  return brand.some((t) => kw.has(t));
}

/**
 * Depth for the FIRST request of one keyword: DATAFORSEO_SERP_LOCAL_DEPTH (default 10) for branded or "near me" keywords, else
 * `defaultDepth` (DATAFORSEO_SERP_DEPTH, default 100). A local depth above the default is capped at the default.
 */
export function resolveKeywordDepth(keyword, defaultDepth, env = process.env, { brandName = null } = {}) {
  if (!isLocalIntentKeyword(keyword) && !isBrandedKeyword(keyword, brandName)) return defaultDepth;
  const local = intIn(env.DATAFORSEO_SERP_LOCAL_DEPTH, 10, 100) ?? LOCAL_SERP_DEPTH;
  return Math.min(local, defaultDepth);
}

/** "lat,lng,radius" for location_coordinate (7 decimals max per the docs), or null when the point is not a valid coordinate. */
export function formatLocationCoordinate(coordinate, radius = 2000) {
  const num = (v) => (v === null || v === undefined || v === '' ? NaN : Number(v)); // Number(null) is 0, not "missing"
  const lat = num(coordinate?.lat), lng = num(coordinate?.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180 || (lat === 0 && lng === 0)) return null;
  return `${+lat.toFixed(7)},${+lng.toFixed(7)},${radius}`;
}

/**
 * The ordered attempts for one request. Never two attempts with identical params.
 *   live steps: { method: 'live', depth, locationMode: 'code'|'coordinate' }, at most `maxLiveSteps`
 *   last step : { method: 'standard', depth } when `standard` is true
 */
export function buildStepDownPlan({ depth, coordinate = null, maxLiveSteps = 3, standard = false }) {
  const steps = [{ method: 'live', depth, locationMode: 'code' }];
  for (const d of STEP_DOWN_DEPTHS) {
    if (d < depth) steps.push({ method: 'live', depth: d, locationMode: 'code' });
  }
  // Depth 10 with GPS coordinates is a further, different request (never a repeat) when the business location is known.
  if (coordinate) steps.push({ method: 'live', depth: 10, locationMode: 'coordinate' });
  // Over the cap: keep the first and the last step and drop from just before the last (depth 100: 100 -> 30 -> 10 coordinate;
  // depth 30: 30 -> 10 code -> 10 coordinate). Evidence for keeping depth-10 code where it fits: it was the request that succeeded in the
  // 2026-11-30 diagnosis, while the integration rescan the same morning got 40101 on depth-10 coordinate twice.
  const cap = Math.max(1, maxLiveSteps);
  while (steps.length > cap && steps.length > 1) steps.splice(steps.length > 2 ? steps.length - 2 : 1, 1);
  const live = steps;
  if (standard) live.push({ method: 'standard', depth, locationMode: 'code' });
  return live.map((s, i) => ({ ...s, step: i + 1 }));
}

/**
 * Runs the plan. `runLive(step)` / `runStandard(step)` perform ONE request and return the provider data or throw.
 * A transient (retryable) failure moves to the next step; anything else is thrown at once (auth, credits, invalid request).
 *
 * @returns {Promise<{ data, step, attempts, cost, tried }>}  tried: one entry per step that was sent
 * @throws the last error, with `attempts`, `retryExhausted` (true when every step failed transiently), `stepsTried`, `cost`
 */
export async function runStepDown(plan, {
  runLive, runStandard = null, classify = classifyDataForSeoError, sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  stepDelayMs = 1_000, log = () => {},
}) {
  const tried = [];
  let cost = 0, lastErr = null;
  for (let i = 0; i < plan.length; i++) {
    const step = plan[i];
    const startedAt = Date.now();
    try {
      const data = step.method === 'standard' ? await runStandard(step) : await runLive(step);
      const stepCost = Number.isFinite(data?.tasks?.[0]?.cost) ? data.tasks[0].cost : 0;
      cost += stepCost;
      tried.push({ ...step, outcome: 'ok', providerCode: data?.tasks?.[0]?.status_code ?? null, cost: stepCost, durationMs: Date.now() - startedAt });
      log({ ...step, outcome: 'ok', durationMs: Date.now() - startedAt, cost: stepCost, providerCode: data?.tasks?.[0]?.status_code ?? null });
      return { data, step, attempts: tried.length, cost, tried };
    } catch (err) {
      lastErr = err;
      const verdict = classify(err);
      const more = verdict.retryable && i < plan.length - 1;
      tried.push({ ...step, outcome: verdict.kind, providerCode: verdict.providerCode ?? null, cost: 0, durationMs: Date.now() - startedAt });
      log({ ...step, outcome: verdict.kind, retryable: verdict.retryable, willStepDown: more, providerCode: verdict.providerCode ?? null,
        httpStatus: verdict.httpStatus ?? null, taskId: err?.taskId ?? null, durationMs: Date.now() - startedAt, message: String(err?.message ?? '').slice(0, 200) });
      if (!verdict.retryable) throw Object.assign(err, { attempts: tried.length, errorKind: verdict.kind, stepsTried: tried, cost });
      if (more) await sleep(verdict.retryAfterMs ?? stepDelayMs);
    }
  }
  const kind = lastErr?.errorKind ?? classify(lastErr).kind;
  const extra = { attempts: tried.length, retryExhausted: true, stepsTried: tried, cost, errorKind: kind };
  // Provider-reported errors keep their own message (the stored scan error reads it); transport errors keep the historical wrapper.
  if (lastErr?.isApiError) throw Object.assign(lastErr, extra);
  throw Object.assign(new Error(`DataForSEO failed after ${tried.length} attempts: ${lastErr?.message ?? 'no SERP step was run'}`),
    { ...extra, response: lastErr?.response, code: lastErr?.code });
}

/** The compact, persisted record of how a scan was actually made (effective params). */
export function toScanParams({ step, attempts, cost, configuredDepth }) {
  return {
    method: step.method === 'standard' ? 'standard' : 'live_advanced',
    depth: step.depth,
    configured_depth: configuredDepth,
    location_mode: step.locationMode === 'coordinate' ? 'coordinate' : 'code',
    step: step.step,
    attempts,
    cost: Math.round((cost ?? 0) * 1e6) / 1e6,
  };
}
