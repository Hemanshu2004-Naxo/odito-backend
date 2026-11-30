/**
 * changeService: propose -> approve -> execute -> undo for AI SEO agent writes, on AgentChange records.
 *
 * Rules this file enforces (Phase 2):
 *   - Approval exists ONLY as the stored record (approval.userId/at/expiresAt/fingerprint/usedAt). No function here takes
 *     an "approved" flag; a client cannot skip approval.
 *   - Every status change is AgentChange.transition(): one atomic update filtered on the change, its project and the
 *     expected current status. Two requests can never both approve, execute or undo one change.
 *   - The project always comes from the caller (the authenticated, ownership-checked request), never from the record:
 *     a change of another project is "not found".
 *   - Execute re-reads the live value first; if it is no longer exactly `before`, nothing is written (LIVE_VALUE_CHANGED).
 *   - Undo re-reads first; if it is no longer exactly what was written (`afterObserved`), nothing is written
 *     (rollback_conflict): a human edit is never overwritten.
 *   - A write whose outcome is unknown (timeout, dropped connection) is apply_uncertain, never failed; only reading the
 *     site decides it later (reconcile / recovery), never writing again.
 *   - Every agent write needs the Odito SEO Bridge (config.minBridgeVersion, 1.5.0) or what the writer needs for that exact
 *     change; otherwise BRIDGE_REQUIRED. There is no core-REST fallback.
 *   - Logs carry ids, statuses and codes only, never a value.
 */
import crypto from 'node:crypto';
import os from 'node:os';
import mongoose from 'mongoose';

import AgentChange, { OPEN_STATUSES } from '../model/AgentChange.js';
import { agentConfig } from '../config.js';
import { WriterError, writeFailureKind, canonicalJson, sameValue } from '../tools/writerContract.js';
import { WRITERS } from '../tools/writers/index.js';
import { compareVersions, isVersionAtLeast } from '../../external_integration/service/seoBridgeVersion.js';
import { LoggerUtil } from '../../../utils/LoggerUtil.js';

export class ChangeError extends Error {
  constructor(code, statusCode, message, details = {}) {
    super(message);
    this.name = 'ChangeError';
    this.code = code;
    this.statusCode = statusCode;
    this.details = details;
  }
}

/** sha256 of the canonical JSON of exactly what is being changed, on which project, from what, to what. */
export function changeFingerprint({ projectId, tool, target, before, after }) {
  const material = canonicalJson({
    projectId: String(projectId),
    tool,
    target: { type: target?.type ?? null, id: target?.id ?? null, url: target?.url ?? null, field: target?.field ?? null, file: target?.file ?? null },
    before: before ?? null,
    after: after ?? null,
  });
  return crypto.createHash('sha256').update(material).digest('hex');
}

/** The real site context: the project's WordPress connection and its Bridge status (loaded only when used). */
export async function defaultSiteContext(projectId) {
  const [{ default: wordPressService }, { default: bridge }] = await Promise.all([
    import('../../external_integration/service/wordPressService.js'),
    import('../../external_integration/service/oditoSeoBridgeService.js'),
  ]);
  const connection = await wordPressService.getHydratedConnectionOrThrow(projectId);
  const status = await bridge.getBridgeStatus(connection);
  return { projectId: String(projectId), connection, bridge: { installed: !!status.installed, version: status.bridgeVersion || null } };
}

const higherVersion = (a, b) => (a && b ? ((compareVersions(a, b) ?? 0) >= 0 ? a : b) : a || b);

export function createChangeService({
  Model = AgentChange,
  writers = WRITERS,
  siteContext = defaultSiteContext,
  config = agentConfig(),
  now = () => new Date(),
  holder = `${os.hostname()}:${process.pid}`,
  log = LoggerUtil,
} = {}) {
  const event = (name, change, extra = {}) => log.info?.(`agent_change_${name}`, { changeId: String(change?._id ?? ''), projectId: String(change?.projectId ?? ''), tool: change?.tool, status: change?.status, ...extra });

  const writerFor = (tool) => {
    const w = writers[tool];
    if (!w) throw new ChangeError('UNKNOWN_TOOL', 400, `No writer is available for "${tool}".`);
    return w;
  };
  const eq = (writer, a, b) => (typeof writer.equals === 'function' ? writer.equals(a, b) : sameValue(a, b));
  const leaseUntil = () => new Date(now().getTime() + config.leaseMs);

  function requiredBridge(writer, values) {
    return higherVersion(config.minBridgeVersion, writer.minBridgeVersion?.(values) || null);
  }
  function assertBridge(site, min) {
    const version = site?.bridge?.version || null;
    if (!site?.bridge?.installed || !isVersionAtLeast(version, min, { unknownIs: false })) {
      throw new ChangeError('BRIDGE_REQUIRED', 422, `Agent changes need the Odito SEO Bridge ${min} or newer on this site.`, { required: min, installed: version });
    }
  }
  const conditionalFor = (writer, site, values) => writer.conditionalWrites?.(site, values) === true;

  async function readLive(writer, site, target) {
    try {
      return await writer.readLive(site, target);
    } catch (error) {
      throw new ChangeError(error?.code || 'READ_FAILED', 502, 'The live value could not be read from the site.', { kind: writeFailureKind(error) });
    }
  }

  async function loadOwned(projectId, changeId) {
    if (!mongoose.isValidObjectId(changeId) || !mongoose.isValidObjectId(projectId)) throw new ChangeError('NOT_FOUND', 404, 'Change not found.');
    const change = await Model.findOne({ _id: changeId, projectId });
    if (!change) throw new ChangeError('NOT_FOUND', 404, 'Change not found.'); // another project's change looks exactly like a missing one
    return change;
  }

  /** Lazy expiry: an unapproved proposal or an unused approval past its time becomes "expired" when it is next touched. */
  async function expireIfStale(change) {
    const t = now();
    if (change.status === 'proposed' && change.expiresAt && change.expiresAt <= t) {
      const done = await Model.transition({ id: change._id, projectId: change.projectId, from: 'proposed', to: 'expired', code: 'PROPOSAL_EXPIRED', now: t, filter: { expiresAt: { $lte: t } } });
      if (done) event('expired', done, { code: 'PROPOSAL_EXPIRED' });
      return done || Model.findById(change._id);
    }
    if (change.status === 'approved' && !change.approval?.usedAt && change.approval?.expiresAt && change.approval.expiresAt <= t) {
      const done = await Model.transition({ id: change._id, projectId: change.projectId, from: 'approved', to: 'expired', code: 'APPROVAL_EXPIRED', now: t, filter: { 'approval.usedAt': null, 'approval.expiresAt': { $lte: t } } });
      if (done) event('expired', done, { code: 'APPROVAL_EXPIRED' });
      return done || Model.findById(change._id);
    }
    return change;
  }

  const intact = (change) => changeFingerprint(change) === change.fingerprint;

  // ── propose ──────────────────────────────────────────────────────────────────────────────────────────────────────
  /**
   * Reads the live value through the tool's writer, stores before + after. An identical open proposal is returned
   * (created: false) instead of a duplicate.
   * @returns {Promise<{ change, created: boolean }>}
   */
  async function propose({ projectId, tool, target, after, proposedBy, runId = null, reason = null, review = null }) {
    if (!mongoose.isValidObjectId(projectId)) throw new ChangeError('INVALID_PROJECT', 400, 'A valid project is required.');
    if (!proposedBy || !['agent', 'system', 'test'].includes(proposedBy.kind)) throw new ChangeError('INVALID_PROPOSER', 400, 'proposedBy.kind must be agent, system or test.');
    const writer = writerFor(tool);
    const site = await siteContext(projectId);
    assertBridge(site, config.minBridgeVersion);

    let resolved;
    try {
      resolved = writer.resolveTarget ? await writer.resolveTarget(site, target) : target;
    } catch (error) {
      // A target that cannot be resolved (PAGE_NOT_RESOLVED, UNSUPPORTED_POST_TYPE, ...) is a definite refusal; a site
      // failure while resolving stays a 502. Nothing has been read or written yet either way.
      if (error instanceof WriterError) {
        throw new ChangeError(error.code || 'INVALID_TARGET', error.kind === 'refused' ? 422 : 502, error.message, error.details);
      }
      throw error;
    }
    if (!resolved?.type || resolved.id == null || !resolved.url || !resolved.field) throw new ChangeError('INVALID_TARGET', 400, 'The change target is incomplete.');
    try {
      await writer.validate?.(after, site, resolved);
    } catch (error) {
      if (error instanceof WriterError) throw new ChangeError(error.code || 'INVALID_VALUE', 422, error.message, error.details);
      throw error;
    }

    const before = await readLive(writer, site, resolved);
    assertBridge(site, requiredBridge(writer, { before, after }));
    if (eq(writer, before, after)) throw new ChangeError('NO_CHANGE', 409, 'The site already has this value.');

    const t = now();
    const fingerprint = changeFingerprint({ projectId, tool, target: resolved, before, after });
    try {
      const change = await Model.create({
        projectId, runId, tool,
        target: { type: resolved.type, id: resolved.id, url: resolved.url, field: resolved.field, file: resolved.file ?? null },
        before, after, fingerprint, openKey: fingerprint, status: 'proposed',
        proposedBy: { kind: proposedBy.kind, model: proposedBy.model ?? null, runId: proposedBy.runId ?? runId ?? null },
        expiresAt: new Date(t.getTime() + config.proposalTtlMs),
        reason: typeof reason === 'string' && reason.trim() ? reason.trim().slice(0, 500) : null,
        review: { humanRequired: review?.humanRequired === true, note: typeof review?.note === 'string' ? review.note.slice(0, 200) : null },
        bridgeVersion: site.bridge.version,
        history: [{ status: 'proposed', at: t, by: null, code: null }],
      });
      event('proposed', change);
      return { change, created: true };
    } catch (error) {
      if (error?.code !== 11000) throw error;
      const existing = await Model.findOne({ projectId, openKey: fingerprint, status: { $in: OPEN_STATUSES } });
      if (existing) return { change: existing, created: false };
      throw error;
    }
  }

  // ── approve / reject ─────────────────────────────────────────────────────────────────────────────────────────────
  async function approve({ projectId, changeId, userId }) {
    if (!userId) throw new ChangeError('UNAUTHENTICATED', 401, 'A signed-in user is required.');
    let change = await expireIfStale(await loadOwned(projectId, changeId));
    if (change.status === 'expired') throw new ChangeError('PROPOSAL_EXPIRED', 410, 'This proposal expired. Propose it again.');
    if (change.status !== 'proposed') throw new ChangeError('NOT_APPROVABLE', 409, `A change that is ${change.status} cannot be approved.`, { status: change.status });
    if (!intact(change)) throw new ChangeError('PROPOSAL_CHANGED', 409, 'The stored proposal no longer matches its fingerprint.');
    const t = now();
    change = await Model.transition({
      id: change._id, projectId, from: 'proposed', to: 'approved', by: userId, now: t,
      filter: { fingerprint: change.fingerprint },
      set: { approval: { userId, at: t, expiresAt: new Date(t.getTime() + config.approvalTtlMs), fingerprint: change.fingerprint, usedAt: null } },
    });
    if (!change) throw new ChangeError('NOT_APPROVABLE', 409, 'This change was already approved, rejected or expired.');
    event('approved', change);
    return change;
  }

  async function reject({ projectId, changeId, userId }) {
    if (!userId) throw new ChangeError('UNAUTHENTICATED', 401, 'A signed-in user is required.');
    const change = await expireIfStale(await loadOwned(projectId, changeId));
    if (change.status !== 'proposed') throw new ChangeError('NOT_REJECTABLE', 409, `A change that is ${change.status} cannot be rejected.`, { status: change.status });
    const t = now();
    const done = await Model.transition({ id: change._id, projectId, from: 'proposed', to: 'rejected', by: userId, now: t, set: { rejectedBy: userId, rejectedAt: t } });
    if (!done) throw new ChangeError('NOT_REJECTABLE', 409, 'This change was already approved, rejected or expired.');
    event('rejected', done);
    return done;
  }

  // ── execute ──────────────────────────────────────────────────────────────────────────────────────────────────────
  /**
   * Runs ONE approved change. Refusals before execution starts throw ChangeError (nothing used, nothing written).
   * Once started, the approval is used and the call returns the change in its final status
   * (verified | executed | failed | apply_uncertain), with `error.code` explaining a failure.
   */
  async function execute({ projectId, changeId, userId }) {
    if (!userId) throw new ChangeError('UNAUTHENTICATED', 401, 'A signed-in user is required.');
    const change = await expireIfStale(await loadOwned(projectId, changeId));
    if (change.status === 'expired') throw new ChangeError('APPROVAL_EXPIRED', 410, 'This change expired before it was executed.');
    if (change.status === 'proposed') throw new ChangeError('APPROVAL_REQUIRED', 409, 'This change has not been approved.');
    if (change.status !== 'approved') throw new ChangeError('NOT_EXECUTABLE', 409, `A change that is ${change.status} cannot be executed.`, { status: change.status });
    if (change.approval?.usedAt) throw new ChangeError('APPROVAL_USED', 409, 'This approval was already used.');
    if (!intact(change) || change.approval?.fingerprint !== change.fingerprint) throw new ChangeError('PROPOSAL_CHANGED', 409, 'The approval does not cover the stored proposal.');
    const writer = writerFor(change.tool);

    const t0 = now();
    const started = await Model.transition({
      id: change._id, projectId, from: 'approved', to: 'executing', by: userId, now: t0,
      filter: { 'approval.usedAt': null, 'approval.expiresAt': { $gt: t0 }, 'approval.fingerprint': change.fingerprint },
      set: { 'approval.usedAt': t0, executedBy: userId, 'lease.holder': holder, 'lease.until': leaseUntil(), writeState: 'pending', error: null },
    });
    if (!started) throw new ChangeError('APPROVAL_NOT_USABLE', 409, 'This approval was already used or has expired.');
    event('executing', started);

    const finish = async (to, set = {}, code = null) => {
      const done = await Model.transition({ id: started._id, projectId, from: 'executing', to, by: userId, code, now: now(), set });
      if (done) event(to, done, code ? { code } : {});
      return done;
    };
    const fail = (code, message, writeState = 'not_written') => finish('failed', { error: { code, message }, writeState }, code);

    let site;
    try {
      site = await siteContext(projectId);
      assertBridge(site, requiredBridge(writer, { before: started.before, after: started.after }));
    } catch (error) {
      return fail(error.code || 'SITE_UNAVAILABLE', error.code === 'BRIDGE_REQUIRED' ? error.message : 'The site could not be prepared for this change.');
    }

    let live;
    try { live = await readLive(writer, site, started.target); } catch (error) { return fail(error.code || 'READ_FAILED', 'The live value could not be read; nothing was written.'); }
    if (!eq(writer, live, started.before)) return fail('LIVE_VALUE_CHANGED', 'The live value changed since this change was proposed; nothing was written.');

    const values = { before: started.before, after: started.after };
    const conditional = conditionalFor(writer, site, values);
    await Model.updateOne({ _id: started._id, status: 'executing' }, { $set: { writeState: 'in_flight', writeMode: conditional ? 'conditional' : 'read_then_write', bridgeVersion: site.bridge.version } });
    try {
      await writer.write(site, started.target, started.after, { expected: started.before, conditional });
    } catch (error) {
      const kind = writeFailureKind(error);
      if (kind === 'conflict') return fail('LIVE_VALUE_CHANGED', 'The site refused the write because the value changed; nothing was written.');
      if (kind === 'refused') return fail(error.code || 'WRITE_REFUSED', 'The site refused this change; nothing was written.');
      return finish('apply_uncertain', { writeState: 'unknown', error: { code: error?.code || 'WRITE_OUTCOME_UNKNOWN', message: 'The write may or may not have landed; the site will be re-read to decide.' } }, 'WRITE_OUTCOME_UNKNOWN');
    }

    const at = now();
    try {
      const observed = await writer.readLive(site, started.target);
      const ok = eq(writer, observed, started.after);
      return finish(ok ? 'verified' : 'executed', { afterObserved: observed, writeState: 'landed', executedAt: at, verification: { ok, at, observed } });
    } catch {
      // The write was confirmed but could not be read back: executed, unverified. Undo compares against what was written.
      return finish('executed', { afterObserved: started.after, writeState: 'landed', executedAt: at, verification: { ok: null, at, observed: null } });
    }
  }

  // ── undo ─────────────────────────────────────────────────────────────────────────────────────────────────────────
  /**
   * Restores `before`, only from executed/verified, and only if the live value is still exactly what was written.
   * Returns the change in its final status: rolled_back | rollback_conflict | (back to executed/verified with rollback.error).
   */
  async function undo({ projectId, changeId, userId }) {
    if (!userId) throw new ChangeError('UNAUTHENTICATED', 401, 'A signed-in user is required.');
    const change = await loadOwned(projectId, changeId);
    if (!['executed', 'verified'].includes(change.status)) throw new ChangeError('NOT_UNDOABLE', 409, `A change that is ${change.status} cannot be undone.`, { status: change.status });
    const prior = change.status;
    const writer = writerFor(change.tool);
    const started = await Model.transition({
      id: change._id, projectId, from: prior, to: 'rolling_back', by: userId, now: now(),
      set: { 'lease.holder': holder, 'lease.until': leaseUntil(), 'rollback.by': userId, 'rollback.at': null, 'rollback.ok': null, 'rollback.error': null },
    });
    if (!started) throw new ChangeError('NOT_UNDOABLE', 409, 'This change is already being undone or was changed.');
    event('rolling_back', started);

    const to = async (status, set = {}, code = null) => {
      const done = await Model.transition({ id: started._id, projectId, from: 'rolling_back', to: status, by: userId, code, now: now(), set });
      if (done) event(status, done, code ? { code } : {});
      return done;
    };
    const backToPrior = (code, message) => to(prior, { 'rollback.ok': false, 'rollback.at': now(), 'rollback.error': { code, message } }, code);
    const conflict = (message) => to('rollback_conflict', { 'rollback.ok': false, 'rollback.at': now(), 'rollback.error': { code: 'LIVE_VALUE_CHANGED', message } }, 'LIVE_VALUE_CHANGED');
    const values = { before: started.afterObserved, after: started.before }; // an undo writes `before` over what we wrote

    let site;
    try {
      site = await siteContext(projectId);
      assertBridge(site, requiredBridge(writer, values));
    } catch (error) {
      return backToPrior(error.code || 'SITE_UNAVAILABLE', error.code === 'BRIDGE_REQUIRED' ? error.message : 'The site could not be prepared for the undo.');
    }

    let live;
    try { live = await readLive(writer, site, started.target); } catch { return backToPrior('READ_FAILED', 'The live value could not be read; nothing was written.'); }
    if (!eq(writer, live, started.afterObserved)) return conflict('The value was edited after this change was made; it was not overwritten.');

    const conditional = conditionalFor(writer, site, values);
    try {
      await writer.restore(site, started.target, started.before, { expected: started.afterObserved, conditional });
    } catch (error) {
      const kind = writeFailureKind(error);
      if (kind === 'conflict') return conflict('The site refused the undo because the value changed; nothing was written.');
      if (kind === 'refused') return backToPrior(error.code || 'RESTORE_REFUSED', 'The site refused the undo; nothing was written.');
      // Unknown outcome: decide by reading only. If even that fails, the change stays rolling_back and recovery decides.
      try {
        const now2 = await writer.readLive(site, started.target);
        if (eq(writer, now2, started.before)) return to('rolled_back', { 'rollback.ok': true, 'rollback.at': now(), 'rollback.restoredValue': now2 });
        if (eq(writer, now2, started.afterObserved)) return backToPrior('RESTORE_NOT_APPLIED', 'The undo did not land; nothing changed.');
        return conflict('The value changed while the undo was in flight; it was not overwritten again.');
      } catch {
        return Model.findById(started._id);
      }
    }

    try {
      const restored = await writer.readLive(site, started.target);
      return to('rolled_back', { 'rollback.ok': eq(writer, restored, started.before), 'rollback.at': now(), 'rollback.restoredValue': restored });
    } catch {
      return to('rolled_back', { 'rollback.ok': null, 'rollback.at': now(), 'rollback.restoredValue': null });
    }
  }

  // ── recovery and expiry (scheduled; also safe to call by hand) ─────────────────────────────────────────────────
  /**
   * Decides ONE interrupted change by reading the live value. Never writes to the site.
   * executing / apply_uncertain: live == before -> failed (not written); live == after -> verified; otherwise -> apply_uncertain
   * (inconclusive, left for a human). rolling_back: live == before -> rolled_back; live == afterObserved -> back to
   * executed/verified with rollback.error; otherwise -> rollback_conflict.
   * @returns {Promise<{ outcome: string, change?: object }>}
   */
  async function recoverOne(change) {
    const writer = writers[change.tool];
    if (!writer) return { outcome: 'skipped_unknown_tool' };
    let live;
    try {
      const site = await siteContext(change.projectId);
      live = await writer.readLive(site, change.target);
    } catch {
      return { outcome: 'skipped_read_failed' };
    }
    const from = change.status;
    const base = { id: change._id, projectId: change.projectId, from, now: now(), filter: from === 'apply_uncertain' ? {} : { 'lease.until': { $lt: now() } } };
    let done = null; let outcome;
    if (from === 'executing' || from === 'apply_uncertain') {
      if (eq(writer, live, change.before)) {
        outcome = 'failed_not_written';
        done = await Model.transition({ ...base, to: 'failed', code: 'INTERRUPTED_NOT_WRITTEN', set: { writeState: 'not_written', error: { code: 'INTERRUPTED_NOT_WRITTEN', message: 'The process stopped before the write landed; the site still has the original value.' } } });
      } else if (eq(writer, live, change.after)) {
        outcome = 'verified_landed';
        done = await Model.transition({ ...base, to: 'verified', code: 'RECONCILED', set: { afterObserved: live, writeState: 'landed', executedAt: now(), verification: { ok: true, at: now(), observed: live }, error: null } });
      } else if (from === 'executing') {
        outcome = 'inconclusive';
        done = await Model.transition({ ...base, to: 'apply_uncertain', code: 'RECONCILE_INCONCLUSIVE', set: { writeState: 'unknown', error: { code: 'RECONCILE_INCONCLUSIVE', message: 'The live value is neither the original nor the written value; a person must check it.' } } });
      } else {
        return { outcome: 'inconclusive' };
      }
    } else if (from === 'rolling_back') {
      const prior = change.verification?.ok ? 'verified' : 'executed';
      if (eq(writer, live, change.before)) {
        outcome = 'rolled_back';
        done = await Model.transition({ ...base, to: 'rolled_back', code: 'RECONCILED', set: { 'rollback.ok': true, 'rollback.at': now(), 'rollback.restoredValue': live } });
      } else if (eq(writer, live, change.afterObserved)) {
        outcome = 'undo_not_applied';
        done = await Model.transition({ ...base, to: prior, code: 'UNDO_INTERRUPTED', set: { 'rollback.ok': false, 'rollback.at': now(), 'rollback.error': { code: 'UNDO_INTERRUPTED', message: 'The undo stopped before it landed; nothing changed.' } } });
      } else {
        outcome = 'rollback_conflict';
        done = await Model.transition({ ...base, to: 'rollback_conflict', code: 'LIVE_VALUE_CHANGED', set: { 'rollback.ok': false, 'rollback.at': now(), 'rollback.error': { code: 'LIVE_VALUE_CHANGED', message: 'The value changed while the undo was interrupted; it was not overwritten.' } } });
      }
    } else {
      return { outcome: 'skipped_status' };
    }
    if (done) event('recovered', done, { code: outcome });
    return { outcome: done ? outcome : 'skipped_race', change: done || undefined };
  }

  /** Stale leases (executing / rolling_back past lease.until) and apply_uncertain changes, decided by reading only. */
  async function recoverStale({ limit = 50 } = {}) {
    const t = now();
    const stale = await Model.find({ $or: [
      { status: { $in: ['executing', 'rolling_back'] }, 'lease.until': { $lt: t } },
      { status: 'apply_uncertain' },
    ] }).sort({ updatedAt: 1 }).limit(limit);
    const results = [];
    for (const change of stale) results.push({ id: String(change._id), ...(await recoverOne(change)) });
    return results;
  }

  /** Moves stale proposals and unused approvals to expired (the scheduled counterpart of the lazy check). */
  async function expireStale({ limit = 200 } = {}) {
    const t = now();
    let expired = 0;
    const proposals = await Model.find({ status: 'proposed', expiresAt: { $lte: t } }).limit(limit);
    const approvals = await Model.find({ status: 'approved', 'approval.usedAt': null, 'approval.expiresAt': { $lte: t } }).limit(limit);
    for (const change of [...proposals, ...approvals]) {
      const after = await expireIfStale(change);
      if (after?.status === 'expired') expired += 1;
    }
    return expired;
  }

  return { propose, approve, reject, execute, undo, recoverOne, recoverStale, expireStale, changeFingerprint };
}

let defaultService = null;
export function getChangeService() {
  if (!defaultService) defaultService = createChangeService();
  return defaultService;
}
export function __setChangeServiceForTests(service) { defaultService = service; }

export default { createChangeService, getChangeService, changeFingerprint, ChangeError };
