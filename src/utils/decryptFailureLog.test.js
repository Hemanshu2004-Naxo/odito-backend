import { test, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import mongoose from 'mongoose';

import { LoggerUtil } from './LoggerUtil.js';
import WordPressConnection, { encryptCredential } from '../modules/external_integration/model/WordPressConnection.js';
import GoogleConnection, { encryptToken as encryptGoogle } from '../modules/app_user/model/GoogleConnection.js';
import SocialAccount, { encryptToken as encryptMeta } from '../modules/social_meta/model/SocialAccount.js';
import PendingMetaConnection from '../modules/social_meta/model/PendingMetaConnection.js';

// Random throwaway keys for this process only. No database: documents are hydrated in memory.
const KEYS = ['WORDPRESS_CREDENTIAL_ENCRYPTION_KEY', 'GOOGLE_TOKEN_ENCRYPTION_KEY', 'META_TOKEN_ENCRYPTION_KEY'];
const newKey = () => crypto.randomBytes(32).toString('hex');
let warn;
beforeEach(() => { for (const k of KEYS) process.env[k] = newKey(); warn = mock.method(LoggerUtil, 'warn', () => {}); });
afterEach(() => mock.restoreAll());

/** Encrypts under the current key, then rotates every key so the value can no longer be decrypted. */
function undecryptable(encrypt, plain) {
  const cipher = encrypt(plain);
  for (const k of KEYS) process.env[k] = newKey();
  return cipher;
}

function assertWarned({ model, field, documentId }, secrets) {
  assert.equal(warn.mock.callCount(), 1, 'exactly one warning');
  const [message, context] = warn.mock.calls[0].arguments;
  assert.match(message, /could not be decrypted/);
  assert.equal(context.model, model);
  assert.equal(context.field, field);
  assert.equal(context.documentId, documentId);
  assert.equal(context.event, 'credential_decrypt_failed');
  const logged = JSON.stringify(warn.mock.calls[0].arguments);
  for (const s of secrets) assert.ok(!logged.includes(s), 'a value or ciphertext reached the log');
  assert.ok(!logged.includes('enc:v1:'));
}

test('WordPressConnection.application_password: failed decrypt returns null and warns with model, field and _id only', () => {
  const plain = 'wp-app-password-plain';
  const cipher = undecryptable(encryptCredential, plain);
  const _id = new mongoose.Types.ObjectId();
  const doc = WordPressConnection.hydrate({ _id, application_password: cipher });
  assert.equal(doc.application_password, null);
  assertWarned({ model: 'WordPressConnection', field: 'application_password', documentId: String(_id) }, [plain, cipher]);
});

test('GoogleConnection.refresh_token and access_token name their own field', () => {
  const plain = 'google-refresh-plain';
  const cipher = undecryptable(encryptGoogle, plain);
  const _id = new mongoose.Types.ObjectId();
  const doc = GoogleConnection.hydrate({ _id, refresh_token: cipher, access_token: cipher });
  assert.equal(doc.refresh_token, null);
  assertWarned({ model: 'GoogleConnection', field: 'refresh_token', documentId: String(_id) }, [plain, cipher]);
  warn.mock.resetCalls();
  assert.equal(doc.access_token, null);
  assertWarned({ model: 'GoogleConnection', field: 'access_token', documentId: String(_id) }, [plain, cipher]);
});

test('SocialAccount.accessToken', () => {
  const plain = 'meta-page-token-plain';
  const cipher = undecryptable(encryptMeta, plain);
  const _id = new mongoose.Types.ObjectId();
  assert.equal(SocialAccount.hydrate({ _id, accessToken: cipher }).accessToken, null);
  assertWarned({ model: 'SocialAccount', field: 'accessToken', documentId: String(_id) }, [plain, cipher]);
});

test('PendingMetaConnection.userAccessToken and pages[].accessToken (reported with the parent document _id)', () => {
  const plain = 'meta-user-token-plain';
  const cipher = undecryptable(encryptMeta, plain);
  const _id = new mongoose.Types.ObjectId();
  const doc = PendingMetaConnection.hydrate({ _id, userAccessToken: cipher, pages: [{ id: 'p1', accessToken: cipher }] });
  assert.equal(doc.userAccessToken, null);
  assertWarned({ model: 'PendingMetaConnection', field: 'userAccessToken', documentId: String(_id) }, [plain, cipher]);
  warn.mock.resetCalls();
  assert.equal(doc.pages[0].accessToken, null);
  assertWarned({ model: 'PendingMetaConnection', field: 'pages.accessToken', documentId: String(_id) }, [plain, cipher]);
});

test('a missing key is reported as a reason code, still without any value', () => {
  const plain = 'wp-plain-for-missing-key';
  const cipher = encryptCredential(plain);
  delete process.env.WORDPRESS_CREDENTIAL_ENCRYPTION_KEY;
  const doc = WordPressConnection.hydrate({ _id: new mongoose.Types.ObjectId(), application_password: cipher });
  assert.equal(doc.application_password, null);
  assert.equal(warn.mock.calls[0].arguments[1].reason, 'KEY_MISSING_OR_INVALID');
});

test('a successful decrypt and a legacy plaintext value log nothing (unchanged behaviour)', () => {
  const ok = WordPressConnection.hydrate({ _id: new mongoose.Types.ObjectId(), application_password: encryptCredential('fine') });
  assert.equal(ok.application_password, 'fine');
  const legacy = WordPressConnection.hydrate({ _id: new mongoose.Types.ObjectId(), application_password: 'legacy-plain' });
  assert.equal(legacy.application_password, 'legacy-plain');
  assert.equal(warn.mock.callCount(), 0);
});
