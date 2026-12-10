import '../../../testing/testDbGuard.js'; // refuses odito_dev / remote MongoDB in tests (must stay first)
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import dotenv from 'dotenv';
import mongoose from 'mongoose';

import AgentToolPolicy from '../model/AgentToolPolicy.js';
import { createToolPolicyStore, policyFor, ToolPolicyError } from './toolPolicyService.js';

// Throwaway local MongoDB (random name, dropped at the end).
dotenv.config();
const DB_NAME = `odito_agentpolicy_test_${crypto.randomBytes(4).toString('hex')}`;
let mongoAvailable = false;
before(async () => {
  try {
    await mongoose.connect(process.env.MONGO_URI || 'mongodb://127.0.0.1:27017', { dbName: DB_NAME, serverSelectionTimeoutMS: 1500 });
    await AgentToolPolicy.syncIndexes();
    mongoAvailable = true;
  } catch { /* skipped */ }
});
after(async () => {
  // Finish every model's index build first: a late build would re-create the dropped database.
  if (mongoAvailable) { await Promise.all(Object.values(mongoose.models).map((m) => m.init().catch(() => {}))); await mongoose.connection.dropDatabase().catch(() => {}); }
  await mongoose.disconnect().catch(() => {});
});
const store = createToolPolicyStore();
const PROJECT = new mongoose.Types.ObjectId();

test('default is "ask"; "never" is stored and read back per project and tool', async (t) => {
  if (!mongoAvailable) return t.skip('local MongoDB not reachable');
  assert.equal(policyFor(await store.getPolicies(PROJECT), 'propose_meta_title'), 'ask');
  await store.setPolicy({ projectId: PROJECT, tool: 'propose_meta_title', mode: 'never' });
  await store.setPolicy({ projectId: PROJECT, tool: 'propose_meta_title', mode: 'never' }); // upsert, not a duplicate
  const policies = await store.getPolicies(PROJECT);
  assert.equal(policyFor(policies, 'propose_meta_title'), 'never');
  assert.equal(policyFor(policies, 'read_issues'), 'ask');
  assert.equal(policyFor(await store.getPolicies(new mongoose.Types.ObjectId()), 'propose_meta_title'), 'ask', 'other projects unaffected');
  assert.equal(await AgentToolPolicy.countDocuments(), 1);
});

test('"auto" cannot be set: refused by the store AND by the model itself', async (t) => {
  if (!mongoAvailable) return t.skip('local MongoDB not reachable');
  await assert.rejects(store.setPolicy({ projectId: PROJECT, tool: 'propose_canonical', mode: 'auto' }), (e) => e instanceof ToolPolicyError && e.code === 'INVALID_POLICY');
  await assert.rejects(AgentToolPolicy.create({ projectId: PROJECT, tool: 'propose_canonical', mode: 'auto' }), /not a valid enum value/);
  await assert.rejects(AgentToolPolicy.findOneAndUpdate({ projectId: PROJECT, tool: 'propose_canonical' }, { $set: { mode: 'auto' } }, { upsert: true, runValidators: true }));
});
