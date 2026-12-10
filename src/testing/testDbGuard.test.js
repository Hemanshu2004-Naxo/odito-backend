import './testDbGuard.js'; // refuses odito_dev / remote MongoDB in tests (must stay first)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import mongoose from 'mongoose';
import { refusalReason, TestDbRefusedError } from './testDbGuard.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.resolve(here, '..');
const CONNECTS = /mongoose\.connect\(|createConnection\(|MongoClient|openUri\(/;

test('refusalReason: odito_dev and remote hosts refused, local throwaway allowed', () => {
  assert.match(refusalReason({ dbName: 'odito_dev', hosts: ['localhost:27017'] }), /dev database/);
  assert.match(refusalReason({ dbName: 'ODITO_DEV' }), /dev database/);
  assert.match(refusalReason({ dbName: 'odito_test_x', srv: true }), /remote/);
  assert.match(refusalReason({ dbName: 'odito_test_x', hosts: ['odito.example.net:27017'] }), /not local/);
  assert.equal(refusalReason({ dbName: 'odito_test_x', hosts: ['localhost:27017', '127.0.0.1:27018'] }), null);
});

test('mongoose.connect to odito_dev is refused before any query (by URI path and by dbName)', async () => {
  for (const [uri, opts] of [['mongodb://localhost:27017/odito_dev', {}], ['mongodb://localhost:27017', { dbName: 'odito_dev' }]]) {
    await assert.rejects(mongoose.connect(uri, { serverSelectionTimeoutMS: 500, ...opts }), (e) => e instanceof TestDbRefusedError);
    await mongoose.disconnect().catch(() => {});
  }
});

test('every test file that connects to MongoDB imports the guard', () => {
  const missing = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.name === 'node_modules') continue;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.test\.m?js$/.test(e.name)) {
        const s = fs.readFileSync(p, 'utf8');
        if (CONNECTS.test(s) && !s.includes('testing/testDbGuard.js') && !s.includes("'./testDbGuard.js'")) missing.push(path.relative(SRC, p));
      }
    }
  };
  walk(SRC);
  assert.deepEqual(missing, [], `add "import '<rel>/testing/testDbGuard.js';" as the first line of: ${missing.join(', ')}`);
});
