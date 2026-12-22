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
 *   - Reapply (put an undone change back) re-reads first; if it is no longer exactly `before` (what the undo restored),
 *     nothing is written (REAPPLY_CONFLICT) and the change stays rolled_back.
 *   - A write whose outcome is unknown (timeout, dropped connection) is apply_uncertain, never failed; only reading the
 *     site decides it later (reconcile / recovery), never writing again.
 *   - Every agent write needs the Odito SEO Bridge (config.minBridgeVersion, 1.5.0) or what the writer needs for that exact
 *     change; otherwise BRIDGE_REQUIRED. There is no core-REST fallback. A writer for another platform (Wix) declares
 *     requiresBridge:false and gets its own site context (siteContext(projectId, tool)).
 *   - Writers may add a preflight (refuse before writing), buildAfter (the full value to write, built from the value
 *     read) and verifyLive (the public page must show the value before a change counts as verified; recheckLive
 *     re-runs it later). A 'partial' write (Wix: draft saved, publish failed) ends `executed` with the error.
 *   - A writer with `undoWhenNotVerified` (site-wide switches such as Odito's breadcrumb output) is undone right away
 *     through the normal undo path when the public pages do not prove it (history code AUTO_ROLLBACK): nothing that
 *     was not verified stays on the site. The undo keeps every undo rule (re-read first, never over a human edit).
 *   - Logs carry ids, statuses and codes only, never a value.
 */
import crypto from 'node:crypto';
import os from 'node:os';
import mongoose from 'mongoose';

import AgentChange, { OPEN_STATUSES, PROPOSER_KINDS } from '../model/AgentChange.js';
import { agentConfig } from '../config.js';
import { WriterError, writeFailureKind, canonicalJson, sameValue } from '../tools/writerContract.js';
import { WRITERS } from '../tools/writers/index.js';
import { compareVersions, isVersionAtLeast } from '../../external_integration/service/seoBridgeVersion.js';
import { isSiteAccessError } from '../../external_integration/signing/pushErrors.js';
import { transportOf } from '../../external_integration/service/pluginTransport.js';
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

/**
 * The real site context for a tool: the project's WordPress connection and its Bridge status, or for a Wix tool the
 * project's Wix connection and decrypted credentials (loaded only when used).
 */
export async function defaultSiteContext(projectId, tool = null) {
  if (tool === 'wix_homepage_seo' || tool === 'wix_page_seo') {
    const { default: wixService } = await import('../../external_integration/wix/wixService.js');
    return wixService.getSiteContext(projectId);
  }
  const [{ default: wordPressService }, { default: bridge }] = await Promise.all([
    import('../../external_integration/service/wordPressService.js'),
    import('../../external_integration/service/oditoSeoBridgeService.js'),
  ]);
  const connection = await wordPressService.getHydratedConnectionOrThrow(projectId);
  const status = await bridge.getBridgeStatus(connection);
  return { projectId: String(projectId), connection, bridge: { installed: !!status.installed, version: status.bridgeVersion || null } };
}

/** How a WordPress write reaches the site: 'plugin' (signed request) | 'application_password'; null for other platforms. */
const deliveryOf = (site) => (site?.connection && site.bridge ? transportOf(site.connection) : null);
/** The site's own explanation when Odito could not use it (blocked, wrong clock...), otherwise the general text. */
const siteMessage = (error, fallback) => (error?.code === 'BRIDGE_REQUIRED' || isSiteAccessError(error) ? error.message : fallback);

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
  /** The saved password may have taken over during the write (service/pluginTransport.js): record what was really used. */
  async function noteDelivery(change, site) {
    if (site?.connection?.transport === 'plugin' && site.connection.usePassword) await Model.updateOne({ _id: change._id }, { $set: { 'delivery.transport': deliveryOf(site) } });
  }
  const leaseUntil = () => new Date(now().getTime() + config.leaseMs);

  function requiredBridge(writer, values) {
    return higherVersion(config.minBridgeVersion, writer.minBridgeVersion?.(values) || null);
  }
  function assertBridgeFor(writer, site, values) {
    if (writer.requiresBridge === false) return;
    assertBridge(site, values === null ? config.minBridgeVersion : requiredBridge(writer, values));
  }
  function assertBridge(site, min) {
    const version = site?.bridge?.version || null;
    if (!site?.bridge?.installed || !isVersionAtLeast(version, min, { unknownIs: false })) {
      throw new ChangeError('BRIDGE_REQUIRED', 422, 'Agent changes need the current Odito plugin on this site. Install or update it, then try again.', { required: min, installed: version });
    }
  }
  const conditionalFor = (writer, site, values) => writer.conditionalWrites?.(site, values) === true;

  async function readLive(writer, site, target) {
    try {
      return await writer.readLive(site, target);
    } catch (error) {
      if (error instanceof WriterError && error.kind === 'refused') throw new ChangeError(error.code || 'READ_REFUSED', 422, error.message, error.details);
      throw new ChangeError(error?.code || 'READ_FAILED', 502, 'The live value could not be read from the site.', { kind: writeFailureKind(error) });
    }
  }

  /** A writer's own "is it safe to write now?" check. Throws ChangeError; nothing has been written. */
  async function preflight(writer, site, target) {
    if (typeof writer.preflight !== 'function') return;
    try {
      await writer.preflight(site, target);
    } catch (error) {
      if (error instanceof WriterError && error.kind === 'refused') throw new ChangeError(error.code || 'PREFLIGHT_REFUSED', 409, error.message, error.details);
      throw new ChangeError(error?.code || 'PREFLIGHT_FAILED', 502, 'The site could not be checked before writing; nothing was written.');
    }
  }

  /** What the public page shows (verifyLive writers). Never throws: a failed check is state 'unreadable'. */
  async function checkLive(writer, site, target, value, previous, options = {}) {
    if (typeof writer.verifyLive !== 'function') return null;
    try {
      return await writer.verifyLive(site, target, value, { previous, ...options });
    } catch {
      return { ok: false, state: 'unreadable', observed: null, at: now() };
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
    if (!proposedBy || !PROPOSER_KINDS.includes(proposedBy.kind)) throw new ChangeError('INVALID_PROPOSER', 400, `proposedBy.kind must be one of: ${PROPOSER_KINDS.join(', ')}.`);
    const writer = writerFor(tool);
    const site = await siteContext(projectId, tool);
    assertBridgeFor(writer, site, null);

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
    if (typeof writer.buildAfter === 'function') {
      try {
        after = writer.buildAfter(before, after);
      } catch (error) {
        if (error instanceof WriterError) throw new ChangeError(error.code || 'INVALID_VALUE', 422, error.message, error.details);
        throw error;
      }
    }
    assertBridgeFor(writer, site, { before, after });
    if (eq(writer, before, after)) throw new ChangeError('NO_CHANGE', 409, 'The site already has this value.');
    await preflight(writer, site, resolved);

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
        bridgeVersion: site.bridge?.version ?? null,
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
  /** via: { source: 'wordpress', wpUser } when an administrator of the paired site decided (recorded, not checked here). */
  async function approve({ projectId, changeId, userId, via = null }) {
    if (!userId) throw new ChangeError('UNAUTHENTICATED', 401, 'A signed-in user is required.');
    let change = await expireIfStale(await loadOwned(projectId, changeId));
    if (change.status === 'expired') throw new ChangeError('PROPOSAL_EXPIRED', 410, 'This proposal expired. Propose it again.');
    if (change.status !== 'proposed') throw new ChangeError('NOT_APPROVABLE', 409, `A change that is ${change.status} cannot be approved.`, { status: change.status });
    if (!intact(change)) throw new ChangeError('PROPOSAL_CHANGED', 409, 'The stored proposal no longer matches its fingerprint.');
    const t = now();
    change = await Model.transition({
      id: change._id, projectId, from: 'proposed', to: 'approved', by: userId, now: t,
      filter: { fingerprint: change.fingerprint },
      set: { approval: { userId, at: t, expiresAt: new Date(t.getTime() + config.approvalTtlMs), fingerprint: change.fingerprint, usedAt: null }, ...(via ? { decidedVia: via } : {}) },
    });
    if (!change) throw new ChangeError('NOT_APPROVABLE', 409, 'This change was already approved, rejected or expired.');
    event('approved', change);
    return change;
  }

  async function reject({ projectId, changeId, userId, via = null }) {
    if (!userId) throw new ChangeError('UNAUTHENTICATED', 401, 'A signed-in user is required.');
    const change = await expireIfStale(await loadOwned(projectId, changeId));
    if (change.status !== 'proposed') throw new ChangeError('NOT_REJECTABLE', 409, `A change that is ${change.status} cannot be rejected.`, { status: change.status });
    const t = now();
    const done = await Model.transition({ id: change._id, projectId, from: 'proposed', to: 'rejected', by: userId, now: t, set: { rejectedBy: userId, rejectedAt: t, ...(via ? { decidedVia: via } : {}) } });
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
      site = await siteContext(projectId, started.tool);
      assertBridgeFor(writer, site, { before: started.before, after: started.after });
    } catch (error) {
      return fail(error.code || 'SITE_UNAVAILABLE', siteMessage(error, 'The site could not be prepared for this change.'));
    }

    let live;
    try { live = await readLive(writer, site, started.target); } catch (error) { return fail(error.code || 'READ_FAILED', siteMessage(error, 'The live value could not be read; nothing was written.')); }
    if (!eq(writer, live, started.before)) return fail('LIVE_VALUE_CHANGED', 'The live value changed since this change was proposed; nothing was written.');
    try { await preflight(writer, site, started.target); } catch (error) { return fail(error.code || 'PREFLIGHT_FAILED', error.message); }

    const values = { before: started.before, after: started.after };
    const conditional = conditionalFor(writer, site, values);
    await Model.updateOne({ _id: started._id, status: 'executing' }, { $set: { writeState: 'in_flight', writeMode: conditional ? 'conditional' : 'read_then_write', bridgeVersion: site.bridge?.version ?? null, 'delivery.transport': deliveryOf(site) } });
    try {
      await writer.write(site, started.target, started.after, { expected: started.before, conditional });
      await noteDelivery(started, site);
    } catch (error) {
      const kind = writeFailureKind(error);
      if (kind === 'conflict') return fail('LIVE_VALUE_CHANGED', 'The site refused the write because the value changed; nothing was written.');
      if (kind === 'refused') return fail(error.code || 'WRITE_REFUSED', error.message && writer.platform ? error.message : siteMessage(error, 'The site refused this change; nothing was written.'));
      if (kind === 'partial') return finishPartial(finish, writer, site, started, error);
      return finish('apply_uncertain', { writeState: 'unknown', error: { code: error?.code || 'WRITE_OUTCOME_UNKNOWN', message: 'The write may or may not have landed; the site will be re-read to decide.' } }, 'WRITE_OUTCOME_UNKNOWN');
    }

    return undoIfNotVerified(writer, await finishLanded(finish, writer, site, started, {}), { projectId, userId });
  }

  /** After a confirmed write: read back, check the public page (verifyLive writers), then verified | executed. */
  async function finishLanded(finish, writer, site, started, extra, code = null) {
    const at = now();
    let observed;
    try {
      observed = await writer.readLive(site, started.target);
    } catch {
      // The write was confirmed but could not be read back: executed, unverified. Undo compares against what was written.
      const live = await checkLive(writer, site, started.target, started.after, started.before);
      return finish('executed', { ...extra, afterObserved: started.after, writeState: 'landed', executedAt: at, verification: { ok: null, at, observed: null, live } }, code);
    }
    const stored = eq(writer, observed, started.after);
    const live = stored ? await checkLive(writer, site, started.target, started.after, started.before) : null;
    const ok = stored && (live ? live.ok === true : true);
    return finish(ok ? 'verified' : 'executed', { ...extra, afterObserved: observed, writeState: 'landed', executedAt: at, verification: { ok, at, observed, live } }, code);
  }

  /**
   * `undoWhenNotVerified` writers: a write that landed but that the public pages do not prove (verification.live.ok
   * false) is undone at once by the same undo as the button, recorded as AUTO_ROLLBACK. Anything else is returned as is.
   */
  async function undoIfNotVerified(writer, done, { projectId, userId }) {
    if (writer.undoWhenNotVerified !== true || done?.status !== 'executed' || done.verification?.live?.ok !== false) return done;
    try {
      return await undo({ projectId, changeId: done._id, userId, auto: true });
    } catch (error) {
      log.warn?.('agent_change_auto_undo_not_started', { changeId: String(done._id), code: error?.code || null });
      return done;
    }
  }

  /** Part of the change landed (Wix: draft saved, not published): executed with the error, re-checkable later. */
  async function finishPartial(finish, writer, site, started, error, extra = {}) {
    const at = now();
    let observed = null;
    try { observed = await writer.readLive(site, started.target); } catch { /* recorded as unknown */ }
    return finish('executed', {
      ...extra,
      afterObserved: observed ?? started.after, writeState: 'landed', executedAt: at,
      error: { code: error.code || 'PARTIALLY_APPLIED', message: error.message || 'Only part of the change was applied.' },
      verification: { ok: false, at, observed, live: { ok: false, state: 'draft_only', observed: null, at } },
    }, error.code || 'PARTIALLY_APPLIED');
  }

  // ── undo ─────────────────────────────────────────────────────────────────────────────────────────────────────────
  /**
   * Restores `before`, only from executed/verified, and only if the live value is still exactly what was written.
   * Returns the change in its final status: rolled_back | rollback_conflict | (back to executed/verified with rollback.error).
   */
  async function undo({ projectId, changeId, userId, auto = false }) {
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
      site = await siteContext(projectId, started.tool);
      assertBridgeFor(writer, site, values);
    } catch (error) {
      return backToPrior(error.code || 'SITE_UNAVAILABLE', siteMessage(error, 'The site could not be prepared for the undo.'));
    }

    let live;
    try { live = await readLive(writer, site, started.target); } catch { return backToPrior('READ_FAILED', 'The live value could not be read; nothing was written.'); }
    if (!eq(writer, live, started.afterObserved)) return conflict('The value was edited after this change was made; it was not overwritten.');

    const conditional = conditionalFor(writer, site, values);
    let partialError = null;
    try {
      await writer.restore(site, started.target, started.before, { expected: started.afterObserved, conditional });
    } catch (error) {
      const kind = writeFailureKind(error);
      if (kind === 'conflict') return conflict('The site refused the undo because the value changed; nothing was written.');
      if (kind === 'refused') return backToPrior(error.code || 'RESTORE_REFUSED', writer.platform && error.message ? error.message : 'The site refused the undo; nothing was written.');
      if (kind === 'partial') partialError = error; // part of the undo landed (Wix: draft restored, not published): read below
      // Unknown outcome: decide by reading only. If even that fails, the change stays rolling_back and recovery decides.
      else try {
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
      const stored = eq(writer, restored, started.before);
      const live = stored && !partialError ? await checkLive(writer, site, started.target, started.before, started.afterObserved, { reference: started.after }) : null;
      const set = { 'rollback.ok': stored && !partialError && (live ? live.ok === true : true), 'rollback.at': now(), 'rollback.restoredValue': restored, 'rollback.live': live };
      if (partialError) set['rollback.error'] = { code: partialError.code || 'PARTIALLY_RESTORED', message: partialError.message || 'Only part of the undo was applied.' };
      else if (live && !live.ok) set['rollback.error'] = undoLiveError(live);
      return to('rolled_back', set, auto ? 'AUTO_ROLLBACK' : null);
    } catch {
      return to('rolled_back', { 'rollback.ok': null, 'rollback.at': now(), 'rollback.restoredValue': null, ...(partialError ? { 'rollback.error': { code: partialError.code, message: partialError.message } } : {}) });
    }
  }

  function undoLiveError(live) {
    if (live.state === 'pending') return { code: 'UNDO_NOT_LIVE_YET', message: 'The previous values are restored in the site, but the public page does not show them yet.' };
    if (live.state === 'unreadable') return { code: 'UNDO_LIVE_UNREADABLE', message: 'The previous values are restored in the site, but the public page could not be read to confirm it.' };
    return { code: 'UNDO_LIVE_MISMATCH', message: 'The previous values are restored in the site, but the public page shows something else.' };
  }

  // ── reapply ──────────────────────────────────────────────────────────────────────────────────────────────────────
  /**
   * Puts an undone change back: writes `after` again, only from rolled_back, and only if the live value is still
   * exactly `before` (what the undo restored). The same safe path as execute: Bridge check, read-before-write,
   * conditional write where the Bridge supports it, read-back verification. The click is the person's approval of this
   * one write (reapply.by); there is no stored approval to reuse.
   * Returns the change in its final status: verified | executed | apply_uncertain, or rolled_back with reapply.error
   * when nothing was written (REAPPLY_CONFLICT when the page was edited after the undo).
   */
  async function reapply({ projectId, changeId, userId }) {
    if (!userId) throw new ChangeError('UNAUTHENTICATED', 401, 'A signed-in user is required.');
    const change = await loadOwned(projectId, changeId);
    if (change.status !== 'rolled_back') throw new ChangeError('NOT_REAPPLIABLE', 409, `A change that is ${change.status} cannot be reapplied.`, { status: change.status });
    if (!intact(change)) throw new ChangeError('PROPOSAL_CHANGED', 409, 'The stored change no longer matches its fingerprint.');
    const writer = writerFor(change.tool);

    const t0 = now();
    const started = await Model.transition({
      id: change._id, projectId, from: 'rolled_back', to: 'executing', by: userId, code: 'REAPPLY', now: t0,
      filter: { fingerprint: change.fingerprint },
      set: {
        'lease.holder': holder, 'lease.until': leaseUntil(), writeState: 'pending', error: null,
        'reapply.by': userId, 'reapply.at': t0, 'reapply.inFlight': true, 'reapply.error': null,
      },
    });
    if (!started) throw new ChangeError('NOT_REAPPLIABLE', 409, 'This change is already being reapplied or was changed.');
    event('reapplying', started);

    const finish = async (to, set = {}, code = null) => {
      const done = await Model.transition({ id: started._id, projectId, from: 'executing', to, by: userId, code, now: now(), set: { 'reapply.inFlight': false, ...set } });
      if (done) event(to === 'rolled_back' ? 'reapply_stopped' : to, done, code ? { code } : {});
      return done;
    };
    // Nothing was written: the change stays undone, with the reason.
    const stop = (code, message) => finish('rolled_back', { 'reapply.error': { code, message }, writeState: 'not_written' }, code);

    let site;
    try {
      site = await siteContext(projectId, started.tool);
      assertBridgeFor(writer, site, { before: started.before, after: started.after });
    } catch (error) {
      return stop(error.code || 'SITE_UNAVAILABLE', siteMessage(error, 'The site could not be prepared for the reapply; nothing was written.'));
    }

    let live;
    try { live = await readLive(writer, site, started.target); } catch { return stop('READ_FAILED', 'The live value could not be read; nothing was written.'); }
    if (!eq(writer, live, started.before)) return stop('REAPPLY_CONFLICT', 'The value was edited after the undo; it was not overwritten.');
    try { await preflight(writer, site, started.target); } catch (error) { return stop(error.code || 'PREFLIGHT_FAILED', error.message); }

    const values = { before: started.before, after: started.after };
    const conditional = conditionalFor(writer, site, values);
    await Model.updateOne({ _id: started._id, status: 'executing' }, { $set: { writeState: 'in_flight', writeMode: conditional ? 'conditional' : 'read_then_write', bridgeVersion: site.bridge?.version ?? null, 'delivery.transport': deliveryOf(site) } });
    try {
      await writer.write(site, started.target, started.after, { expected: started.before, conditional });
      await noteDelivery(started, site);
    } catch (error) {
      const kind = writeFailureKind(error);
      if (kind === 'conflict') return stop('REAPPLY_CONFLICT', 'The site refused the reapply because the value changed; nothing was written.');
      if (kind === 'refused') return stop(error.code || 'WRITE_REFUSED', 'The site refused the reapply; nothing was written.');
      if (kind === 'partial') {
        return finishPartial(finish, writer, site, started, error, { executedBy: userId, 'reapply.count': (started.reapply?.count || 0) + 1, 'rollback.error': null });
      }
      // Outcome unknown: reapply.inFlight stays true so recovery (reading only) decides rolled_back vs verified.
      const done = await Model.transition({ id: started._id, projectId, from: 'executing', to: 'apply_uncertain', by: userId, code: 'WRITE_OUTCOME_UNKNOWN', now: now(), set: { writeState: 'unknown', error: { code: error?.code || 'WRITE_OUTCOME_UNKNOWN', message: 'The write may or may not have landed; the site will be re-read to decide.' } } });
      if (done) event('apply_uncertain', done, { code: 'WRITE_OUTCOME_UNKNOWN' });
      return done;
    }

    return finishLanded(finish, writer, site, started, { executedBy: userId, 'reapply.count': (started.reapply?.count || 0) + 1, 'rollback.error': null }, 'REAPPLIED');
  }

  // ── re-check the public page (verifyLive writers) ────────────────────────────────────────────────────────────────
  /**
   * Looks again at the public page for a change that landed but was not seen live yet (verification delay, draft-only
   * save that was published since, or an undo not visible yet). Never writes to the site.
   *   executed    -> verified when the stored value and the public page both match `after`; else the new observation is kept
   *   rolled_back -> rollback.ok / rollback.live updated when the public page shows `before` again
   */
  async function recheckLive({ projectId, changeId, userId }) {
    if (!userId) throw new ChangeError('UNAUTHENTICATED', 401, 'A signed-in user is required.');
    const change = await loadOwned(projectId, changeId);
    const writer = writerFor(change.tool);
    if (typeof writer.verifyLive !== 'function') throw new ChangeError('NOT_RECHECKABLE', 409, 'This kind of change has no public-page check.');
    if (!['executed', 'rolled_back'].includes(change.status)) throw new ChangeError('NOT_RECHECKABLE', 409, `A change that is ${change.status} has nothing to re-check.`, { status: change.status });

    let site;
    try { site = await siteContext(projectId, change.tool); } catch (error) { throw new ChangeError(error.code || 'SITE_UNAVAILABLE', 502, 'The site could not be reached for the re-check.'); }
    const stored = await readLive(writer, site, change.target);
    const at = now();

    if (change.status === 'rolled_back') {
      const ok = eq(writer, stored, change.before);
      const live = ok ? await checkLive(writer, site, change.target, change.before, change.afterObserved, { attempts: 1, reference: change.after }) : null;
      const fine = ok && live?.ok === true;
      await Model.updateOne({ _id: change._id, projectId, status: 'rolled_back' }, { $set: {
        'rollback.ok': fine, 'rollback.live': live, 'rollback.restoredValue': stored,
        'rollback.error': fine ? null : (live && !live.ok ? undoLiveError(live) : { code: 'UNDO_LIVE_MISMATCH', message: 'The site no longer has the previous values.' }),
      } });
      event('rechecked', change, { code: fine ? 'UNDO_LIVE' : 'UNDO_NOT_LIVE' });
      return Model.findById(change._id);
    }

    const ok = eq(writer, stored, change.after);
    const live = await checkLive(writer, site, change.target, change.after, change.before, { attempts: 1 });
    if (ok && live?.ok === true) {
      const done = await Model.transition({
        id: change._id, projectId, from: 'executed', to: 'verified', by: userId, code: 'RECHECK_LIVE', now: at,
        set: { afterObserved: stored, error: null, verification: { ok: true, at, observed: stored, live } },
      });
      if (done) { event('verified', done, { code: 'RECHECK_LIVE' }); return done; }
      return Model.findById(change._id);
    }
    await Model.updateOne({ _id: change._id, projectId, status: 'executed' }, { $set: { 'verification.at': at, 'verification.observed': stored, 'verification.live': live } });
    event('rechecked', change, { code: live?.state || 'not_live' });
    return Model.findById(change._id);
  }

  // ── recovery and expiry (scheduled; also safe to call by hand) ─────────────────────────────────────────────────
  /**
   * Decides ONE interrupted change by reading the live value. Never writes to the site.
   * executing / apply_uncertain: live == before -> failed (not written), or back to rolled_back for an interrupted reapply;
   * live == after -> verified; otherwise -> apply_uncertain (inconclusive, left for a human). rolling_back: live == before -> rolled_back; live == afterObserved -> back to
   * executed/verified with rollback.error; otherwise -> rollback_conflict.
   * @returns {Promise<{ outcome: string, change?: object }>}
   */
  async function recoverOne(change) {
    const writer = writers[change.tool];
    if (!writer) return { outcome: 'skipped_unknown_tool' };
    let live;
    try {
      const site = await siteContext(change.projectId, change.tool);
      live = await writer.readLive(site, change.target);
    } catch {
      return { outcome: 'skipped_read_failed' };
    }
    const from = change.status;
    const base = { id: change._id, projectId: change.projectId, from, now: now(), filter: from === 'apply_uncertain' ? {} : { 'lease.until': { $lt: now() } } };
    let done = null; let outcome;
    const reapplying = change.reapply?.inFlight === true;
    if ((from === 'executing' || from === 'apply_uncertain') && reapplying && eq(writer, live, change.before)) {
      // An interrupted reapply that never landed: the change is still undone, not failed.
      outcome = 'reapply_not_written';
      done = await Model.transition({ ...base, to: 'rolled_back', code: 'REAPPLY_INTERRUPTED', set: { writeState: 'not_written', error: null, 'reapply.inFlight': false, 'reapply.error': { code: 'REAPPLY_INTERRUPTED', message: 'The reapply stopped before it landed; the page still has the original value.' } } });
    } else if (from === 'executing' || from === 'apply_uncertain') {
      if (eq(writer, live, change.before)) {
        outcome = 'failed_not_written';
        done = await Model.transition({ ...base, to: 'failed', code: 'INTERRUPTED_NOT_WRITTEN', set: { writeState: 'not_written', error: { code: 'INTERRUPTED_NOT_WRITTEN', message: 'The process stopped before the write landed; the site still has the original value.' } } });
      } else if (eq(writer, live, change.after)) {
        outcome = 'verified_landed';
        done = await Model.transition({ ...base, to: 'verified', code: 'RECONCILED', set: { afterObserved: live, writeState: 'landed', executedAt: now(), verification: { ok: true, at: now(), observed: live }, error: null, ...(reapplying ? { 'reapply.inFlight': false, 'reapply.count': (change.reapply?.count || 0) + 1, 'rollback.error': null } : {}) } });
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

  return { propose, approve, reject, execute, undo, reapply, recheckLive, recoverOne, recoverStale, expireStale, changeFingerprint };
}

let defaultService = null;
export function getChangeService() {
  if (!defaultService) defaultService = createChangeService();
  return defaultService;
}
export function __setChangeServiceForTests(service) { defaultService = service; }

export default { createChangeService, getChangeService, changeFingerprint, ChangeError };
