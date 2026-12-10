import '../../../testing/testDbGuard.js'; // refuses odito_dev / remote MongoDB in tests (must stay first)
import { describe, test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import dotenv from 'dotenv';
import mongoose from 'mongoose';

import AgentChange from '../model/AgentChange.js';
import { createChangeService, changeFingerprint, ChangeError } from './changeService.js';
import { runAgentChangeSweepOnce } from './changeScheduler.js';
import { WriterError } from '../tools/writerContract.js';
import { isVersionAtLeast } from '../../external_integration/service/seoBridgeVersion.js';

// Throwaway local MongoDB (random name, dropped at the end). The site is an in-memory fake: no WordPress, no network.
dotenv.config();
const DB_NAME = `odito_agentsvc_test_${crypto.randomBytes(4).toString('hex')}`;
let mongoAvailable = false;
before(async () => {
  try {
    await mongoose.connect(process.env.MONGO_URI || 'mongodb://127.0.0.1:27017', { dbName: DB_NAME, serverSelectionTimeoutMS: 1500 });
    await AgentChange.syncIndexes();
    mongoAvailable = true;
  } catch { /* skipped */ }
});
after(async () => {
  // Finish every model's index build first: a late build would re-create the dropped database.
  if (mongoAvailable) { await Promise.all(Object.values(mongoose.models).map((m) => m.init().catch(() => {}))); await mongoose.connection.dropDatabase().catch(() => {}); }
  await mongoose.disconnect().catch(() => {});
});

const PROJECT = new mongoose.Types.ObjectId();
const OTHER_PROJECT = new mongoose.Types.ObjectId();
const USER = new mongoose.Types.ObjectId();
const PAGE = 'https://shop.example/about';
const BEFORE = 'Old meta description that is long enough to be valid for the test page.';
const AFTER = 'New meta description written by the agent, long enough to pass the bounds.';
const HUMAN = 'A human edited this meta description by hand after the agent wrote it.';

// ── fake site + writer ──────────────────────────────────────────────────────────────────────────────────────────────
let site; let clock; let svc;
function makeSite({ version = '1.6.0' } = {}) {
  const store = new Map([['42', BEFORE]]);
  const calls = { read: 0, write: 0, restore: 0 };
  const fail = { read: null, write: null, restore: null };
  const bridge = { installed: true, version };
  const applyWrite = (kind) => async (_site, target, value, { expected, conditional }) => {
    calls[kind] += 1;
    const id = String(target.id);
    if (fail[kind]) {
      const e = fail[kind]; fail[kind] = null;
      if (e.landed) store.set(id, value);
      throw e;
    }
    if (conditional && store.get(id) !== expected) throw new WriterError('conflict', 'CONFLICT', 'stored value differs');
    store.set(id, value);
    return { conditional };
  };
  const writer = {
    tool: 'meta_description',
    resolveTarget: async (_s, t) => ({ type: 'page', id: 42, url: t.url, field: 'meta_description' }),
    validate: (value) => { if (typeof value !== 'string' || value.length < 50 || value.length > 320) throw new WriterError('refused', 'VALUE_OUT_OF_BOUNDS', 'Meta description must be 50-320 characters.'); },
    minBridgeVersion: () => '1.5.0',
    conditionalWrites: (s) => isVersionAtLeast(s.bridge.version, '1.7.0', { unknownIs: false }),
    readLive: async (_s, target) => { calls.read += 1; if (fail.read) { const e = fail.read; fail.read = null; throw e; } return store.get(String(target.id)) ?? null; },
    write: applyWrite('write'),
    restore: applyWrite('restore'),
  };
  return { store, calls, fail, bridge, writer };
}
const NOW0 = new Date('2026-11-24T10:00:00Z');
beforeEach(async () => {
  if (mongoAvailable) await AgentChange.deleteMany({});
  site = makeSite();
  clock = { t: NOW0.getTime() };
  svc = createChangeService({
    writers: { meta_description: site.writer },
    siteContext: async (projectId) => ({ projectId: String(projectId), connection: {}, bridge: site.bridge }),
    now: () => new Date(clock.t),
    holder: 'test',
    log: { info() {} },
  });
});
const hours = (h) => { clock.t += h * 3_600_000; };
const proposeOne = (over = {}) => svc.propose({ projectId: PROJECT, tool: 'meta_description', target: { url: PAGE }, after: AFTER, proposedBy: { kind: 'test' }, ...over });
const asCode = (code) => (e) => e instanceof ChangeError && e.code === code;
const skip = (t) => !mongoAvailable && t.skip('local MongoDB not reachable');

describe('propose', () => {
  test('reads the live value as before, stores after, and returns the identical open proposal instead of a duplicate', async (t) => {
    if (skip(t)) return;
    const first = await proposeOne();
    assert.equal(first.created, true);
    assert.equal(first.change.before, BEFORE);
    assert.equal(first.change.after, AFTER);
    assert.equal(first.change.status, 'proposed');
    assert.equal(first.change.fingerprint, changeFingerprint({ projectId: PROJECT, tool: 'meta_description', target: first.change.target, before: BEFORE, after: AFTER }));
    const again = await proposeOne();
    assert.equal(again.created, false);
    assert.equal(String(again.change._id), String(first.change._id));
    assert.equal(await AgentChange.countDocuments(), 1);
  });

  test('a value outside the writer bounds is refused (VALUE_OUT_OF_BOUNDS); a value equal to the live one is NO_CHANGE', async (t) => {
    if (skip(t)) return;
    await assert.rejects(proposeOne({ after: 'too short' }), asCode('VALUE_OUT_OF_BOUNDS'));
    await assert.rejects(proposeOne({ after: BEFORE }), asCode('NO_CHANGE'));
    assert.equal(await AgentChange.countDocuments(), 0);
  });

  test('old Bridge (or none) is refused: BRIDGE_REQUIRED', async (t) => {
    if (skip(t)) return;
    site.bridge.version = '1.4.0';
    await assert.rejects(proposeOne(), asCode('BRIDGE_REQUIRED'));
    site.bridge.installed = false; site.bridge.version = null;
    await assert.rejects(proposeOne(), asCode('BRIDGE_REQUIRED'));
    assert.equal(await AgentChange.countDocuments(), 0);
  });
});

describe('approve / reject', () => {
  test('a change of another project is not found (approve, reject, execute, undo) and is unchanged', async (t) => {
    if (skip(t)) return;
    const { change } = await proposeOne();
    const other = { projectId: OTHER_PROJECT, changeId: change._id, userId: USER };
    await assert.rejects(svc.approve(other), asCode('NOT_FOUND'));
    await assert.rejects(svc.reject(other), asCode('NOT_FOUND'));
    await assert.rejects(svc.execute(other), asCode('NOT_FOUND'));
    await assert.rejects(svc.undo(other), asCode('NOT_FOUND'));
    assert.equal((await AgentChange.findById(change._id)).status, 'proposed');
  });

  test('double approve is refused', async (t) => {
    if (skip(t)) return;
    const { change } = await proposeOne();
    const approved = await svc.approve({ projectId: PROJECT, changeId: change._id, userId: USER });
    assert.equal(approved.status, 'approved');
    assert.equal(String(approved.approval.userId), String(USER));
    assert.equal(approved.approval.fingerprint, change.fingerprint);
    assert.equal(approved.approval.expiresAt.getTime(), NOW0.getTime() + 24 * 3_600_000);
    await assert.rejects(svc.approve({ projectId: PROJECT, changeId: change._id, userId: USER }), asCode('NOT_APPROVABLE'));
  });

  test('a tampered proposal (stored after changed) cannot be approved: PROPOSAL_CHANGED', async (t) => {
    if (skip(t)) return;
    const { change } = await proposeOne();
    await AgentChange.updateOne({ _id: change._id }, { $set: { after: 'Something else entirely, long enough to pass the length bounds check.' } });
    await assert.rejects(svc.approve({ projectId: PROJECT, changeId: change._id, userId: USER }), asCode('PROPOSAL_CHANGED'));
  });

  test('a rejected change never executes, and cannot be approved afterwards', async (t) => {
    if (skip(t)) return;
    const { change } = await proposeOne();
    assert.equal((await svc.reject({ projectId: PROJECT, changeId: change._id, userId: USER })).status, 'rejected');
    await assert.rejects(svc.approve({ projectId: PROJECT, changeId: change._id, userId: USER }), asCode('NOT_APPROVABLE'));
    await assert.rejects(svc.execute({ projectId: PROJECT, changeId: change._id, userId: USER }), asCode('NOT_EXECUTABLE'));
    assert.equal(site.calls.write, 0);
    assert.equal(site.store.get('42'), BEFORE);
  });
});

describe('execute', () => {
  test('without approval it is refused, even if the caller passes approved:true (there is no such input)', async (t) => {
    if (skip(t)) return;
    const { change } = await proposeOne();
    await assert.rejects(svc.execute({ projectId: PROJECT, changeId: change._id, userId: USER, approved: true }), asCode('APPROVAL_REQUIRED'));
    assert.equal(site.calls.write, 0);
  });

  test('approved: writes, reads back, verifies, and records who/when', async (t) => {
    if (skip(t)) return;
    const { change } = await proposeOne();
    await svc.approve({ projectId: PROJECT, changeId: change._id, userId: USER });
    const done = await svc.execute({ projectId: PROJECT, changeId: change._id, userId: USER });
    assert.equal(done.status, 'verified');
    assert.equal(site.store.get('42'), AFTER);
    assert.equal(done.afterObserved, AFTER);
    assert.equal(done.verification.ok, true);
    assert.equal(String(done.executedBy), String(USER));
    assert.ok(done.executedAt);
    assert.ok(done.approval.usedAt);
    assert.equal(done.writeState, 'landed');
    assert.equal(done.writeMode, 'read_then_write', 'Bridge 1.6.0: no conditional SEO write');
    assert.deepEqual(done.history.map((h) => h.status), ['proposed', 'approved', 'executing', 'verified']);
  });

  test('an approval cannot be reused: a second execute is refused and writes nothing', async (t) => {
    if (skip(t)) return;
    const { change } = await proposeOne();
    await svc.approve({ projectId: PROJECT, changeId: change._id, userId: USER });
    await svc.execute({ projectId: PROJECT, changeId: change._id, userId: USER });
    await assert.rejects(svc.execute({ projectId: PROJECT, changeId: change._id, userId: USER }), asCode('NOT_EXECUTABLE'));
    assert.equal(site.calls.write, 1);
  });

  test('concurrent executes of one approval: exactly one writes', async (t) => {
    if (skip(t)) return;
    const { change } = await proposeOne();
    await svc.approve({ projectId: PROJECT, changeId: change._id, userId: USER });
    const results = await Promise.allSettled(Array.from({ length: 8 }, () => svc.execute({ projectId: PROJECT, changeId: change._id, userId: USER })));
    assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
    assert.equal(site.calls.write, 1);
  });

  test('an expired approval is refused (and the change becomes expired)', async (t) => {
    if (skip(t)) return;
    const { change } = await proposeOne();
    await svc.approve({ projectId: PROJECT, changeId: change._id, userId: USER });
    hours(25);
    await assert.rejects(svc.execute({ projectId: PROJECT, changeId: change._id, userId: USER }), asCode('APPROVAL_EXPIRED'));
    assert.equal((await AgentChange.findById(change._id)).status, 'expired');
    assert.equal(site.calls.write, 0);
  });

  test('a changed live value blocks execution: failed / LIVE_VALUE_CHANGED, nothing written', async (t) => {
    if (skip(t)) return;
    const { change } = await proposeOne();
    await svc.approve({ projectId: PROJECT, changeId: change._id, userId: USER });
    site.store.set('42', HUMAN);
    const done = await svc.execute({ projectId: PROJECT, changeId: change._id, userId: USER });
    assert.equal(done.status, 'failed');
    assert.equal(done.error.code, 'LIVE_VALUE_CHANGED');
    assert.equal(site.calls.write, 0);
    assert.equal(site.store.get('42'), HUMAN);
  });

  test('Bridge 1.7.0: the write is conditional, and a site-side conflict becomes LIVE_VALUE_CHANGED', async (t) => {
    if (skip(t)) return;
    site.bridge.version = '1.7.0';
    const { change } = await proposeOne();
    await svc.approve({ projectId: PROJECT, changeId: change._id, userId: USER });
    site.fail.write = new WriterError('conflict', 'CONFLICT', 'changed between read and write');
    const done = await svc.execute({ projectId: PROJECT, changeId: change._id, userId: USER });
    assert.equal(done.status, 'failed');
    assert.equal(done.error.code, 'LIVE_VALUE_CHANGED');
    assert.equal(done.writeMode, 'conditional');
  });

  test('a Bridge downgraded after approval is refused at execution: failed / BRIDGE_REQUIRED, nothing written', async (t) => {
    if (skip(t)) return;
    const { change } = await proposeOne();
    await svc.approve({ projectId: PROJECT, changeId: change._id, userId: USER });
    site.bridge.version = '1.4.2';
    const done = await svc.execute({ projectId: PROJECT, changeId: change._id, userId: USER });
    assert.equal(done.status, 'failed');
    assert.equal(done.error.code, 'BRIDGE_REQUIRED');
    assert.equal(site.calls.write, 0);
  });

  test('a network error after the write was sent is apply_uncertain, never failed', async (t) => {
    if (skip(t)) return;
    const { change } = await proposeOne();
    await svc.approve({ projectId: PROJECT, changeId: change._id, userId: USER });
    site.fail.write = Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
    const done = await svc.execute({ projectId: PROJECT, changeId: change._id, userId: USER });
    assert.equal(done.status, 'apply_uncertain');
    assert.equal(done.writeState, 'unknown');
  });

  test('a definite refusal from the site is failed with its code', async (t) => {
    if (skip(t)) return;
    const { change } = await proposeOne();
    await svc.approve({ projectId: PROJECT, changeId: change._id, userId: USER });
    site.fail.write = new WriterError('refused', 'FIELD_NOT_WRITABLE', 'not writable');
    const done = await svc.execute({ projectId: PROJECT, changeId: change._id, userId: USER });
    assert.equal(done.status, 'failed');
    assert.equal(done.error.code, 'FIELD_NOT_WRITABLE');
  });
});

describe('undo', () => {
  async function executed() {
    const { change } = await proposeOne();
    await svc.approve({ projectId: PROJECT, changeId: change._id, userId: USER });
    return svc.execute({ projectId: PROJECT, changeId: change._id, userId: USER });
  }

  test('restores the exact before value and records the rollback', async (t) => {
    if (skip(t)) return;
    const change = await executed();
    const done = await svc.undo({ projectId: PROJECT, changeId: change._id, userId: USER });
    assert.equal(done.status, 'rolled_back');
    assert.equal(site.store.get('42'), BEFORE);
    assert.equal(done.rollback.ok, true);
    assert.equal(done.rollback.restoredValue, BEFORE);
    assert.equal(String(done.rollback.by), String(USER));
    await assert.rejects(svc.undo({ projectId: PROJECT, changeId: change._id, userId: USER }), asCode('NOT_UNDOABLE'));
  });

  test('after a human edit: rollback_conflict, and nothing is written', async (t) => {
    if (skip(t)) return;
    const change = await executed();
    site.store.set('42', HUMAN);
    const done = await svc.undo({ projectId: PROJECT, changeId: change._id, userId: USER });
    assert.equal(done.status, 'rollback_conflict');
    assert.equal(done.rollback.error.code, 'LIVE_VALUE_CHANGED');
    assert.equal(site.calls.restore, 0);
    assert.equal(site.store.get('42'), HUMAN);
  });

  test('undo is refused unless the change was executed', async (t) => {
    if (skip(t)) return;
    const { change } = await proposeOne();
    await assert.rejects(svc.undo({ projectId: PROJECT, changeId: change._id, userId: USER }), asCode('NOT_UNDOABLE'));
  });

  test('a definite refusal of the restore leaves the change undoable (back to verified, with the error)', async (t) => {
    if (skip(t)) return;
    const change = await executed();
    site.fail.restore = new WriterError('refused', 'PERMISSION_DENIED', 'no');
    const done = await svc.undo({ projectId: PROJECT, changeId: change._id, userId: USER });
    assert.equal(done.status, 'verified');
    assert.equal(done.rollback.error.code, 'PERMISSION_DENIED');
    assert.equal(site.store.get('42'), AFTER);
  });
});

describe('reapply', () => {
  async function undone() {
    const { change } = await proposeOne();
    await svc.approve({ projectId: PROJECT, changeId: change._id, userId: USER });
    await svc.execute({ projectId: PROJECT, changeId: change._id, userId: USER });
    return svc.undo({ projectId: PROJECT, changeId: change._id, userId: USER });
  }

  test('writes after again through the safe path, verifies, records history, and can be undone again', async (t) => {
    if (skip(t)) return;
    const change = await undone();
    const reads = site.calls.read;
    const done = await svc.reapply({ projectId: PROJECT, changeId: change._id, userId: USER });
    assert.equal(done.status, 'verified');
    assert.equal(site.store.get('42'), AFTER);
    assert.ok(site.calls.read >= reads + 2, 'reads the live value before writing and reads it back after');
    assert.equal(done.afterObserved, AFTER);
    assert.equal(done.verification.ok, true);
    assert.equal(String(done.reapply.by), String(USER));
    assert.equal(done.reapply.count, 1);
    assert.equal(done.reapply.inFlight, false);
    assert.equal(done.lease.until, null);
    assert.deepEqual(done.history.slice(-2).map((h) => [h.status, h.code]), [['executing', 'REAPPLY'], ['verified', 'REAPPLIED']]);
    const again = await svc.undo({ projectId: PROJECT, changeId: change._id, userId: USER });
    assert.equal(again.status, 'rolled_back');
    assert.equal(site.store.get('42'), BEFORE);
    assert.equal((await svc.reapply({ projectId: PROJECT, changeId: change._id, userId: USER })).reapply.count, 2);
  });

  test('after a human edit following the undo: stays rolled_back with REAPPLY_CONFLICT, nothing is written', async (t) => {
    if (skip(t)) return;
    const change = await undone();
    site.store.set('42', HUMAN);
    const writes = site.calls.write;
    const done = await svc.reapply({ projectId: PROJECT, changeId: change._id, userId: USER });
    assert.equal(done.status, 'rolled_back');
    assert.equal(done.reapply.error.code, 'REAPPLY_CONFLICT');
    assert.equal(done.reapply.inFlight, false);
    assert.equal(site.calls.write, writes);
    assert.equal(site.store.get('42'), HUMAN);
    assert.deepEqual(done.history.slice(-2).map((h) => [h.status, h.code]), [['executing', 'REAPPLY'], ['rolled_back', 'REAPPLY_CONFLICT']]);
  });

  test('a conditional write the site refuses as a conflict also leaves it undone, not overwritten', async (t) => {
    if (skip(t)) return;
    site.bridge.version = '1.7.0'; // conditional writes
    const change = await undone();
    const origRead = site.writer.readLive;
    site.writer.readLive = async (...a) => { site.writer.readLive = origRead; const v = await origRead(...a); site.store.set('42', HUMAN); return v; };
    const done = await svc.reapply({ projectId: PROJECT, changeId: change._id, userId: USER });
    assert.equal(done.status, 'rolled_back');
    assert.equal(done.reapply.error.code, 'REAPPLY_CONFLICT');
    assert.equal(site.store.get('42'), HUMAN);
  });

  test('a definite refusal or an unreadable site stays undone with the reason; the next try can succeed', async (t) => {
    if (skip(t)) return;
    const change = await undone();
    site.fail.write = new WriterError('refused', 'PERMISSION_DENIED', 'no');
    let done = await svc.reapply({ projectId: PROJECT, changeId: change._id, userId: USER });
    assert.equal(done.status, 'rolled_back');
    assert.equal(done.reapply.error.code, 'PERMISSION_DENIED');
    site.fail.read = new Error('down');
    done = await svc.reapply({ projectId: PROJECT, changeId: change._id, userId: USER });
    assert.equal(done.status, 'rolled_back');
    assert.equal(done.reapply.error.code, 'READ_FAILED');
    assert.equal(site.store.get('42'), BEFORE);
    done = await svc.reapply({ projectId: PROJECT, changeId: change._id, userId: USER });
    assert.equal(done.status, 'verified');
    assert.equal(done.reapply.error, null);
  });

  test('only an undone change can be reapplied; another project\'s change is not found', async (t) => {
    if (skip(t)) return;
    const { change } = await proposeOne();
    await assert.rejects(svc.reapply({ projectId: PROJECT, changeId: change._id, userId: USER }), asCode('NOT_REAPPLIABLE'));
    await assert.rejects(svc.reapply({ projectId: OTHER_PROJECT, changeId: change._id, userId: USER }), asCode('NOT_FOUND'));
    await assert.rejects(svc.reapply({ projectId: PROJECT, changeId: change._id, userId: null }), asCode('UNAUTHENTICATED'));
  });

  test('an unknown write outcome is apply_uncertain; recovery returns a not-landed reapply to rolled_back (never failed)', async (t) => {
    if (skip(t)) return;
    const change = await undone();
    site.fail.write = Object.assign(new Error('timeout'), { code: 'TIMEOUT', landed: false });
    const done = await svc.reapply({ projectId: PROJECT, changeId: change._id, userId: USER });
    assert.equal(done.status, 'apply_uncertain');
    assert.equal(done.reapply.inFlight, true);
    const writes = site.calls.write;
    const [r] = await svc.recoverStale();
    assert.equal(r.outcome, 'reapply_not_written');
    const fresh = await AgentChange.findById(change._id);
    assert.equal(fresh.status, 'rolled_back');
    assert.equal(fresh.reapply.inFlight, false);
    assert.equal(fresh.reapply.error.code, 'REAPPLY_INTERRUPTED');
    assert.equal(site.calls.write, writes, 'recovery never writes');
  });

  test('an unknown write outcome that DID land is verified by recovery', async (t) => {
    if (skip(t)) return;
    const change = await undone();
    site.fail.write = Object.assign(new Error('timeout'), { code: 'TIMEOUT', landed: true });
    assert.equal((await svc.reapply({ projectId: PROJECT, changeId: change._id, userId: USER })).status, 'apply_uncertain');
    await svc.recoverStale();
    const fresh = await AgentChange.findById(change._id);
    assert.equal(fresh.status, 'verified');
    assert.equal(fresh.reapply.inFlight, false);
    assert.equal(fresh.reapply.count, 1);
  });
});

describe('crash recovery: decides by reading only, never writes', () => {
  async function stale(status, extra = {}) {
    const fingerprint = crypto.randomBytes(32).toString('hex');
    return AgentChange.create({
      projectId: PROJECT, tool: 'meta_description', target: { type: 'page', id: 42, url: PAGE, field: 'meta_description' },
      before: BEFORE, after: AFTER, afterObserved: status === 'rolling_back' ? AFTER : null, fingerprint, status,
      proposedBy: { kind: 'test' }, lease: { holder: 'dead', until: new Date(NOW0.getTime() - 60_000) }, writeState: 'in_flight', ...extra,
    });
  }
  const noWrites = () => { assert.equal(site.calls.write, 0); assert.equal(site.calls.restore, 0); };

  test('executing with the site still at before -> failed (not written)', async (t) => {
    if (skip(t)) return;
    const c = await stale('executing');
    const [r] = await svc.recoverStale();
    assert.equal(r.outcome, 'failed_not_written');
    assert.equal((await AgentChange.findById(c._id)).status, 'failed');
    noWrites();
  });

  test('executing with the site at after -> verified (landed)', async (t) => {
    if (skip(t)) return;
    site.store.set('42', AFTER);
    const c = await stale('executing');
    const [r] = await svc.recoverStale();
    assert.equal(r.outcome, 'verified_landed');
    const fresh = await AgentChange.findById(c._id);
    assert.equal(fresh.status, 'verified');
    assert.equal(fresh.afterObserved, AFTER);
    noWrites();
  });

  test('executing with a third value -> apply_uncertain (left for a person), never overwritten', async (t) => {
    if (skip(t)) return;
    site.store.set('42', HUMAN);
    const c = await stale('executing');
    await svc.recoverStale();
    assert.equal((await AgentChange.findById(c._id)).status, 'apply_uncertain');
    assert.equal(site.store.get('42'), HUMAN);
    noWrites();
  });

  test('apply_uncertain from a dropped connection whose write DID land -> verified on the next sweep', async (t) => {
    if (skip(t)) return;
    const { change } = await proposeOne();
    await svc.approve({ projectId: PROJECT, changeId: change._id, userId: USER });
    site.fail.write = Object.assign(new Error('timeout'), { code: 'TIMEOUT', landed: true });
    assert.equal((await svc.execute({ projectId: PROJECT, changeId: change._id, userId: USER })).status, 'apply_uncertain');
    const writesBefore = site.calls.write;
    const summary = await runAgentChangeSweepOnce(svc);
    assert.equal(summary.recovered, 1);
    assert.equal((await AgentChange.findById(change._id)).status, 'verified');
    assert.equal(site.calls.write, writesBefore, 'recovery never writes');
  });

  test('rolling_back with the site at before -> rolled_back', async (t) => {
    if (skip(t)) return;
    site.store.set('42', BEFORE);
    const c = await stale('rolling_back', { verification: { ok: true } });
    await svc.recoverStale();
    assert.equal((await AgentChange.findById(c._id)).status, 'rolled_back');
    noWrites();
  });

  test('rolling_back with the site still at after -> back to verified with UNDO_INTERRUPTED', async (t) => {
    if (skip(t)) return;
    site.store.set('42', AFTER);
    const c = await stale('rolling_back', { verification: { ok: true } });
    await svc.recoverStale();
    const fresh = await AgentChange.findById(c._id);
    assert.equal(fresh.status, 'verified');
    assert.equal(fresh.rollback.error.code, 'UNDO_INTERRUPTED');
    noWrites();
  });

  test('a lease that has NOT run out is left alone', async (t) => {
    if (skip(t)) return;
    const c = await stale('executing', { lease: { holder: 'alive', until: new Date(NOW0.getTime() + 60_000) } });
    assert.deepEqual(await svc.recoverStale(), []);
    assert.equal((await AgentChange.findById(c._id)).status, 'executing');
  });
});

describe('expiry', () => {
  test('the sweep expires stale proposals and unused approvals; fresh ones stay', async (t) => {
    if (skip(t)) return;
    const { change: oldProposal } = await proposeOne();
    const { change: approvedOne } = await proposeOne({ after: `${AFTER} (second variant)` });
    await svc.approve({ projectId: PROJECT, changeId: approvedOne._id, userId: USER });
    hours(25); // approval (24 h) is stale; proposal (7 days) is not
    assert.equal(await svc.expireStale(), 1);
    assert.equal((await AgentChange.findById(approvedOne._id)).status, 'expired');
    assert.equal((await AgentChange.findById(oldProposal._id)).status, 'proposed');
    hours(24 * 7);
    assert.equal(await svc.expireStale(), 1);
    assert.equal((await AgentChange.findById(oldProposal._id)).status, 'expired');
  });

  test('lazily, approving a stale proposal reports PROPOSAL_EXPIRED', async (t) => {
    if (skip(t)) return;
    const { change } = await proposeOne();
    hours(24 * 8);
    await assert.rejects(svc.approve({ projectId: PROJECT, changeId: change._id, userId: USER }), asCode('PROPOSAL_EXPIRED'));
  });
});

describe('fingerprint', () => {
  test('stable regardless of key order; changes when anything material changes', () => {
    const base = { projectId: PROJECT, tool: 'meta_title', target: { type: 'page', id: 1, url: PAGE, field: 'title' }, before: 'a', after: 'b' };
    const reordered = { after: 'b', before: 'a', target: { field: 'title', url: PAGE, id: 1, type: 'page' }, tool: 'meta_title', projectId: PROJECT };
    assert.equal(changeFingerprint(base), changeFingerprint(reordered));
    assert.notEqual(changeFingerprint(base), changeFingerprint({ ...base, after: 'c' }));
    assert.notEqual(changeFingerprint(base), changeFingerprint({ ...base, projectId: OTHER_PROJECT }));
    assert.match(changeFingerprint(base), /^[a-f0-9]{64}$/);
  });
});
