import mongoose from 'mongoose';

/**
 * WordPressPluginInstallation Model
 *
 * Represents one installed-and-paired Odito WordPress plugin. Distinct from
 * WordPressConnection (Phase 2): WordPressConnection holds the WordPress
 * Application Password some sites still use for Odito's own server-to-site
 * REST calls (sites with a signing key below use signed requests instead); this model holds the plugin's OWN
 * scoped machine-to-machine credential, issued after pairing, used for
 * every plugin -> Odito call (heartbeat, forms/sync). The two are never
 * merged — the plugin never sees or stores the Application Password (see
 * class-odito-connection.php), and Odito's own dashboard calls never use
 * the plugin credential.
 *
 * One installation per project, same reasoning as WordPressConnection's
 * `{project_id}` unique index (a project has at most one paired WordPress
 * site/plugin).
 */

const PLUGIN_STATUSES = ['active', 'revoked'];

const wordPressPluginInstallationSchema = new mongoose.Schema({
  project_id: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'SeoProject',
    required: true,
  },
  // Links back to the Phase 2 connection this plugin was paired through —
  // not used for authentication (see plugin_id/credential_hash below), only
  // so the dashboard can show "plugin paired via this WordPress connection"
  // and so wordPressService.disconnectWordPress() knows what to revoke.
  wordpress_connection_id: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'WordPressConnection',
    default: null,
  },
  site_url: {
    type: String,
    required: true,
    trim: true,
  },
  // Public identifier the plugin presents alongside its secret on every
  // request (X-Odito-Plugin-Id header) — safe to log, safe to show in the
  // WordPress admin UI (unlike the secret itself, see credential_hash).
  plugin_id: {
    type: String,
    required: true,
    unique: true,
  },
  // SHA-256 hex digest of the plugin's opaque credential. The raw secret is
  // returned to the plugin exactly once, at pairing time, and is never
  // stored — every subsequent request re-hashes the presented secret and
  // compares against this (see pluginAuth.middleware.js).
  credential_hash: {
    type: String,
    required: true,
  },
  // ── Signed requests, Odito -> site (signing/signingKeys.js) ─────────────
  // A second, separate credential: Odito signs its own requests to the site with it, so no Application Password is
  // needed. Encrypted at rest (AES-256-GCM, WORDPRESS_CREDENTIAL_ENCRYPTION_KEY) and never selected by default.
  // `signing_key` is the key the site has proven it holds. `pending_signing_key` was issued but not used successfully
  // yet; it replaces the current one on its first successful call, so a lost response never cuts the site off.
  signing_key: { type: String, default: null, select: false },
  signing_key_id: { type: String, default: null },
  signing_key_confirmed_at: { type: Date, default: null },
  pending_signing_key: { type: String, default: null, select: false },
  pending_signing_key_id: { type: String, default: null },
  pending_signing_key_issued_at: { type: Date, default: null },
  // Set to ask the plugin (in its next heartbeat answer) to fetch a new key.
  signing_rotate_requested_at: { type: Date, default: null },
  // The WordPress administrator who allowed fixes. As reported by the plugin; the plugin itself enforces it.
  wp_user_id: { type: Number, default: null },
  // The id fix records, author ledgers and site limits use for this site. Set with the first signing key: the project's
  // WordPressConnection _id when it has one (its history continues), otherwise a new id. Never changes afterwards.
  connection_ref_id: { type: mongoose.Schema.Types.ObjectId, default: null },
  // As the plugin last reported them (service/pluginTransport.js); shown in Settings only.
  fix_engine_version: { type: String, default: null },
  seo_provider: { type: String, default: null },
  // How the latest signed request ended (reasons: signing/pushOutcome.js).
  last_push: {
    at: { type: Date, default: null },
    ok: { type: Boolean, default: null },
    reason: { type: String, default: null },
    httpStatus: { type: Number, default: null },
    skewSeconds: { type: Number, default: null },
  },
  status: {
    type: String,
    enum: PLUGIN_STATUSES,
    default: 'active',
    index: true,
  },
  plugin_version: {
    type: String,
    default: null,
  },
  wordpress_version: {
    type: String,
    default: null,
  },
  last_seen_at: {
    type: Date,
    default: null,
  },
  last_form_sync_at: {
    type: Date,
    default: null,
  },
  connected_at: {
    type: Date,
    default: Date.now,
  },
  // Set when status transitions to 'revoked' (WordPress disconnect, or a
  // future manual revoke action) — lets the dashboard show *when* access
  // was cut, not just that it was.
  revoked_at: {
    type: Date,
    default: null,
  },
}, {
  timestamps: { createdAt: 'created_at', updatedAt: 'updated_at' },
});

// One plugin installation per project.
wordPressPluginInstallationSchema.index({ project_id: 1 }, { unique: true });

function stripSecrets(doc, ret) {
  delete ret.credential_hash;
  delete ret.signing_key;
  delete ret.pending_signing_key;
  return ret;
}
wordPressPluginInstallationSchema.set('toJSON', { transform: stripSecrets });

export { PLUGIN_STATUSES };

const WordPressPluginInstallation = mongoose.model('WordPressPluginInstallation', wordPressPluginInstallationSchema);
export default WordPressPluginInstallation;
