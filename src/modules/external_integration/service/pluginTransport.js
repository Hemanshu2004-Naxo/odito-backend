import WordPressPluginInstallation from '../model/WordPressPluginInstallation.js';
import { signedPushEnabled } from '../signing/signingKeys.js';
import { signedRequest } from '../signing/signedClient.js';
import { PUSH_REASONS as R } from '../signing/pushOutcome.js';
import { describePushFailure } from '../signing/pushErrors.js';
import { normalizeSiteHost } from '../../../utils/siteHost.js';

/**
 * The paired plugin as a WordPress connection.
 *
 * wordPressService hands out ONE connection object per project and every reader and writer passes it back to wpRequest() /
 * uploadMedia(). For a site whose plugin may apply fixes that object is a plugin connection: the same fields as a
 * WordPressConnection (_id, project_id, site_url...), with `transport: 'plugin'`, and requests are signed instead of
 * carrying an Application Password.
 *
 * A saved Application Password of the same site stays as the fallback, used only where it cannot repeat a write:
 *   - the signed request certainly did not run (blocked, wrong clock, key not accepted...), or
 *   - it was a read.
 * A write without a clear answer (timeout, dropped connection) is never sent a second time by any route.
 */

/** Holds a key, i.e. an administrator allowed Odito to apply fixes (plugin 2.0.0+). `row`: an installation, lean or not. */
export function canApplyFixes(row) {
  return signedPushEnabled() && row?.status === 'active' && !!(row.signing_key_id || row.pending_signing_key_id);
}

// After a certain refusal the password goes first for a while. Not after a timeout: that request may still be running.
const FALLBACK_FIRST_MS = 10 * 60_000;
const CERTAIN_BLOCKS = [R.BLOCKED, R.REST_DISABLED, R.CONNECTION_REFUSED];

export function pluginConnection(row, legacy = null) {
  const usable = legacy?.status === 'connected' && normalizeSiteHost(legacy.site_url) === normalizeSiteHost(row.site_url) ? legacy : null;
  const last = row.last_push;
  const blockedJustNow = last?.ok === false && CERTAIN_BLOCKS.includes(last.reason) && Date.now() - new Date(last.at).getTime() < FALLBACK_FIRST_MS;
  return {
    transport: 'plugin',
    // The id fix records, author ledgers and limits are filed under: the earlier WordPressConnection's when there was one.
    _id: row.connection_ref_id || row._id,
    project_id: row.project_id,
    site_url: String(row.site_url).replace(/\/+$/, ''),
    status: 'connected',
    detected_seo_provider: row.seo_provider || legacy?.detected_seo_provider || 'none',
    plugin_summary: legacy?.plugin_summary || null,
    installation: { _id: row._id, project_id: row.project_id, plugin_id: row.plugin_id, site_url: row.site_url },
    fallback: usable,
    // Set once the password had to be used, so the rest of this piece of work does not wait for the same refusal again.
    usePassword: !!usable && blockedJustNow,
  };
}

/** 'plugin' | 'application_password': how this connection last reached the site. */
export const transportOf = (connection) => (connection?.transport === 'plugin' && !connection.usePassword ? 'plugin' : 'application_password');

// The plugin's own refusals. All but a reused nonce mean the request did not run. A reused nonce can mean that a proxy sent
// the same request twice and this is the answer to the second copy, so a write may have run.
const NOT_RUN = new Set(['odito_signature_invalid', 'odito_storage_error', 'odito_route_not_allowed']);
const NO_FALLBACK = new Set([R.RATE_LIMITED, R.URL_BLOCKED, R.SSL_ERROR]);

/**
 * @returns {Promise<{ response: { status, data } } | { fallback: object } | { failure: object }>}
 *   response: the plugin (or WordPress behind it) answered, with any status
 *   fallback: use this WordPressConnection for the request instead
 *   failure:  see describePushFailure()
 */
export async function sendThroughPlugin(connection, request) {
  const isWrite = (request.method || 'GET').toUpperCase() !== 'GET';
  if (connection.usePassword && connection.fallback) return { fallback: connection.fallback };

  const sent = await signedRequest(connection.installation, request);
  const outcome = sent?.outcome || { ok: false, reason: R.UNKNOWN_KEY, reachedPlugin: false, code: null }; // no usable key
  const { reason, code } = outcome;
  if (outcome.ok) {
    if (request.path === '/wp-json/odito/v1/status') await noteStatus(connection, sent.data);
    return { response: { status: sent.status, data: sent.data } };
  }

  const ownRefusal = reason === R.PLUGIN_ERROR && NOT_RUN.has(code);
  if (reason === R.PLUGIN_ERROR && !ownRefusal && code !== 'odito_nonce_reused') {
    if (sent.status !== 401) return { response: { status: sent.status, data: sent.data } };
    return { failure: { code: 'PERMISSION_DENIED', statusCode: 403, message: 'The administrator who allowed Odito to apply fixes does not have permission for this in WordPress.', steps: [] } };
  }

  const didNotRun = outcome.reachedPlugin === false || ownRefusal || [R.CLOCK_SKEW, R.UNKNOWN_KEY, R.RECONNECT_REQUIRED].includes(reason);
  if (connection.fallback && code !== 'odito_route_not_allowed' && !NO_FALLBACK.has(reason) && (didNotRun || !isWrite)) {
    connection.usePassword = true;
    return { fallback: connection.fallback };
  }
  const described = code === 'odito_nonce_reused' ? { reason: 'unknown' } : outcome;
  return { failure: describePushFailure(described, { isWrite, siteUrl: connection.site_url, detail: ownRefusal ? code : null }) };
}

/** Remembers what the plugin reported about itself, for the settings page. Never fails the request. */
async function noteStatus(connection, data) {
  const version = typeof data?.bridge_version === 'string' ? data.bridge_version.slice(0, 20) : null;
  const provider = SEO_PROVIDERS.includes(data?.provider) ? data.provider : null;
  connection.detected_seo_provider = provider || 'none';
  try {
    await WordPressPluginInstallation.updateOne(
      { _id: connection.installation._id, $or: [{ fix_engine_version: { $ne: version } }, { seo_provider: { $ne: provider } }] },
      { $set: { fix_engine_version: version, seo_provider: provider } },
    );
  } catch { /* shown again after the next request */ }
}
const SEO_PROVIDERS = ['rank_math', 'yoast', 'aioseo', 'seopress', 'none', 'multiple'];

/** Why the last signed request could not be used, for the settings page; null when it worked or the site itself answered. */
export function pluginProblem(row) {
  const last = row?.last_push;
  if (!last?.at || last.ok !== false || last.reason === R.PLUGIN_ERROR) return null;
  const { code, title, message, steps } = describePushFailure(last, { siteUrl: row.site_url });
  return { code, title, message, steps, reason: last.reason, at: last.at };
}

export default { canApplyFixes, pluginConnection, transportOf, sendThroughPlugin, pluginProblem };
