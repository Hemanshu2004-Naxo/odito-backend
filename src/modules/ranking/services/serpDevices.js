/**
 * SERP device configuration for DataForSEO Google organic rankings.
 *
 * Values verified against the DataForSEO docs for
 * POST /v3/serp/google/organic/live/regular (used for rank checks) and live/advanced (device/os/depth behave the same on both):
 *   device: "desktop" | "mobile"  (default "desktop")
 *   os:     desktop -> "windows" | "macos" (default "windows")
 *           mobile  -> "android" | "ios"   (default "android")
 * DataForSEO's pricing page states device is part of the base price, so a
 * mobile request costs the same as a desktop request (one extra request per
 * keyword scan, not a different rate).
 *
 * Desktop keeps the exact configuration Odito has always sent
 * (device=desktop, os=windows) so existing desktop behaviour is unchanged.
 */

export const SERP_DEVICES = Object.freeze({
  desktop: Object.freeze({ device: 'desktop', os: 'windows' }),
  mobile:  Object.freeze({ device: 'mobile',  os: 'android' }),
});

export const DEFAULT_SERP_DEVICE = 'desktop';

/** Default requested result depth — unchanged from the original desktop request. */
export const SERP_DEPTH = 100;

/**
 * Requested organic depth. DATAFORSEO_SERP_DEPTH overrides the default (whole number 10..100; anything else falls back
 * to SERP_DEPTH). Capped at 100 because stored ranks are 1..100. Read at call time so ops can change it without a deploy.
 * A lower depth means fewer SERP pages per task (fewer pages that can fail, lower cost) but "not found" then only covers
 * the top N — compare cost, returned results and detection before changing it in production.
 */
export function resolveSerpDepth(env = process.env) {
  const n = Number(String(env.DATAFORSEO_SERP_DEPTH ?? '').trim());
  return Number.isInteger(n) && n >= 10 && n <= 100 ? n : SERP_DEPTH;
}

export function resolveSerpDevice(device = DEFAULT_SERP_DEVICE) {
  const config = typeof device === 'string' ? SERP_DEVICES[device] : undefined;
  if (!config) {
    throw Object.assign(
      new Error(`Unsupported SERP device "${String(device)}". Supported: ${Object.keys(SERP_DEVICES).join(', ')}`),
      { code: 'UNSUPPORTED_SERP_DEVICE' }
    );
  }
  return config;
}

/**
 * Switch for the extra mobile request per keyword scan.
 * OFF by default since 2026-12-04: Odito tracks ONE position per keyword (one desktop-default organic request). Only an explicit
 * "on" spelling (true / 1 / on / yes / enabled) turns mobile scanning back on, so an unset or mistyped value never starts paid mobile
 * requests. Existing mobile data and history are kept; they are just no longer refreshed or shown.
 */
const MOBILE_ON_VALUES = new Set(['true', '1', 'on', 'yes', 'enabled']);

export function isMobileRankingEnabled(env = process.env) {
  const raw = String(env.KEYWORD_MOBILE_RANKING_ENABLED ?? '').trim().toLowerCase();
  return MOBILE_ON_VALUES.has(raw);
}

/** Small FIFO concurrency limiter (no external dependency). */
export function createLimiter(max) {
  const limit = Math.max(1, Number.isFinite(max) ? Math.floor(max) : 1);
  let active = 0;
  const queue = [];

  const next = () => {
    if (active >= limit || queue.length === 0) return;
    active++;
    const { fn, resolve, reject } = queue.shift();
    Promise.resolve()
      .then(fn)
      .then(resolve, reject)
      .finally(() => { active--; next(); });
  };

  return (fn) => new Promise((resolve, reject) => {
    queue.push({ fn, resolve, reject });
    next();
  });
}
