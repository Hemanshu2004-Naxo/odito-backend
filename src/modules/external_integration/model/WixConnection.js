import mongoose from 'mongoose';
import crypto from 'crypto';
import { logDecryptFailure, documentIdOf } from '../../../utils/decryptFailureLog.js';

/**
 * WixConnection: a project's connection to ONE Wix site, authenticated with a Wix API key (account-level key
 * created in the Wix API Keys Manager) plus the site's ID, sent as `Authorization: <key>` and `wix-site-id: <id>`.
 *
 * Same shape and rules as WordPressConnection.js:
 *   - one connection per project (unique project_id); ownership is enforced by validateProjectAccess on every route;
 *   - the secret (api_key) is AES-256-GCM encrypted at rest with its OWN key (WIX_CREDENTIAL_ENCRYPTION_KEY), decrypted
 *     only on direct property access of a hydrated document, and deleted from every toJSON/toObject;
 *   - the key is never logged, never returned to the frontend after saving (only `api_key_last4` is), and never
 *     reaches an AI prompt (nothing in the agent's tools or data catalog reads this collection).
 */

const ENCRYPTION_ALGORITHM = 'aes-256-gcm';
const ENCRYPTION_PREFIX = 'enc:v1:';

function getEncryptionKey() {
  const keyHex = process.env.WIX_CREDENTIAL_ENCRYPTION_KEY;
  if (!keyHex || keyHex.length !== 64) {
    throw new Error('WIX_CREDENTIAL_ENCRYPTION_KEY must be set to a 64-character hex string (32 bytes)');
  }
  return Buffer.from(keyHex, 'hex');
}

export function encryptWixKey(plainText) {
  if (plainText === null || plainText === undefined || plainText === '') return plainText;
  if (typeof plainText === 'string' && plainText.startsWith(ENCRYPTION_PREFIX)) return plainText;
  const key = getEncryptionKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv(ENCRYPTION_ALGORITHM, key, iv);
  const encrypted = Buffer.concat([cipher.update(String(plainText), 'utf8'), cipher.final()]);
  return `${ENCRYPTION_PREFIX}${iv.toString('hex')}:${cipher.getAuthTag().toString('hex')}:${encrypted.toString('hex')}`;
}

export function decryptWixKey(cipherText, { documentId = null } = {}) {
  if (!cipherText || typeof cipherText !== 'string' || !cipherText.startsWith(ENCRYPTION_PREFIX)) return cipherText;
  try {
    const [ivHex, authTagHex, dataHex] = cipherText.slice(ENCRYPTION_PREFIX.length).split(':');
    const decipher = crypto.createDecipheriv(ENCRYPTION_ALGORITHM, getEncryptionKey(), Buffer.from(ivHex, 'hex'));
    decipher.setAuthTag(Buffer.from(authTagHex, 'hex'));
    return Buffer.concat([decipher.update(Buffer.from(dataHex, 'hex')), decipher.final()]).toString('utf8');
  } catch (error) {
    logDecryptFailure({ model: 'WixConnection', field: 'api_key', documentId, error });
    return null;
  }
}

const wixConnectionSchema = new mongoose.Schema({
  user_id: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  project_id: { type: mongoose.Schema.Types.ObjectId, ref: 'SeoProject', required: true },

  site_id: { type: String, required: [true, 'Wix Site ID is required'], trim: true },
  api_key: {
    type: String,
    required: [true, 'Wix API key is required'],
    set: encryptWixKey,
    get(value) { return decryptWixKey(value, { documentId: documentIdOf(this) }); },
  },
  // Last 4 characters only, so the UI can show which key is stored without ever returning it.
  api_key_last4: { type: String, default: null },

  // not_tested: saved, never tested. connected: last Test Connection matched the homepage. test_failed: it did not.
  status: { type: String, enum: ['not_tested', 'connected', 'test_failed'], default: 'not_tested', index: true },

  // What the last successful Test Connection found. The page id is the Wix STATIC_PAGE item id.
  site_url: { type: String, default: null },        // primary published URL (from Wix)
  homepage: {
    item_id: { type: String, default: null },
    url: { type: String, default: null },
    evidence: { type: [String], default: [] },       // why this item is the homepage (shown to the user)
    matched_at: { type: Date, default: null },
  },
  static_page_count: { type: Number, default: null },

  // Every page Odito can write on Wix (static pages, blog posts, store products), matched by the canonical URL Wix
  // reports for each item. Rebuilt on Test Connection and when a page is not found (at most every few minutes).
  pages: {
    type: [new mongoose.Schema({
      url: { type: String, required: true },
      item_type: { type: String, required: true },   // STATIC_PAGE | BLOG_POST | STORES_PRODUCT
      item_id: { type: String, required: true },
    }, { _id: false })],
    default: [],
  },
  pages_indexed_at: { type: Date, default: null },
  page_counts: { type: mongoose.Schema.Types.Mixed, default: null }, // { STATIC_PAGE: n, BLOG_POST: n, STORES_PRODUCT: n }

  connected_at: { type: Date, default: Date.now },
  last_tested_at: { type: Date, default: null },
  last_error: { type: String, default: null },       // safe message only, never a key or a raw Wix body
  last_error_code: { type: String, default: null },
}, { timestamps: { createdAt: 'created_at', updatedAt: 'updated_at' } });

wixConnectionSchema.index({ project_id: 1 }, { unique: true });

function stripSecrets(doc, ret) {
  delete ret.api_key;
  delete ret.__v;
  return ret;
}
wixConnectionSchema.set('toJSON', { virtuals: true, transform: stripSecrets });
wixConnectionSchema.set('toObject', { virtuals: true, transform: stripSecrets });

const WixConnection = mongoose.models.WixConnection || mongoose.model('WixConnection', wixConnectionSchema);
export default WixConnection;
