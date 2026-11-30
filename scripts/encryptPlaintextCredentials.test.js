import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import dotenv from 'dotenv';
import { MongoClient, ObjectId } from 'mongodb';

import { runMigration, credentialTargets, countTarget } from './encryptPlaintextCredentials.js';
import { encryptCredential, decryptCredential } from '../src/modules/external_integration/model/WordPressConnection.js';
import { encryptToken as encryptGoogle, decryptToken as decryptGoogle } from '../src/modules/app_user/model/GoogleConnection.js';
import { encryptToken as encryptMeta, decryptToken as decryptMeta } from '../src/modules/social_meta/model/SocialAccount.js';

// Real local MongoDB, but a THROWAWAY database (random name, dropped at the end): dev data is never read or written.
// Keys are random test keys set for this process only; the real keys from .env are overwritten in memory, never printed.
dotenv.config();
const KEY_ENVS = ['WORDPRESS_CREDENTIAL_ENCRYPTION_KEY', 'GOOGLE_TOKEN_ENCRYPTION_KEY', 'META_TOKEN_ENCRYPTION_KEY'];
for (const k of KEY_ENVS) process.env[k] = crypto.randomBytes(32).toString('hex');

const DB_NAME = `odito_credmig_test_${crypto.randomBytes(4).toString('hex')}`;
let client; let db; let mongoAvailable = false;

// Fake plaintext values (not real credentials) that must never appear in any log line.
const P = { wp: 'wp-plain-AAAA', google: 'google-refresh-plain-BBBB', social: 'meta-page-plain-CCCC', pendingUser: 'meta-user-plain-DDDD', page1: 'meta-pagetoken-plain-EEEE' };
const ids = {};

before(async () => {
  try {
    client = new MongoClient(process.env.MONGO_URI || 'mongodb://127.0.0.1:27017', { serverSelectionTimeoutMS: 1500 });
    await client.connect();
    db = client.db(DB_NAME);
    mongoAvailable = true;
  } catch { /* tests skip themselves */ }
});
after(async () => {
  if (mongoAvailable) await db.dropDatabase().catch(() => {});
  await client?.close().catch(() => {});
});

async function seed() {
  const t = credentialTargets();
  const c = (name) => db.collection(t.find((x) => x.collection.startsWith(name)).collection);
  await db.dropDatabase();
  ids.wpPlain = new ObjectId(); ids.wpEnc = new ObjectId(); ids.google = new ObjectId(); ids.social = new ObjectId(); ids.pending = new ObjectId();
  ids.wpEncValue = encryptCredential('wp-already-encrypted');
  ids.googleAccessEnc = encryptGoogle('google-access-already-encrypted');
  ids.page2Enc = encryptMeta('page2-already-encrypted');
  await c('wordpress').insertMany([
    { _id: ids.wpPlain, site_url: 'https://a.example', application_password: P.wp },
    { _id: ids.wpEnc, site_url: 'https://b.example', application_password: ids.wpEncValue },
  ]);
  await c('google').insertOne({ _id: ids.google, refresh_token: P.google, access_token: ids.googleAccessEnc });
  await c('social').insertOne({ _id: ids.social, accessToken: P.social });
  await c('pending').insertOne({
    _id: ids.pending, userAccessToken: P.pendingUser,
    pages: [{ id: 'p1', accessToken: P.page1 }, { id: 'p2', accessToken: ids.page2Enc }, { id: 'p3', accessToken: null }],
  });
  return c;
}

const snapshot = async () => {
  const out = {};
  for (const name of (await db.listCollections().toArray()).map((x) => x.name).sort()) out[name] = await db.collection(name).find().sort({ _id: 1 }).toArray();
  return JSON.stringify(out);
};
const capture = () => { const lines = []; return { lines, log: (l) => lines.push(l) }; };
const assertNoSecretsIn = (lines) => {
  const text = lines.join('\n');
  for (const v of Object.values(P)) assert.ok(!text.includes(v), 'a plaintext value reached the log');
  assert.ok(!/enc:v1:/.test(text), 'ciphertext reached the log');
};

describe('encryptPlaintextCredentials', () => {
  test('dry run: plaintext values are detected and counted; nothing is written', async (t) => {
    if (!mongoAvailable) return t.skip('local MongoDB not reachable');
    await seed();
    const before = await snapshot();
    const { lines, log } = capture();
    await runMigration(db, { apply: false, log });
    assert.equal(await snapshot(), before, 'dry run changed the database');
    assert.match(lines[0], /DRY RUN/);
    const line = (target) => lines.find((l) => l.startsWith(target));
    assert.match(line('wordpressconnections.application_password'), /plaintext=1 total=2/);
    assert.match(line('googleconnections.refresh_token'), /plaintext=1 total=1/);
    assert.match(line('googleconnections.access_token'), /plaintext=0 total=1/);
    assert.match(line('socialaccounts.accessToken'), /plaintext=1 total=1/);
    assert.match(line('pendingmetaconnections.userAccessToken'), /plaintext=1 total=1/);
    assert.match(line('pendingmetaconnections.pages.accessToken'), /plaintext=1 total=2 docs_with_plaintext=1/);
    assertNoSecretsIn(lines);
  });

  test('apply: plaintext is encrypted with the models\' own functions; already-encrypted values are untouched', async (t) => {
    if (!mongoAvailable) return t.skip('local MongoDB not reachable');
    const c = await seed();
    const { lines, log } = capture();
    const { ok } = await runMigration(db, { apply: true, log });
    assert.equal(ok, true);

    const wpPlain = await c('wordpress').findOne({ _id: ids.wpPlain });
    assert.ok(wpPlain.application_password.startsWith('enc:v1:'));
    assert.equal(decryptCredential(wpPlain.application_password), P.wp);
    assert.equal((await c('wordpress').findOne({ _id: ids.wpEnc })).application_password, ids.wpEncValue, 'already encrypted: byte-identical');
    assert.equal((await c('wordpress').findOne({ _id: ids.wpPlain })).site_url, 'https://a.example', 'other fields untouched');

    const g = await c('google').findOne({ _id: ids.google });
    assert.equal(decryptGoogle(g.refresh_token), P.google);
    assert.equal(g.access_token, ids.googleAccessEnc);

    assert.equal(decryptMeta((await c('social').findOne({ _id: ids.social })).accessToken), P.social);

    const pending = await c('pending').findOne({ _id: ids.pending });
    assert.equal(decryptMeta(pending.userAccessToken), P.pendingUser);
    assert.equal(decryptMeta(pending.pages[0].accessToken), P.page1);
    assert.equal(pending.pages[1].accessToken, ids.page2Enc);
    assert.equal(pending.pages[2].accessToken, null);

    for (const target of credentialTargets()) assert.equal((await countTarget(db, target)).plaintext, 0, `${target.field} still has plaintext`);
    assertNoSecretsIn(lines);
  });

  test('a second run changes nothing (idempotent)', async (t) => {
    if (!mongoAvailable) return t.skip('local MongoDB not reachable');
    await seed();
    await runMigration(db, { apply: true, log: () => {} });
    const afterFirst = await snapshot();
    const { lines, log } = capture();
    const { ok } = await runMigration(db, { apply: true, log });
    assert.equal(ok, true);
    assert.equal(await snapshot(), afterFirst);
    for (const l of lines.slice(1)) assert.match(l, /encrypted=0 /);
  });

  test('a missing key stops the run before ANY write', async (t) => {
    if (!mongoAvailable) return t.skip('local MongoDB not reachable');
    await seed();
    const before = await snapshot();
    const saved = process.env.META_TOKEN_ENCRYPTION_KEY;
    delete process.env.META_TOKEN_ENCRYPTION_KEY;
    try {
      await assert.rejects(runMigration(db, { apply: true, log: () => {} }), (e) => e.code === 'KEY_CHECK_FAILED' && e.message.includes('META_TOKEN_ENCRYPTION_KEY') && !e.message.includes(saved));
      assert.equal(await snapshot(), before, 'nothing was written, not even for the targets whose keys work');
    } finally {
      process.env.META_TOKEN_ENCRYPTION_KEY = saved;
    }
  });

  test('a per-document failure is reported by _id only and the other documents are still migrated', async (t) => {
    if (!mongoAvailable) return t.skip('local MongoDB not reachable');
    const c = await seed();
    const second = new ObjectId();
    await c('wordpress').insertOne({ _id: second, site_url: 'https://c.example', application_password: 'wp-plain-ZZZZ' });
    const [wpTarget] = credentialTargets();
    const flaky = { ...wpTarget, encrypt: (v) => { if (v === P.wp) { const e = new Error(`boom ${v}`); e.code = 'TEST_FAILURE'; throw e; } return encryptCredential(v); } };
    const { lines, log } = capture();
    const { ok, rows } = await runMigration(db, { apply: true, targets: [flaky], log });
    assert.equal(ok, false);
    assert.deepEqual(rows[0].result.failed, [{ _id: String(ids.wpPlain), reason: 'TEST_FAILURE' }]);
    assert.equal(rows[0].result.encrypted, 1);
    assert.equal((await c('wordpress').findOne({ _id: ids.wpPlain })).application_password, P.wp, 'the failed document is left as it was');
    assert.ok((await c('wordpress').findOne({ _id: second })).application_password.startsWith('enc:v1:'));
    assert.ok(lines.some((l) => l === `  failed _id=${ids.wpPlain} reason=TEST_FAILURE`));
    assert.ok(!lines.join('\n').includes(P.wp) && !lines.join('\n').includes('wp-plain-ZZZZ'));
  });
});
