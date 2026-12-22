import crypto from 'node:crypto';
import WordPressPluginInstallation from '../model/WordPressPluginInstallation.js';
import { encryptCredential, decryptCredential } from '../model/WordPressConnection.js';

/**
 * The signing key of a paired plugin: issue, read, confirm, clear. Only this file touches the stored key fields.
 *
 * A new key is always issued as PENDING and becomes the current one on its first successful signed call. Until then
 * Odito tries the pending key first and falls back to the current one when the plugin answers "unknown key", so a
 * rotation whose response got lost on the way to the site changes nothing.
 */

/** On unless WORDPRESS_SIGNED_PUSH_ENABLED=false (the emergency switch): then no key is issued and no signed request is sent. */
export function signedPushEnabled(env = process.env) {
  return String(env.WORDPRESS_SIGNED_PUSH_ENABLED || '').trim().toLowerCase() !== 'false';
}

const NO_KEYS = Object.freeze({
  signing_key: null, signing_key_id: null, signing_key_confirmed_at: null,
  pending_signing_key: null, pending_signing_key_id: null, pending_signing_key_issued_at: null,
  signing_rotate_requested_at: null,
});

/** The $set that removes every signing key (a new pairing, or a revoked one). */
export const clearedKeys = () => ({ ...NO_KEYS });

/** @returns {{ keyId: string, key: string, fields: object }} the raw key (for the plugin, once) and the encrypted $set */
export function newPendingKey(now = new Date()) {
  const key = crypto.randomBytes(32).toString('base64url');
  const keyId = `k_${crypto.randomBytes(8).toString('hex')}`;
  return {
    key,
    keyId,
    fields: { pending_signing_key: encryptCredential(key), pending_signing_key_id: keyId, pending_signing_key_issued_at: now, signing_rotate_requested_at: null },
  };
}

/** The keys to try, newest first, decrypted. Empty when there are none, or the installation is not active. */
export async function loadKeys(installationId) {
  const row = await WordPressPluginInstallation.findOne({ _id: installationId, status: 'active' })
    .select('+signing_key +pending_signing_key signing_key_id pending_signing_key_id').lean();
  const read = (field) => decryptCredential(row[field], { model: 'WordPressPluginInstallation', field, documentId: String(installationId) });
  const keys = [];
  if (row?.pending_signing_key) keys.push({ keyId: row.pending_signing_key_id, key: read('pending_signing_key'), pending: true });
  if (row?.signing_key) keys.push({ keyId: row.signing_key_id, key: read('signing_key'), pending: false });
  return keys.filter((k) => k.key && k.keyId); // a key that cannot be decrypted (logged there) is not usable
}

/** The pending key worked: it becomes the current key and the previous one is gone. No-op when another key took its place. */
export async function confirmPendingKey(installationId, keyId, now = new Date()) {
  const result = await WordPressPluginInstallation.updateOne(
    { _id: installationId, status: 'active', pending_signing_key_id: keyId },
    [{ $set: {
      signing_key: '$pending_signing_key', signing_key_id: '$pending_signing_key_id', signing_key_confirmed_at: now,
      pending_signing_key: null, pending_signing_key_id: null, pending_signing_key_issued_at: null,
    } }],
    { updatePipeline: true },
  );
  return result.modifiedCount > 0;
}

/**
 * The site still uses the previous key, so the pending one never arrived there: drop it and ask the plugin to fetch
 * another. Only once it is old enough that the site cannot still be storing it.
 */
export async function discardLostPendingKey(installationId, keyId, now = new Date()) {
  await WordPressPluginInstallation.updateOne(
    { _id: installationId, status: 'active', pending_signing_key_id: keyId, pending_signing_key_issued_at: { $lt: new Date(now.getTime() - 10 * 60_000) } },
    { $set: { pending_signing_key: null, pending_signing_key_id: null, pending_signing_key_issued_at: null, signing_rotate_requested_at: now } },
  );
}

/** Asks the plugin to fetch a new key: its next heartbeat answer says so. */
export async function requestRotation(filter, now = new Date()) {
  const result = await WordPressPluginInstallation.updateOne({ ...filter, status: 'active' }, { $set: { signing_rotate_requested_at: now } });
  return result.matchedCount > 0;
}

export default { signedPushEnabled, clearedKeys, newPendingKey, loadKeys, confirmPendingKey, discardLostPendingKey, requestRotation };
