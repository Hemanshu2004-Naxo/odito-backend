/**
 * Page Indexing: every limit in one place, overridable by environment variable (read when asked, so tests and ops can change them).
 * Google's quota for the URL Inspection API is per property: 2,000 calls a day and 600 a minute.
 */
const int = (name, fallback, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) => {
  const n = Number.parseInt(process.env[name], 10);
  return Number.isFinite(n) && n >= min ? Math.min(n, max) : fallback;
};
const flag = (name, fallback) => {
  const v = String(process.env[name] ?? '').trim().toLowerCase();
  if (['false', '0', 'off', 'no'].includes(v)) return false;
  if (['true', '1', 'on', 'yes'].includes(v)) return true;
  return fallback;
};

export function getPageIndexingConfig() {
  return Object.freeze({
    /** Kill switch for the background worker. Off: scans stay queued, nothing calls Google. */
    workerEnabled: flag('PAGE_INDEXING_WORKER_ENABLED', true),
    sweepCron: process.env.PAGE_INDEXING_SWEEP_CRON || '*/1 * * * *',
    /** Inspection calls per property and quota day. Never above 1,900, so 100 stay free for the other inspection tools. */
    dailyLimit: int('PAGE_INDEXING_DAILY_LIMIT', 1900, { min: 1, max: 1900 }),
    /** Calls started per minute for one property (Google allows 600). */
    perMinute: int('PAGE_INDEXING_PER_MINUTE', 120, { min: 1, max: 300 }),
    /** Inspections in flight at once for one property. */
    concurrency: int('PAGE_INDEXING_CONCURRENCY', 3, { min: 1, max: 5 }),
    /** Properties one process works on at the same time. */
    maxSites: int('PAGE_INDEXING_MAX_SITES', 3, { min: 1 }),
    /** How long one turn works on a property before the others get theirs. */
    sliceMs: int('PAGE_INDEXING_SLICE_MS', 5 * 60_000, { min: 1000 }),
    /** A property whose worker died is free again after this. */
    leaseMs: int('PAGE_INDEXING_LEASE_MS', 5 * 60_000, { min: 1000 }),
    maxUrls: int('PAGE_INDEXING_MAX_URLS', 50_000, { min: 1 }),
    maxSitemaps: int('PAGE_INDEXING_MAX_SITEMAPS', 200, { min: 1 }),
    /** Attempts for one inspection (429, 5xx, network), and the first wait between them. */
    maxAttempts: 5,
    backoffBaseMs: int('PAGE_INDEXING_BACKOFF_BASE_MS', 1000, { min: 0 }),
  });
}
