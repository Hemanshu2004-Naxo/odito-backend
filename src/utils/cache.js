/**
 * Small in-process read cache: getOrSet(key, ttlSeconds, fetchFn).
 *
 * Why in-memory and not Redis (owner decision 2026-12-16): the API runs as one server today (see authRateLimiters.js), so an
 * LRU in this process is enough and adds no service. It is lost on restart and NOT shared between servers; if the API ever runs
 * as several instances, a delete here only clears this instance, so every key's TTL is also the longest another instance can serve
 * an old value. Swap the store behind this interface for Redis then.
 *
 * Rules (enforced here or by callers):
 *  - Keys are namespaced and versioned: `v1:<area>:<scope>:<id>...`. Per-user / per-project data MUST put that id in the key
 *    (keys.project() builds them). Bump the version when the cached shape changes.
 *  - Every entry has a TTL. Empty results (null, undefined, [], {}) are kept only for `emptyTtlSeconds` (default 30 s, never more
 *    than ttlSeconds), so a value created right after a miss shows up quickly even if an invalidation is missed.
 *  - Callers delete the key right after every successful write of the data (del / delPrefix).
 *  - Stampede protection: concurrent misses for one key share one fetch (in-flight promise).
 *  - A fetch that was running when its key was invalidated is NOT stored (it may have read the old value), and later callers do not
 *    join it: they start a fresh fetch.
 *  - Values are stored and returned as deep copies (structuredClone), so a caller that mutates its result cannot change what the
 *    next caller gets. Cache plain data only (lean docs converted with toPlain(); no ObjectId/Date instances you rely on).
 *  - If the cache itself fails, the read goes to fetchFn (the database). A failing fetchFn is never cached; its error propagates.
 *  - NEVER cache auth/session checks, payments, balances, credits/quota, or anything that must be real time.
 */

const DEFAULT_MAX_ENTRIES = 5000;
const DEFAULT_EMPTY_TTL_SECONDS = 30;

export function isEmptyValue(value) {
  if (value === null || value === undefined) return true;
  if (Array.isArray(value)) return value.length === 0;
  if (typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) return Object.keys(value).length === 0;
  return false;
}

/** JSON round-trip: ObjectId -> string, Date -> ISO string, drops undefined/functions. Use on lean docs before caching. */
export const toPlain = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));

export function createCache({ maxEntries = DEFAULT_MAX_ENTRIES, now = () => Date.now(), clone = structuredClone, logger = console } = {}) {
  /** key -> { value, expiresAt } ; Map order = least recently used first */
  const store = new Map();
  /** key -> { promise, epoch } */
  const inflight = new Map();
  /** key -> number, bumped on every invalidation of that key (entries removed when nothing is in flight for the key) */
  const epochs = new Map();
  let globalEpoch = 0; // bumped by delPrefix / clear: invalidates every in-flight fetch it may cover
  const stats = { hits: 0, misses: 0, sets: 0, deletes: 0, shared: 0, errors: 0 };

  const epochOf = (key) => `${globalEpoch}:${epochs.get(key) ?? 0}`;

  function readFresh(key) {
    const entry = store.get(key);
    if (!entry) return { found: false };
    if (entry.expiresAt <= now()) { store.delete(key); return { found: false }; }
    store.delete(key); store.set(key, entry); // mark most recently used
    return { found: true, value: clone(entry.value) };
  }

  function write(key, value, ttlSeconds) {
    store.delete(key);
    store.set(key, { value: clone(value), expiresAt: now() + ttlSeconds * 1000 });
    stats.sets += 1;
    while (store.size > maxEntries) store.delete(store.keys().next().value);
  }

  function ttlFor(value, ttlSeconds, emptyTtlSeconds, isEmpty) {
    return isEmpty(value) ? Math.min(ttlSeconds, emptyTtlSeconds) : ttlSeconds;
  }

  function assertArgs(key, ttlSeconds) {
    if (typeof key !== 'string' || !/^v\d+:/.test(key)) throw new TypeError(`cache key must be a versioned string like "v1:area:id" (got ${String(key)})`);
    if (!Number.isFinite(ttlSeconds) || ttlSeconds <= 0) throw new TypeError(`cache ttlSeconds must be a positive number (key ${key})`);
  }

  /**
   * @template T
   * @param {string} key
   * @param {number} ttlSeconds
   * @param {() => Promise<T> | T} fetchFn
   * @param {{ emptyTtlSeconds?: number, isEmpty?: (value: T) => boolean }} [opts] isEmpty: what counts as an empty result for
   *   this data (default isEmptyValue: null, undefined, [], {})
   * @returns {Promise<T>}
   */
  async function getOrSet(key, ttlSeconds, fetchFn, { emptyTtlSeconds = DEFAULT_EMPTY_TTL_SECONDS, isEmpty = isEmptyValue } = {}) {
    assertArgs(key, ttlSeconds);
    let cached;
    try {
      cached = readFresh(key);
      if (cached.found) { stats.hits += 1; return cached.value; }
      const running = inflight.get(key);
      if (running && running.epoch === epochOf(key)) { stats.shared += 1; return clone(await running.promise); }
    } catch (err) {
      stats.errors += 1;
      logger?.warn?.(`[cache] read failed for ${key}, falling back to the database: ${err?.message}`);
      return fetchFn();
    }

    stats.misses += 1;
    const startedAt = epochOf(key);
    const promise = (async () => fetchFn())();
    const slot = { promise, epoch: startedAt };
    inflight.set(key, slot);
    try {
      const value = await promise;
      try {
        if (epochOf(key) === startedAt) write(key, value, ttlFor(value, ttlSeconds, emptyTtlSeconds, isEmpty));
      } catch (err) {
        stats.errors += 1;
        logger?.warn?.(`[cache] write failed for ${key}: ${err?.message}`);
      }
      return value;
    } finally {
      if (inflight.get(key) === slot) inflight.delete(key);
      if (!inflight.has(key)) epochs.delete(key); // nothing in flight can carry an old epoch for this key any more
    }
  }

  /** Remove one key (call right after the data's DB write succeeded). */
  function del(key) {
    stats.deletes += 1;
    store.delete(key);
    if (inflight.has(key)) { epochs.set(key, (epochs.get(key) ?? 0) + 1); inflight.delete(key); }
  }

  /** Remove every key that starts with `prefix` (e.g. 'v1:recommendation-template:'). */
  function delPrefix(prefix) {
    if (typeof prefix !== 'string' || !prefix) throw new TypeError('cache delPrefix needs a non-empty prefix');
    stats.deletes += 1;
    for (const key of [...store.keys()]) if (key.startsWith(prefix)) store.delete(key);
    let any = false;
    for (const key of [...inflight.keys()]) if (key.startsWith(prefix)) { inflight.delete(key); any = true; }
    if (any) globalEpoch += 1;
  }

  function clear() {
    store.clear();
    if (inflight.size) globalEpoch += 1;
    inflight.clear();
    epochs.clear();
  }

  return {
    getOrSet,
    del,
    delPrefix,
    clear,
    get size() { return store.size; },
    stats: () => ({ ...stats, size: store.size, inflight: inflight.size }),
  };
}

/** Key builders, so per-project data can never be keyed without its project id. */
// Each part is URI-encoded so a ':' inside a value cannot make two different lookups share a key.
const part = (value) => encodeURIComponent(String(value));
export const keys = Object.freeze({
  global: (area, ...parts) => ['v1', area, 'global', ...parts.map(part)].join(':'),
  project: (area, projectId, ...parts) => {
    if (projectId === undefined || projectId === null || String(projectId) === '') throw new TypeError(`cache key for ${area} needs a project id`);
    return ['v1', area, 'project', part(projectId), ...parts.map(part)].join(':');
  },
});

/** The app-wide instance. Tests create their own with createCache(). */
const cache = createCache();
export default cache;
