import { wordPressHttp } from '../net/wordPressHttp.js';
import { LoggerUtil } from '../../../utils/LoggerUtil.js';
import WordPressPluginInstallation from '../model/WordPressPluginInstallation.js';
import WordPressSignedCall from '../model/WordPressSignedCall.js';
import { signRequest } from './requestSignature.js';
import { loadKeys, confirmPendingKey, discardLostPendingKey, requestRotation } from './signingKeys.js';
import { PUSH_REASONS, outcomeOfError, outcomeOfResponse } from './pushOutcome.js';

/**
 * Sends one signed request to a paired site and says how it ended. It never throws for something the site or the network
 * did: the caller reads `outcome` (signing/pushOutcome.js). A request is sent once. The only repeat is with the previous
 * key after the plugin answered "unknown key", which it does before running anything.
 *
 * Every request is rate limited per installation and logged (WordPressSignedCall + last_push on the installation).
 */
const READ_TIMEOUT_MS = 15_000;
const WRITE_TIMEOUT_MS = 20_000;

/** Bounds a runaway loop, not normal work (a fix makes a few dozen calls). In-process: with several backends, per process. */
export const MAX_CALLS_PER_MINUTE = 240;
const recent = new Map(); // installation id -> { start, count }
function overLimit(id, now) {
  const hit = recent.get(id);
  if (!hit || now - hit.start >= 60_000) {
    if (recent.size > 5000) recent.clear();
    recent.set(id, { start: now, count: 1 });
    return false;
  }
  hit.count += 1;
  return hit.count > MAX_CALLS_PER_MINUTE;
}
export const resetSignedCallLimits = () => recent.clear();

export const signedClientDeps = {
  http: wordPressHttp,
  loadKeys,
  confirmPendingKey,
  discardLostPendingKey,
  requestRotation,
  now: () => Date.now(),
  saveCall: (row) => WordPressSignedCall.create(row),
  saveLastPush: (id, lastPush) => WordPressPluginInstallation.updateOne({ _id: id }, { $set: { last_push: lastPush } }),
};

/** Logging must never change the outcome of a request that was already sent. */
async function record(installation, { method, route, keyId, durationMs }, outcome) {
  const at = new Date(signedClientDeps.now());
  const { ok, reason, reachedPlugin, status: httpStatus, code, skewSeconds } = outcome;
  if (!ok && reason !== PUSH_REASONS.PLUGIN_ERROR) {
    LoggerUtil.warn('WordPress signed request failed', { event: 'wordpress_push_failed', projectId: String(installation.project_id), method, route, reason, reachedPlugin, httpStatus, code, skewSeconds, durationMs });
  }
  const results = await Promise.allSettled([
    signedClientDeps.saveCall({ projectId: installation.project_id, installationId: installation._id, method, route, keyId, ok, reason, reachedPlugin, httpStatus, code, skewSeconds, durationMs, at }),
    signedClientDeps.saveLastPush(installation._id, { at, ok, reason, httpStatus, skewSeconds }),
  ]);
  const failed = results.find((r) => r.status === 'rejected');
  if (failed) LoggerUtil.warn('WordPress signed request could not be logged', { event: 'wordpress_push_log_failed', projectId: String(installation.project_id), reason: failed.reason?.message });
}

/**
 * @param {{ _id: any, project_id: any, plugin_id: string, site_url: string }} installation
 * @param {{ method?: string, path: string, data?: any, contentType?: string, headers?: object, timeout?: number, maxBodyLength?: number, maxContentLength?: number }} request
 *   data: a Buffer is sent as it is; anything else is sent as JSON
 * @param {{ keys?: Array }} [options] keys: use these instead of the stored ones (revocation has already cleared them)
 * @returns {Promise<{ outcome: object, status: number|null, data: any, error: Error|null }|null>} null: the site has no signing key
 */
export async function signedRequest(installation, { method = 'GET', path, data, contentType = 'application/json', headers = {}, timeout, maxBodyLength, maxContentLength } = {}, { keys = null } = {}) {
  const d = signedClientDeps;
  const usable = keys || await d.loadKeys(installation._id);
  if (!usable.length) return null;

  const verb = method.toUpperCase();
  const isRead = verb === 'GET';
  // The bytes that are signed must be the bytes that are sent, so they are built here and never re-serialized.
  const body = data === undefined || data === null ? null : Buffer.isBuffer(data) ? data : Buffer.from(JSON.stringify(data), 'utf8');

  let last = null;
  for (const [i, { keyId, key, pending }] of usable.entries()) {
    const started = d.now();
    const signed = signRequest({ pluginId: installation.plugin_id, keyId, key, method: verb, path, body, timestamp: Math.floor(started / 1000) });
    if (overLimit(String(installation._id), started)) {
      const outcome = { ok: false, reason: PUSH_REASONS.RATE_LIMITED, reachedPlugin: false, status: null, code: null, skewSeconds: null };
      await record(installation, { method: verb, route: signed.route, keyId, durationMs: 0 }, outcome);
      return { outcome, status: null, data: null, error: null };
    }

    let response = null; let error = null; let outcome;
    try {
      response = await d.http(verb, `${String(installation.site_url).replace(/\/+$/, '')}${path}`, {
        ...(body ? { data: body } : {}),
        timeout: timeout || (isRead ? READ_TIMEOUT_MS : WRITE_TIMEOUT_MS),
        ...(maxBodyLength ? { maxBodyLength } : {}),
        ...(maxContentLength ? { maxContentLength } : {}),
        validateStatus: () => true,
        headers: { ...headers, ...(body ? { 'Content-Type': contentType } : {}), ...signed.headers },
      }, { viaRequest: true });
      outcome = outcomeOfResponse(response, { now: d.now() });
    } catch (e) {
      error = e;
      outcome = outcomeOfError(e);
    }
    await record(installation, { method: verb, route: signed.route, keyId, durationMs: d.now() - started }, outcome);
    last = { outcome, status: response?.status ?? null, data: response?.data ?? null, error };

    if (outcome.reason === PUSH_REASONS.UNKNOWN_KEY) {
      if (i < usable.length - 1) continue;
      // The site holds none of our keys (e.g. its copy was lost): let the plugin fetch a new one by itself.
      if (!keys) await d.requestRotation({ _id: installation._id }).catch(() => {});
      return last;
    }
    if (outcome.ok && !keys) {
      if (pending) await d.confirmPendingKey(installation._id, keyId).catch(() => {});
      else if (usable[0].pending) await d.discardLostPendingKey(installation._id, usable[0].keyId).catch(() => {});
    }
    return last;
  }
  return last;
}

export default { signedRequest, signedClientDeps, MAX_CALLS_PER_MINUTE };
