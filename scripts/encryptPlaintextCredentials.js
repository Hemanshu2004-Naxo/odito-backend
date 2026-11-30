/**
 * One-off migration: encrypt credentials that are still stored as plaintext (rows saved before field-level
 * encryption existed). Covers:
 *   wordpressconnections.application_password
 *   googleconnections.refresh_token, googleconnections.access_token
 *   socialaccounts.accessToken
 *   pendingmetaconnections.userAccessToken, pendingmetaconnections.pages[].accessToken
 *
 * DRY RUN BY DEFAULT: connects and prints counts only ("plaintext=X total=Y"); nothing is written.
 * Writes happen only with --apply, and then:
 *   - only values that do NOT start with "enc:v1:" are touched (already-encrypted values are never read or rewritten);
 *   - each value is encrypted with the model's OWN existing function (encryptCredential / encryptToken), never a
 *     second implementation, and decrypted back with the model's own function before it is written;
 *   - every write is conditional on the stored value still being that exact plaintext, so a concurrent update is
 *     never overwritten and a second run changes nothing (idempotent);
 *   - each document is handled on its own; a failure is reported (document _id + a reason code) and the run goes on;
 *   - before the first write, every needed key is proven to work (encrypt + decrypt a probe), or nothing is written.
 * Never printed: a stored value, any part of a token, or a key. Only counts and, on failure, document _ids.
 *
 * Connection: MONGO_URI and MONGO_DB_NAME through config/database.js (the backend's own connect function, which
 * prints the host with credentials removed). Keys: WORDPRESS_CREDENTIAL_ENCRYPTION_KEY, GOOGLE_TOKEN_ENCRYPTION_KEY,
 * META_TOKEN_ENCRYPTION_KEY, read by the model code itself.
 *
 * Usage (from odito_backend/):
 *   npm run migrate:encrypt-credentials              # dry run: counts only
 *   npm run migrate:encrypt-credentials -- --apply   # encrypt plaintext values
 */
import dotenv from 'dotenv';
import mongoose from 'mongoose';
import { pathToFileURL } from 'node:url';

import connectDB from '../src/config/database.js';
import WordPressConnection, { encryptCredential, decryptCredential } from '../src/modules/external_integration/model/WordPressConnection.js';
import GoogleConnection, { encryptToken as encryptGoogleToken, decryptToken as decryptGoogleToken } from '../src/modules/app_user/model/GoogleConnection.js';
import SocialAccount, { encryptToken as encryptMetaToken, decryptToken as decryptMetaToken } from '../src/modules/social_meta/model/SocialAccount.js';
import PendingMetaConnection from '../src/modules/social_meta/model/PendingMetaConnection.js';

export const ENCRYPTED_PREFIX = 'enc:v1:';
/** A stored plaintext value: a non-empty string without the encryption prefix. */
export const PLAINTEXT = Object.freeze({ $type: 'string', $ne: '', $not: /^enc:v1:/ });
const PRESENT = Object.freeze({ $type: 'string', $ne: '' });

/** Every credential field, with the model's own encrypt/decrypt functions and the env key they need. */
export function credentialTargets() {
  const wp = { encrypt: encryptCredential, decrypt: decryptCredential, keyEnv: 'WORDPRESS_CREDENTIAL_ENCRYPTION_KEY' };
  const google = { encrypt: encryptGoogleToken, decrypt: decryptGoogleToken, keyEnv: 'GOOGLE_TOKEN_ENCRYPTION_KEY' };
  const meta = { encrypt: encryptMetaToken, decrypt: decryptMetaToken, keyEnv: 'META_TOKEN_ENCRYPTION_KEY' };
  return [
    { collection: WordPressConnection.collection.collectionName, field: 'application_password', ...wp },
    { collection: GoogleConnection.collection.collectionName, field: 'refresh_token', ...google },
    { collection: GoogleConnection.collection.collectionName, field: 'access_token', ...google },
    { collection: SocialAccount.collection.collectionName, field: 'accessToken', ...meta },
    { collection: PendingMetaConnection.collection.collectionName, field: 'userAccessToken', ...meta },
    { collection: PendingMetaConnection.collection.collectionName, field: 'pages.accessToken', arrayPath: 'pages', arrayField: 'accessToken', ...meta },
  ];
}

const label = (t) => `${t.collection}.${t.field}`;
const reasonOf = (error) => String(error?.code || (/64-character hex/.test(error?.message || '') ? 'KEY_MISSING_OR_INVALID' : error?.message === 'ROUNDTRIP_MISMATCH' ? 'ROUNDTRIP_MISMATCH' : error?.name || 'Error'));

/** Counts only. For an array field, counts elements (and documents that contain at least one plaintext element). */
export async function countTarget(db, t) {
  const coll = db.collection(t.collection);
  if (!t.arrayPath) {
    const [plaintext, total] = await Promise.all([coll.countDocuments({ [t.field]: PLAINTEXT }), coll.countDocuments({ [t.field]: PRESENT })]);
    return { plaintext, total };
  }
  const elementPath = `${t.arrayPath}.${t.arrayField}`;
  const count = async (match) => (await coll.aggregate([{ $unwind: `$${t.arrayPath}` }, { $match: { [elementPath]: match } }, { $count: 'n' }]).toArray())[0]?.n || 0;
  const [plaintext, total, docs] = await Promise.all([
    count(PLAINTEXT), count(PRESENT),
    coll.countDocuments({ [t.arrayPath]: { $elemMatch: { [t.arrayField]: PLAINTEXT } } }),
  ]);
  return { plaintext, total, docsWithPlaintext: docs };
}

/** Proves each key the targets need can encrypt and decrypt, before anything is written. Throws with the env names that failed. */
export function assertKeysWork(targets) {
  const failed = [];
  for (const t of targets) {
    if (failed.includes(t.keyEnv)) continue;
    try {
      const probe = `odito-key-probe-${t.keyEnv}`;
      const enc = t.encrypt(probe);
      if (typeof enc !== 'string' || !enc.startsWith(ENCRYPTED_PREFIX) || t.decrypt(enc) !== probe) failed.push(t.keyEnv);
    } catch {
      failed.push(t.keyEnv);
    }
  }
  if (failed.length) {
    const e = new Error(`Encryption key not usable: ${[...new Set(failed)].join(', ')}. Nothing was written.`);
    e.code = 'KEY_CHECK_FAILED';
    throw e;
  }
}

/** Encrypts one plaintext value with the target's own function and proves it decrypts back. */
function encryptChecked(t, plain) {
  const enc = t.encrypt(plain);
  if (typeof enc !== 'string' || !enc.startsWith(ENCRYPTED_PREFIX) || t.decrypt(enc) !== plain) {
    const e = new Error('ROUNDTRIP_MISMATCH'); e.code = 'ROUNDTRIP_MISMATCH'; throw e;
  }
  return enc;
}

/**
 * Encrypts every plaintext value of one target. Returns counts and the _ids that failed (never a value).
 * Documents are listed by _id first, then each is re-read and written conditionally, so writes never disturb a cursor.
 */
export async function migrateTarget(db, t) {
  const coll = db.collection(t.collection);
  const result = { encrypted: 0, unchanged: 0, failed: [] };
  const filter = t.arrayPath ? { [t.arrayPath]: { $elemMatch: { [t.arrayField]: PLAINTEXT } } } : { [t.field]: PLAINTEXT };
  const ids = (await coll.find(filter, { projection: { _id: 1 } }).toArray()).map((d) => d._id);

  for (const _id of ids) {
    try {
      if (!t.arrayPath) {
        const doc = await coll.findOne({ _id, [t.field]: PLAINTEXT }, { projection: { [t.field]: 1 } });
        if (!doc) { result.unchanged += 1; continue; } // already encrypted/changed since it was listed
        const plain = doc[t.field];
        const enc = encryptChecked(t, plain);
        const r = await coll.updateOne({ _id, [t.field]: plain }, { $set: { [t.field]: enc } });
        if (r.modifiedCount === 1) result.encrypted += 1; else result.unchanged += 1;
        continue;
      }
      const doc = await coll.findOne({ _id }, { projection: { [`${t.arrayPath}.id`]: 1, [`${t.arrayPath}.${t.arrayField}`]: 1 } });
      for (const el of doc?.[t.arrayPath] || []) {
        const plain = el?.[t.arrayField];
        if (typeof plain !== 'string' || plain === '' || plain.startsWith(ENCRYPTED_PREFIX)) continue;
        const enc = encryptChecked(t, plain);
        const elementMatch = { [`el.${t.arrayField}`]: plain, ...(el.id != null ? { 'el.id': el.id } : {}) };
        const r = await coll.updateOne({ _id }, { $set: { [`${t.arrayPath}.$[el].${t.arrayField}`]: enc } }, { arrayFilters: [elementMatch] });
        if (r.modifiedCount === 1) result.encrypted += 1; else result.unchanged += 1;
      }
    } catch (error) {
      result.failed.push({ _id: String(_id), reason: reasonOf(error) });
    }
  }
  return result;
}

/**
 * Runs the migration against a connected database. Pure orchestration, used by main() and by tests.
 * @param {import('mongodb').Db} db
 * @param {{ apply?: boolean, targets?: Array, log?: (line: string) => void }} [options]
 * @returns {Promise<{ ok: boolean, rows: Array }>}
 */
export async function runMigration(db, { apply = false, targets = credentialTargets(), log = console.log } = {}) {
  log(`mode: ${apply ? 'APPLY (writes encrypted values)' : 'DRY RUN (counts only, nothing is written)'}`);
  if (apply) assertKeysWork(targets);
  const rows = [];
  let ok = true;
  for (const t of targets) {
    const before = await countTarget(db, t);
    const extra = before.docsWithPlaintext != null ? ` docs_with_plaintext=${before.docsWithPlaintext}` : '';
    if (!apply) {
      log(`${label(t)} plaintext=${before.plaintext} total=${before.total}${extra}`);
      rows.push({ target: label(t), before });
      continue;
    }
    const res = await migrateTarget(db, t);
    const after = await countTarget(db, t);
    log(`${label(t)} plaintext_before=${before.plaintext} encrypted=${res.encrypted} unchanged=${res.unchanged} failed=${res.failed.length} plaintext_after=${after.plaintext} total=${after.total}`);
    for (const f of res.failed) log(`  failed _id=${f._id} reason=${f.reason}`);
    if (res.failed.length) ok = false;
    rows.push({ target: label(t), before, result: res, after });
  }
  return { ok, rows };
}

async function main() {
  dotenv.config();
  const apply = process.argv.includes('--apply');
  await connectDB(); // prints host and database name only (credentials stripped)
  try {
    const { ok } = await runMigration(mongoose.connection.db, { apply });
    process.exitCode = ok ? 0 : 1;
  } catch (error) {
    console.error(`Migration stopped: ${error.code || error.name}: ${error.code === 'KEY_CHECK_FAILED' ? error.message : 'see the reason code'}`);
    process.exitCode = 1;
  } finally {
    await mongoose.disconnect();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
