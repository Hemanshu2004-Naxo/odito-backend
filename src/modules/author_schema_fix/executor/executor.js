/**
 * Author & Schema Auto-Fix executor (Step 4). Applies ONE validated issue through the Bridge 1.9.0 writes,
 * rolls one issue back, and checks one issue against a fresh (cache-bypassing) reading of the page.
 *
 * Ledger: one WordPressFixRecord per issue (fixType author_schema_fix, scope post), claimed once per
 * (task, plan fingerprint, issue): a repeated request for the same approved plan never writes twice. Each
 * change is saved as `in_flight` BEFORE its write is sent, so a crash leaves evidence of what was attempted.
 *
 * Before every write the Bridge saves a snapshot (and, for content, a WordPress revision); every write is a
 * compare-and-set. If a later write of the same issue fails, the issue's earlier writes are rolled back, so an
 * issue is applied completely or not at all. An ambiguous failure (timeout) is never retried blindly: the
 * record becomes apply_uncertain and is reconciled from WordPress's real state first.
 *
 * Person fields are site-wide per author: AuthorPersonLedger counts which fix records rely on each field; a
 * field another fix already published with the same value is not written again (only referenced), and it is
 * removed from WordPress only when its last reference is rolled back.
 */
import crypto from 'crypto';
import { headingKey } from '../rules/headings.js';
import WordPressFixRecord from '../../external_integration/model/WordPressFixRecord.js';
import oditoSeoBridgeService from '../../external_integration/service/oditoSeoBridgeService.js';
import { idempotencyKey, claimFixRecord, classifyWriteError } from '../../external_integration/ledger/fixLedger.js';
import { typesOf, isArticleNode, nodeById } from '../../schema-evidence/shared/schemaGraph.js';
import AuthorPersonLedger from '../model/AuthorPersonLedger.js';
import { unitsFor, inverseHeadingOps } from './units.js';
import { decodeText } from '../rules/serviceNode.js';

export const FIX_TYPE = 'author_schema_fix';
const sameJson = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const short = (v) => (typeof v === 'string' ? v : JSON.stringify(v ?? '')).slice(0, 2000);

function withDeps(deps = {}) {
  return {
    bridge: deps.bridge || oditoSeoBridgeService,
    Record: deps.Record || WordPressFixRecord,
    Ledger: deps.Ledger || AuthorPersonLedger,
    now: deps.now || (() => new Date()),
    operationId: deps.operationId || (() => crypto.randomUUID()),
  };
}

const landed = (change, res, now, writeMode) => Object.assign(change, {
  applied: true, writeState: 'landed', attribution: 'response', operationId: res?.operation?.id || null,
  atomic: res?.operation?.atomic === true, writeMode,
});

// ── rollback of applied units (shared by a failed apply and an explicit rollback) ────────────

async function rollbackUnits({ connection, postId, recordId, units }, d) {
  const restored = [];
  const conflicts = [];
  const kept = [];
  for (const unit of [...units].reverse()) {
    try {
      if (unit.kind === 'headings') {
        try {
          // exact undo while the post still holds exactly what Odito wrote
          await d.bridge.restoreContentHeadings(connection, postId, { revisionId: unit.revisionId, expectedContentHash: unit.afterHash, operationId: d.operationId() });
        } catch (e) {
          if (e?.code !== 'CONFLICT') throw e;
          // edited since: undo only the heading levels (keeps the other edits)
          const now = await d.bridge.readSchemaOverrides(connection, postId);
          await d.bridge.putContentHeadings(connection, postId, { adapter: unit.adapter, ops: inverseHeadingOps(unit.ops), expectedContentHash: now.content_hash, issueKey: unit.issueKey, operationId: d.operationId() });
        }
        restored.push(`headings:${unit.issueKey}`);
      } else if (unit.kind === 'schema') {
        await d.bridge.deleteSchemaOverride(connection, postId, { issueKey: unit.issueKey, expectedEntryHash: unit.entryHash, operationId: d.operationId() });
        restored.push(`schema:${unit.issueKey}`);
      } else if (unit.kind === 'person') {
        for (const f of unit.fields) {
          const field = `person:${unit.userId}:${f}`;
          // eslint-disable-next-line no-await-in-loop
          const after = await d.Ledger.findOneAndUpdate({ connectionId: unit.connectionId, wpUserId: unit.userId }, { $pull: { [`fields.${f}.refs`]: recordId } }, { returnDocument: 'after' });
          const entry = after?.fields?.get?.(f) || after?.fields?.[f];
          if (!entry) { restored.push(field); continue; }
          if ((entry.refs || []).length) { kept.push(field); continue; } // another applied fix still relies on it
          try {
            // eslint-disable-next-line no-await-in-loop
            await d.bridge.putPersonOverride(connection, postId, unit.userId, { nodeId: unit.nodeId, unset: [f], expected: { [f]: entry.bridgeHash }, operationId: d.operationId() });
            // eslint-disable-next-line no-await-in-loop
            await d.Ledger.updateOne({ connectionId: unit.connectionId, wpUserId: unit.userId, [`fields.${f}.refs.0`]: { $exists: false } }, { $unset: { [`fields.${f}`]: '' } });
            restored.push(field);
          } catch (e) {
            if (e?.code !== 'CONFLICT') throw e;
            conflicts.push(field);
          }
        }
      }
    } catch (e) {
      if (e?.code === 'CONFLICT') conflicts.push(`${unit.kind}:${unit.issueKey || unit.userId}`);
      else throw e;
    }
  }
  return { restored, conflicts, kept };
}

// ── apply ────────────────────────────────────────────────────────────────────────────────────

/**
 * @param {{ connection: object, connectionId: any, projectId: any, taskId: any, planFingerprint: string,
 *   approvedBy?: any, approvedAt?: Date, facts: object, issue: object }} input  facts = the fresh facts read at apply
 * @returns {Promise<{ record: object, status: string, alreadyHandled?: boolean }>}
 */
export async function executeIssue(input, deps = {}) {
  const d = withDeps(deps);
  const { connection, connectionId, projectId, taskId, planFingerprint, facts, issue } = input;
  const postId = facts?.page?.post_id;
  if (!Number.isInteger(postId)) throw new Error('facts.page.post_id required');
  if (issue?.validation?.passed !== true) throw new Error(`issue ${issue?.key} did not pass validation`);
  const units = unitsFor(issue);
  if (!units.length) throw new Error(`issue ${issue.key} has no write ops`);

  const { record, claimed } = await claimFixRecord(d, {
    projectId, connectionId, taskId, fixType: FIX_TYPE, targetUrl: facts.page.url, targetWordPressObjectId: postId, scope: 'post',
    provider: facts.environment?.seo_plugin || null, planFingerprint, idempotencyKey: idempotencyKey(taskId, planFingerprint, issue.key),
    approvedBy: input.approvedBy || null, approvedAt: input.approvedAt || null,
    target: { issueKey: issue.key, ruleId: issue.rule_id, units: [] },
    structuredDataBefore: (facts.rendered?.graph || []).map((n) => ({ id: n['@id'] || null, types: typesOf(n) })),
    changes: [],
  });
  if (!claimed) return { record, status: record.status, alreadyHandled: true };

  const save = async () => { record.markModified('target'); record.markModified('changes'); await record.save(); };
  const done = [];
  let stored = await d.bridge.readSchemaOverrides(connection, postId);

  for (const unit of units) {
    const pending = [];
    try {
      if (unit.kind === 'schema') {
        const expected = stored?.entry_hashes?.[unit.issueKey] || '';
        const change = { field: `schema:${unit.issueKey}`, before: expected, after: '', source: 'odito_schema_override', writeState: 'in_flight', attempts: 1, startedAt: d.now() };
        record.changes.push(change); pending.push(change); await save();
        const res = await d.bridge.putSchemaOverride(connection, postId, { issueKey: unit.issueKey, ops: unit.ops, expectedEntryHash: expected, operationId: d.operationId() });
        landed(record.changes.at(-1), res, d.now(), expected ? 'conditional_update' : 'conditional_insert');
        record.changes.at(-1).after = res.entry_hash;
        done.push({ kind: 'schema', issueKey: unit.issueKey, ops: unit.ops, entryHash: res.entry_hash, previousEntryHash: expected });
      } else if (unit.kind === 'person') {
        const author = (stored?.authors || []).find((a) => a.user_id === unit.userId);
        let hashes = author?.field_hashes || {};
        const toSet = {};
        for (const [f, v] of Object.entries(unit.fields)) {
          const current = author?.doc?.fields?.[f];
          if (!(current !== undefined && sameJson(current, v) && author?.doc?.node_id === unit.nodeId)) toSet[f] = v;
        }
        await d.Ledger.updateOne({ connectionId, wpUserId: unit.userId }, { $setOnInsert: { projectId, connectionId, wpUserId: unit.userId }, $set: { nodeId: unit.nodeId } }, { upsert: true });
        if (Object.keys(toSet).length) {
          for (const [f, v] of Object.entries(toSet)) {
            const change = { field: `person:${unit.userId}:${f}`, before: hashes[f] || '', after: short(v), source: 'odito_person_override', writeState: 'in_flight', attempts: 1, startedAt: d.now() };
            record.changes.push(change); pending.push(change);
          }
          await save();
          const expected = Object.fromEntries(Object.keys(toSet).map((f) => [f, hashes[f] || '']));
          const res = await d.bridge.putPersonOverride(connection, postId, unit.userId, { nodeId: unit.nodeId, create: unit.create, set: toSet, expected, operationId: d.operationId() });
          hashes = res.field_hashes || hashes;
          for (const c of record.changes.filter((x) => x.writeState === 'in_flight' && x.field.startsWith(`person:${unit.userId}:`))) landed(c, res, d.now(), c.before ? 'conditional_update' : 'conditional_insert');
        }
        for (const f of Object.keys(unit.fields).filter((x) => !(x in toSet))) {
          record.changes.push({ field: `person:${unit.userId}:${f}`, before: hashes[f] || '', after: short(unit.fields[f]), source: 'shared_person_field', writeState: 'not_written', applied: false });
        }
        // the ledger: this record relies on every field of the unit
        const set = {};
        for (const f of Object.keys(unit.fields)) {
          set[`fields.${f}.value`] = unit.fields[f];
          set[`fields.${f}.bridgeHash`] = hashes[f] || '';
          set[`fields.${f}.updatedAt`] = d.now();
        }
        const add = Object.fromEntries(Object.keys(unit.fields).map((f) => [`fields.${f}.refs`, record._id]));
        await d.Ledger.updateOne({ connectionId, wpUserId: unit.userId }, { $set: set, $addToSet: add });
        done.push({ kind: 'person', connectionId, userId: unit.userId, nodeId: unit.nodeId, fields: Object.keys(unit.fields), values: unit.fields, written: Object.keys(toSet) });
        stored = await d.bridge.readSchemaOverrides(connection, postId);
      } else if (unit.kind === 'headings') {
        const expected = facts.page.content_hash;
        const change = { field: `headings:${unit.issueKey}`, before: expected || '', after: '', source: unit.adapter, writeState: 'in_flight', attempts: 1, startedAt: d.now() };
        record.changes.push(change); pending.push(change); await save();
        const res = await d.bridge.putContentHeadings(connection, postId, { adapter: unit.adapter, ops: unit.ops, expectedContentHash: expected, issueKey: unit.issueKey, operationId: d.operationId() });
        landed(record.changes.at(-1), res, d.now(), 'conditional_update');
        record.changes.at(-1).after = res.after_hash;
        done.push({ kind: 'headings', issueKey: unit.issueKey, adapter: unit.adapter, ops: unit.ops, revisionId: res.revision_id, beforeHash: res.before_hash, afterHash: res.after_hash });
      }
      record.target.units = done;
      await save();
    } catch (err) {
      const kind = classifyWriteError(err);
      for (const c of record.changes.filter((x) => x.writeState === 'in_flight')) c.writeState = kind === 'ambiguous' ? 'unknown' : 'not_written';
      record.failure = { code: err?.code || 'WRITE_FAILED', message: String(err?.message || err).slice(0, 500) };
      record.target.units = done;
      if (kind === 'ambiguous') {
        // WordPress may have committed it: never repeat or undo blindly; reconcile from the real state first.
        record.status = 'apply_uncertain';
        await save();
        return { record, status: record.status };
      }
      const rb = done.length ? await rollbackUnits({ connection, postId, recordId: record._id, units: done }, d) : { restored: [], conflicts: [], kept: [] };
      record.rollback = { ...(record.rollback?.toObject?.() || record.rollback || {}), status: rb.conflicts.length ? 'partial_conflict' : (done.length ? 'applied' : 'none'), at: d.now(), restoredFields: rb.restored, conflictFields: rb.conflicts };
      record.status = kind === 'conflict' ? 'conflict_detected' : (err?.code === 'PERMISSION_DENIED' || err?.code === 'INVALID_CREDENTIALS' ? 'permission_denied' : 'apply_failed');
      await save();
      return { record, status: record.status };
    }
  }
  record.status = 'applied';
  record.appliedAt = d.now();
  await save();
  return { record, status: record.status };
}

// ── rollback ─────────────────────────────────────────────────────────────────────────────────

const ROLLBACKABLE = new Set(['applied', 'verifying', 'verified', 'verification_failed']);

/** Rolls back ONE issue (its fix record): headings first, then Person fields (last reference only), then schema. */
export async function rollbackIssue({ connection, recordId, userId = null }, deps = {}) {
  const d = withDeps(deps);
  const record = await d.Record.findById(recordId);
  if (!record || record.fixType !== FIX_TYPE) throw new Error('fix record not found');
  if (record.status === 'rolled_back') return { record, status: 'rolled_back', alreadyHandled: true };
  if (!ROLLBACKABLE.has(record.status)) throw Object.assign(new Error(`a fix in status ${record.status} cannot be rolled back`), { code: 'NOT_ROLLBACKABLE' });

  record.rollback = { status: 'requested', requestedAt: d.now(), by: userId, restoredFields: [], conflictFields: [] };
  await record.save();
  const rb = await rollbackUnits({ connection, postId: record.targetWordPressObjectId, recordId: record._id, units: record.target?.units || [] }, d);
  record.rollback = { status: rb.conflicts.length ? 'partial_conflict' : 'applied', requestedAt: record.rollback.requestedAt, at: d.now(), by: userId, restoredFields: [...rb.restored, ...rb.kept.map((f) => `${f} (kept: used by another fix)`)], conflictFields: rb.conflicts };
  if (!rb.conflicts.length) record.status = 'rolled_back';
  await record.save();
  return { record, status: record.status, kept: rb.kept, conflicts: rb.conflicts };
}

// ── verification against a fresh reading ─────────────────────────────────────────────────────

function articleTarget(graph, op) {
  return op.match === 'article_type' ? graph.find(isArticleNode) : nodeById(graph, op.node_id);
}

/**
 * Checks the applied units of one record against facts read AFTER the write (the collector reads the live page
 * bypassing caches, after the Bridge purged them). Pure.
 * @returns {{ status: 'verified'|'failed', reasons: string[], fields: {field:string, expected:string, actual:string, ok:boolean}[] }}
 */
export function verifyUnits(units, facts) {
  const graph = facts?.rendered?.graph || [];
  const fields = [];
  const add = (field, expected, actual) => fields.push({ field, expected: short(expected), actual: short(actual ?? null), ok: sameJson(expected, actual) });
  for (const unit of units || []) {
    if (unit.kind === 'schema') {
      for (const op of unit.ops) {
        if (op.op === 'jsonld.set_type') add(`${op.node_id} @type`, op.to, (() => { const t = typesOf(nodeById(graph, op.node_id)); return t.length === 1 ? t[0] : t; })());
        else if (op.op === 'jsonld.remove_node') add(`${op.node_id} removed`, true, !nodeById(graph, op.node_id));
        else if (op.op === 'jsonld.service_node') {
          const node = nodeById(graph, op.node_id);
          add('Service items on the page', 1, graph.filter((n) => typesOf(n).includes('Service')).length);
          for (const [k, v] of Object.entries(op.fields)) add(`service.${k}`, decodeText(v), node ? decodeText(node[k]) : undefined);
          add('page item main entity', { '@id': op.node_id }, nodeById(graph, op.page_node_id)?.mainEntity);
        }
        else {
          const node = articleTarget(graph, op);
          for (const [k, v] of Object.entries(op.fields)) add(`article.${k}`, v, node ? node[k] : undefined);
        }
      }
    } else if (unit.kind === 'person') {
      const node = nodeById(graph, unit.nodeId);
      for (const f of unit.fields) add(`person:${unit.userId}.${f}`, unit.values?.[f], node ? node[f] : undefined);
    } else if (unit.kind === 'headings') {
      const headings = facts?.content?.headings || [];
      for (const op of unit.ops) {
        const found = unit.adapter === 'gutenberg_heading' && op.locator.tag_html
          // Custom HTML block: the same block, the same text, now at the new level.
          ? headings.find((h) => sameJson(h.block_path, op.locator.block_path) && h.source === 'html_in_block' && headingKey(h.text) === headingKey(op.text) && h.level === op.to)
          : unit.adapter === 'gutenberg_heading'
          ? headings.find((h) => sameJson(h.block_path, op.locator.block_path) && h.source === 'block')
          : headings.find((h) => headingKey(h.text) === headingKey(op.text) && h.level === op.to)
            || (facts?.rendered?.signals?.heading_outline || []).find((h) => headingKey(h.text) === headingKey(op.text) && h.level === op.to);
        add(`heading "${op.text}"`, op.to, found ? found.level : null);
      }
    }
  }
  const failed = fields.filter((f) => !f.ok);
  return { status: failed.length ? 'failed' : 'verified', reasons: failed.map((f) => `${f.field}: expected ${f.expected}, found ${f.actual}`), fields };
}

/**
 * Checks a rolled-back record against facts read AFTER the rollback (live page, caches bypassed): what Odito wrote is
 * gone. Person fields another applied fix still uses were kept on purpose and are not checked. Headings: the content
 * is byte-identical to before the write (its hash), or, when the post was edited since and only the levels were
 * undone, every heading is back at its old level. Pure.
 * @returns {{ status: 'verified'|'failed', reasons: string[], fields: {field:string, expected:string, actual:string, ok:boolean}[] }}
 */
export function verifyRollback(units, facts, { restoredFields = [] } = {}) {
  const graph = facts?.rendered?.graph || [];
  const kept = new Set(restoredFields.filter((f) => / \(kept/.test(f)).map((f) => f.replace(/ \(kept.*$/, '')));
  const fields = [];
  const add = (field, expected, actual, ok) => fields.push({ field, expected: short(expected), actual: short(actual ?? null), ok: Boolean(ok) });
  for (const unit of units || []) {
    if (unit.kind === 'schema') {
      for (const op of unit.ops) {
        if (op.op === 'jsonld.set_type') {
          const t = typesOf(nodeById(graph, op.node_id));
          add(`${op.node_id} @type`, `not ${op.to}`, t.length === 1 ? t[0] : t, !(t.length === 1 && t[0] === op.to));
        } else if (op.op === 'jsonld.remove_node') {
          const back = Boolean(nodeById(graph, op.node_id));
          add(`${op.node_id} back`, true, back, back);
        } else if (op.op === 'jsonld.service_node') {
          const node = nodeById(graph, op.node_id);
          if (op.create) add(`${op.node_id} removed`, true, !node, !node);
          else for (const [k, v] of Object.entries(op.fields)) add(`service.${k}`, `not ${short(v)}`, node ? node[k] : undefined, !(node && sameJson(decodeText(node[k]), decodeText(v))));
          // a link that was there before is not Odito's to remove: only checked when Odito's own node is gone
          if (op.create) { const m = nodeById(graph, op.page_node_id)?.mainEntity; add('page item main entity', `not ${op.node_id}`, m, m?.['@id'] !== op.node_id); }
        } else {
          const node = articleTarget(graph, op);
          for (const [k, v] of Object.entries(op.fields)) add(`article.${k}`, `not ${short(v)}`, node ? node[k] : undefined, !(node && sameJson(node[k], v)));
        }
      }
    } else if (unit.kind === 'person') {
      const node = nodeById(graph, unit.nodeId);
      for (const f of unit.fields) {
        if (kept.has(`person:${unit.userId}:${f}`)) continue;
        add(`person:${unit.userId}.${f}`, `not ${short(unit.values?.[f])}`, node ? node[f] : undefined, !(node && sameJson(node[f], unit.values?.[f])));
      }
    } else if (unit.kind === 'headings') {
      if (unit.beforeHash && facts?.page?.content_hash === unit.beforeHash) {
        add(`content (${unit.issueKey})`, 'the original content', 'the original content', true);
        continue;
      }
      const headings = facts?.content?.headings || [];
      for (const op of unit.ops) {
        const found = headings.find((h) => headingKey(h.text) === headingKey(op.text) && h.level === op.from)
          || headings.find((h) => headingKey(h.text) === headingKey(op.text));
        add(`heading "${op.text}"`, op.from, found ? found.level : null, found?.level === op.from);
      }
    }
  }
  const failed = fields.filter((f) => !f.ok);
  return { status: failed.length ? 'failed' : 'verified', reasons: failed.map((f) => `${f.field}: expected ${f.expected}, found ${f.actual}`), fields };
}

export default { FIX_TYPE, executeIssue, rollbackIssue, verifyUnits, verifyRollback };
