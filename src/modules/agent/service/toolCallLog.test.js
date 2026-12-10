import '../../../testing/testDbGuard.js'; // refuses odito_dev / remote MongoDB in tests (must stay first)
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import dotenv from 'dotenv';
import mongoose from 'mongoose';

import AgentToolCall from '../model/AgentToolCall.js';
import { createToolCallLogger } from './toolCallLog.js';
import { createLimitsCheck, createRunCapCheck } from '../tools/validation.js';

// Throwaway local MongoDB (random name, dropped at the end). Real model, real counters.
dotenv.config();
const DB_NAME = `odito_agentcalls_test_${crypto.randomBytes(4).toString('hex')}`;
let mongoAvailable = false;
before(async () => {
  try {
    await mongoose.connect(process.env.MONGO_URI || 'mongodb://127.0.0.1:27017', { dbName: DB_NAME, serverSelectionTimeoutMS: 1500 });
    await AgentToolCall.syncIndexes();
    mongoAvailable = true;
  } catch { /* skipped */ }
});
after(async () => {
  // Finish every model's index build first: a late build would re-create the dropped database.
  if (mongoAvailable) { await Promise.all(Object.values(mongoose.models).map((m) => m.init().catch(() => {}))); await mongoose.connection.dropDatabase().catch(() => {}); }
  await mongoose.disconnect().catch(() => {});
});

const projectId = new mongoose.Types.ObjectId().toString();
const userId = new mongoose.Types.ObjectId().toString();
const ctx = Object.freeze({ projectId, userId, runId: '64c0000000000000000000d1', plan: Object.freeze({ id: null }) });
const quiet = { info: () => {} };

test('records are stored with a 30-day TTL index and redacted input', { skip: false }, async (t) => {
  if (!mongoAvailable) return t.skip('MongoDB not available');
  const log = createToolCallLogger({ log: quiet });
  await log({ ctx, tool: 'read_issues', kind: 'read', input: { q: 'x', password: 'p' }, code: 'OK', durationMs: 5, resultChars: 100 });
  const docs = await AgentToolCall.find({ projectId }).lean();
  assert.equal(docs.length, 1);
  assert.equal(docs[0].input.password, '[redacted]');
  const ttl = (await AgentToolCall.collection.indexes()).find((i) => i.expireAfterSeconds);
  assert.equal(ttl.expireAfterSeconds, 30 * 24 * 3600);
});

test('the default counters count from the log: run calls, successful proposals in 15 minutes', async (t) => {
  if (!mongoAvailable) return t.skip('MongoDB not available');
  const log = createToolCallLogger({ log: quiet });
  for (let i = 0; i < 3; i += 1) await log({ ctx, tool: 'propose_meta_title', kind: 'propose', input: {}, code: 'OK', durationMs: 1, resultChars: 1 });
  await log({ ctx, tool: 'propose_meta_title', kind: 'propose', input: {}, code: 'INVALID_INPUT', durationMs: 1, resultChars: 0 });
  // the run now has 5 calls (1 from the test above); 3 successful proposals.
  await assert.rejects(createRunCapCheck({ config: { maxCallsPerRun: 5 } })(ctx), (e) => e.code === 'LIMIT_REACHED' && e.details.limit === 'calls_per_run');
  await createRunCapCheck({ config: { maxCallsPerRun: 6 } })(ctx); // refused calls count, the cap is inclusive of them
  const propCap = createLimitsCheck({ config: { maxCallsPerRun: 99, maxProposalsPer15m: 3 }, getAllowance: () => ({ allowed: true, monthlyToolCalls: null }) });
  await assert.rejects(propCap(ctx, { kind: 'propose' }), (e) => e.details.limit === 'proposals_per_15_minutes');
  await propCap(ctx, { kind: 'read' }); // reads are not proposals
  const roomy = createLimitsCheck({ config: { maxCallsPerRun: 99, maxProposalsPer15m: 4 }, getAllowance: () => ({ allowed: true, monthlyToolCalls: null }) });
  await roomy(ctx, { kind: 'propose' }); // the refused proposal did not count
});
