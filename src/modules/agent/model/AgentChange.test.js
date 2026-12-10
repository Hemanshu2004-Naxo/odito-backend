import '../../../testing/testDbGuard.js'; // refuses odito_dev / remote MongoDB in tests (must stay first)
import { describe, test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import mongoose from 'mongoose';

import AgentChange, { CHANGE_STATUSES, TRANSITIONS, OPEN_STATUSES, assertTransitionAllowed, TransitionError } from './AgentChange.js';

// Real local MongoDB, THROWAWAY database (random name, dropped at the end). Skips itself if MongoDB is unreachable.
dotenv.config();
const DB_NAME = `odito_agentchange_test_${crypto.randomBytes(4).toString('hex')}`;
let mongoAvailable = false;
before(async () => {
  try {
    await mongoose.connect(process.env.MONGO_URI || 'mongodb://127.0.0.1:27017', { dbName: DB_NAME, serverSelectionTimeoutMS: 1500 });
    await AgentChange.syncIndexes();
    mongoAvailable = true;
  } catch { /* skipped below */ }
});
after(async () => {
  // Finish every model's index build first: a late build would re-create the dropped database.
  if (mongoAvailable) { await Promise.all(Object.values(mongoose.models).map((m) => m.init().catch(() => {}))); await mongoose.connection.dropDatabase().catch(() => {}); }
  await mongoose.disconnect().catch(() => {});
});
beforeEach(async () => { if (mongoAvailable) await AgentChange.deleteMany({}); });

const PROJECT = new mongoose.Types.ObjectId();
const OTHER_PROJECT = new mongoose.Types.ObjectId();
const USER = new mongoose.Types.ObjectId();
const fp = () => crypto.randomBytes(32).toString('hex');
const make = (over = {}) => {
  const fingerprint = over.fingerprint || fp();
  const status = over.status || 'proposed';
  return AgentChange.create({
    projectId: PROJECT, tool: 'meta_description',
    target: { type: 'page', id: 42, url: 'https://shop.example/about', field: 'meta_description' },
    before: 'old', after: 'new', fingerprint, openKey: OPEN_STATUSES.includes(status) ? fingerprint : null,
    proposedBy: { kind: 'test' }, ...over, status,
  });
};

describe('transition table (pure, no database)', () => {
  test('every listed transition is accepted', () => {
    for (const [from, tos] of Object.entries(TRANSITIONS)) for (const to of tos) assert.doesNotThrow(() => assertTransitionAllowed(from, to), `${from} -> ${to}`);
  });

  test('every transition NOT listed is refused with INVALID_TRANSITION', () => {
    let refused = 0;
    for (const from of CHANGE_STATUSES) for (const to of CHANGE_STATUSES) {
      if (TRANSITIONS[from].includes(to)) continue;
      assert.throws(() => assertTransitionAllowed(from, to), (e) => e instanceof TransitionError && e.code === 'INVALID_TRANSITION', `${from} -> ${to}`);
      refused += 1;
    }
    assert.ok(refused > 100);
  });

  test('key invariants: nothing executes without approval; nothing is undone unless it was executed; terminal states stay terminal', () => {
    assert.throws(() => assertTransitionAllowed('proposed', 'executing'));
    assert.throws(() => assertTransitionAllowed('rejected', 'approved'));
    assert.throws(() => assertTransitionAllowed('expired', 'executing'));
    assert.throws(() => assertTransitionAllowed('proposed', 'rolling_back'));
    assert.throws(() => assertTransitionAllowed('failed', 'rolling_back'));
    assert.throws(() => assertTransitionAllowed('rollback_conflict', 'rolling_back'));
    for (const t of ['rejected', 'expired', 'failed', 'rollback_conflict']) assert.deepEqual(TRANSITIONS[t], []);
    // An undone change can only be put back by a reapply, which starts a new write (executing); never approved again.
    assert.deepEqual(TRANSITIONS.rolled_back, ['executing']);
    assert.throws(() => assertTransitionAllowed('rolled_back', 'verified'));
    assert.throws(() => assertTransitionAllowed('rolled_back', 'approved'));
  });

  test('a multi-status "from" must allow the target from every one of them', () => {
    assert.doesNotThrow(() => assertTransitionAllowed(['executed', 'verified'], 'rolling_back'));
    assert.throws(() => assertTransitionAllowed(['executed', 'failed'], 'rolling_back'));
    assert.throws(() => assertTransitionAllowed([], 'approved'));
    assert.throws(() => assertTransitionAllowed('proposed', 'nonsense'));
  });
});

describe('AgentChange model (throwaway MongoDB)', () => {
  test('schema refuses an unknown status and an unknown tool', async (t) => {
    if (!mongoAvailable) return t.skip('local MongoDB not reachable');
    await assert.rejects(make({ status: 'done' }));
    await assert.rejects(make({ tool: 'delete_site' }));
  });

  test('an invalid transition is refused before the database is touched, and the change is unchanged', async (t) => {
    if (!mongoAvailable) return t.skip('local MongoDB not reachable');
    const c = await make();
    await assert.rejects(AgentChange.transition({ id: c._id, projectId: PROJECT, from: 'proposed', to: 'executing' }), (e) => e.code === 'INVALID_TRANSITION');
    assert.equal((await AgentChange.findById(c._id)).status, 'proposed');
  });

  test('an allowed transition from the wrong CURRENT status returns null and changes nothing', async (t) => {
    if (!mongoAvailable) return t.skip('local MongoDB not reachable');
    const c = await make();
    assert.equal(await AgentChange.transition({ id: c._id, projectId: PROJECT, from: 'approved', to: 'executing' }), null);
    const fresh = await AgentChange.findById(c._id);
    assert.equal(fresh.status, 'proposed');
    assert.equal(fresh.history.length, 0);
  });

  test('a transition naming another project matches nothing', async (t) => {
    if (!mongoAvailable) return t.skip('local MongoDB not reachable');
    const c = await make();
    assert.equal(await AgentChange.transition({ id: c._id, projectId: OTHER_PROJECT, from: 'proposed', to: 'approved' }), null);
    assert.equal((await AgentChange.findById(c._id)).status, 'proposed');
  });

  test('a successful transition sets fields, appends history, and clears openKey when the change stops being open', async (t) => {
    if (!mongoAvailable) return t.skip('local MongoDB not reachable');
    const c = await make();
    const approved = await AgentChange.transition({ id: c._id, projectId: PROJECT, from: 'proposed', to: 'approved', by: USER, set: { 'approval.userId': USER, 'approval.fingerprint': c.fingerprint } });
    assert.equal(approved.status, 'approved');
    assert.equal(approved.openKey, c.fingerprint, 'approved is still open');
    assert.equal(String(approved.approval.userId), String(USER));
    assert.equal(approved.history.at(-1).status, 'approved');
    assert.equal(String(approved.history.at(-1).by), String(USER));
    const executing = await AgentChange.transition({ id: c._id, projectId: PROJECT, from: 'approved', to: 'executing', set: { 'lease.holder': 'w1', 'lease.until': new Date(Date.now() + 60_000) } });
    assert.equal(executing.openKey, null);
    assert.equal(executing.lease.holder, 'w1');
    const verified = await AgentChange.transition({ id: c._id, projectId: PROJECT, from: 'executing', to: 'verified' });
    assert.equal(verified.lease.until, null, 'the lease is released when the change leaves executing');
    assert.deepEqual(verified.history.map((h) => h.status), ['approved', 'executing', 'verified']);
  });

  test('concurrent approvals: exactly one of 10 succeeds', async (t) => {
    if (!mongoAvailable) return t.skip('local MongoDB not reachable');
    const c = await make();
    const results = await Promise.all(Array.from({ length: 10 }, () => AgentChange.transition({ id: c._id, projectId: PROJECT, from: 'proposed', to: 'approved', by: USER })));
    assert.equal(results.filter(Boolean).length, 1);
    assert.equal((await AgentChange.findById(c._id)).history.length, 1);
  });

  test('concurrent executions of one approval: exactly one starts (approval used once)', async (t) => {
    if (!mongoAvailable) return t.skip('local MongoDB not reachable');
    const c = await make({ status: 'approved', approval: { userId: USER, fingerprint: 'x', expiresAt: new Date(Date.now() + 3_600_000) } });
    const start = () => AgentChange.transition({
      id: c._id, projectId: PROJECT, from: 'approved', to: 'executing',
      filter: { 'approval.usedAt': null, 'approval.expiresAt': { $gt: new Date() } },
      set: { 'approval.usedAt': new Date() },
    });
    const results = await Promise.all(Array.from({ length: 10 }, start));
    assert.equal(results.filter(Boolean).length, 1);
  });

  test('concurrent undos: exactly one moves a verified change to rolling_back', async (t) => {
    if (!mongoAvailable) return t.skip('local MongoDB not reachable');
    const c = await make({ status: 'verified' });
    const results = await Promise.all(Array.from({ length: 10 }, () => AgentChange.transition({ id: c._id, projectId: PROJECT, from: ['executed', 'verified'], to: 'rolling_back' })));
    assert.equal(results.filter(Boolean).length, 1);
  });

  test('one open change per fingerprint per project (database guarantee); allowed again once the first is closed', async (t) => {
    if (!mongoAvailable) return t.skip('local MongoDB not reachable');
    const fingerprint = fp();
    const first = await make({ fingerprint });
    await assert.rejects(make({ fingerprint }), (e) => e.code === 11000);
    await make({ fingerprint, projectId: OTHER_PROJECT }); // another project: independent
    await AgentChange.transition({ id: first._id, projectId: PROJECT, from: 'proposed', to: 'rejected' });
    await assert.doesNotReject(make({ fingerprint }));
  });
});

describe('project deletion', () => {
  test('agent_changes is registered with the project cascade delete', () => {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const text = fs.readFileSync(path.join(here, '../../app_user/service/projectCascadeDeleteService.js'), 'utf8');
    assert.match(text, /collection:\s*'agent_changes',\s*field:\s*'projectId'/);
    assert.equal(AgentChange.collection.collectionName, 'agent_changes');
  });
});
