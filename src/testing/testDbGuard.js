/**
 * Test database guard: import this FIRST in every test file that touches MongoDB.
 *
 *   import '<relative path>/testing/testDbGuard.js';
 *
 * After this import, opening a database named odito_dev (the dev server's database, which runs a
 * real worker with real paid API clients) or any database on a non-local host throws
 * TestDbRefusedError, so a test can never read or write dev or production data by accident.
 * Point tests at a throwaway database instead, e.g.
 *   MONGO_URI=mongodb://localhost:27017/odito_test_<name> node --test <file>
 *
 * How: every MongoDB access, mongoose included, goes through MongoClient#db(name). Both MongoClient
 * classes in node_modules (the top-level `mongodb` and the copy nested under mongoose) are patched,
 * and so is MongoClient#connect, so the refusal happens before any socket is opened when the
 * database name is already known from the connection string or options.
 *
 * testDbGuard.test.js checks that every *.test.js that connects to MongoDB imports this file.
 */
import { createRequire } from 'node:module';

export const FORBIDDEN_TEST_DB_NAMES = Object.freeze(['odito_dev']);
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

export class TestDbRefusedError extends Error {
  constructor(message) {
    super(message);
    this.name = 'TestDbRefusedError';
    this.code = 'TEST_DB_REFUSED';
  }
}

/** @returns {string|null} why this database must not be used by a test, or null when it is fine */
export function refusalReason({ dbName, hosts = [], srv = false }) {
  if (dbName && FORBIDDEN_TEST_DB_NAMES.includes(String(dbName).toLowerCase())) {
    return `database "${dbName}" is the dev database`;
  }
  if (srv) return 'mongodb+srv connection strings point at a remote cluster';
  const remote = hosts.map((h) => String(h).replace(/:\d+$/, '').toLowerCase()).filter((h) => h && !LOCAL_HOSTS.has(h));
  if (remote.length) return `host ${remote[0]} is not local`;
  return null;
}

function clientInfo(client, dbName) {
  const o = client?.options || {};
  return {
    dbName: dbName ?? o.dbName ?? null,
    hosts: (o.hosts || []).map((h) => (typeof h === 'string' ? h : h?.host || h?.socketPath || '')),
    srv: Boolean(o.srvHost),
  };
}

function refuse(reason) {
  return new TestDbRefusedError(`Test refused to use MongoDB: ${reason}. Run tests against a throwaway database, e.g. MONGO_URI=mongodb://localhost:27017/odito_test_<name>.`);
}

function patch(MongoClient) {
  const proto = MongoClient?.prototype;
  if (!proto || proto.__oditoTestDbGuard) return;
  const origDb = proto.db;
  const origConnect = proto.connect;
  proto.db = function guardedDb(name, options) {
    const reason = refusalReason(clientInfo(this, name));
    if (reason) {
      this.close?.().catch?.(() => {});
      throw refuse(reason);
    }
    return origDb.call(this, name, options);
  };
  proto.connect = function guardedConnect(...args) {
    const reason = refusalReason(clientInfo(this));
    if (reason) return Promise.reject(refuse(reason));
    return origConnect.apply(this, args);
  };
  Object.defineProperty(proto, '__oditoTestDbGuard', { value: true });
}

const require = createRequire(import.meta.url);
patch(require('mongodb').MongoClient);
try {
  // mongoose may carry its own copy of the mongodb driver: resolve it from mongoose's own folder.
  const fromMongoose = createRequire(require.resolve('mongoose'));
  patch(fromMongoose('mongodb').MongoClient);
} catch {
  // mongoose not installed or uses the top-level driver: already patched above.
}

export const TEST_DB_GUARD_ACTIVE = true;
