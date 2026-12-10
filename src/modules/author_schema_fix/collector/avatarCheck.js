/**
 * Does a Gravatar exist for this hash? HEAD https://secure.gravatar.com/avatar/<hash>?d=404.
 * Only the hash WordPress already prints in public avatar URLs is sent (never an email).
 * Cached 7 days for a conclusive answer, 10 minutes when Gravatar could not be reached.
 */
import axios from 'axios';

const TTL_MS = 7 * 24 * 60 * 60 * 1000;
const INCONCLUSIVE_TTL_MS = 10 * 60 * 1000;
const MAX_ENTRIES = 2000;
const HASH = /^[a-f0-9]{32,64}$/;

const cache = new Map(); // hash -> { exists, expiresAt }

export function resetAvatarCache() { cache.clear(); }

/**
 * @param {string} hash md5 or sha256 hex
 * @returns {Promise<boolean|null>} true = real image, false = none (WordPress shows a default), null = unknown
 */
export async function gravatarExists(hash, { head = axios.head, now = Date.now } = {}) {
  const h = String(hash || '').toLowerCase();
  if (!HASH.test(h)) return null;
  const hit = cache.get(h);
  if (hit && hit.expiresAt > now()) return hit.exists;

  let exists = null;
  try {
    const res = await head(`https://secure.gravatar.com/avatar/${h}?d=404&s=80`, { timeout: 5000, maxRedirects: 3, validateStatus: () => true });
    if (res.status === 200) exists = true;
    else if (res.status === 404) exists = false;
  } catch {
    exists = null;
  }
  if (cache.size >= MAX_ENTRIES) cache.delete(cache.keys().next().value);
  cache.set(h, { exists, expiresAt: now() + (exists === null ? INCONCLUSIVE_TTL_MS : TTL_MS) });
  return exists;
}
