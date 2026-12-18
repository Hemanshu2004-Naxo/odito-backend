/**
 * In-memory stand-in for the Bridge 1.9.0 Author & Schema Auto-Fix routes, with the same compare-and-set rules
 * (hash expected -> 409 CONFLICT, same target -> alreadyApplied). Content is modelled as a list of headings.
 * `fail` injects one error into the next call of a method: { putPersonOverride: { code: 'CONFLICT' } }.
 */
import crypto from 'crypto';

const h = (v) => (v === undefined || v === null ? '' : crypto.createHash('sha256').update(JSON.stringify({ v })).digest('hex'));
const clone = (v) => JSON.parse(JSON.stringify(v));
const err = (code, message = code) => Object.assign(new Error(message), { code, statusCode: code === 'CONFLICT' ? 409 : 502 });

export function createFakeBridge({ authors = [1], headings = [] } = {}) {
  const state = { entries: {}, persons: {}, headings: clone(headings), revisions: [], calls: [], fail: {} };
  const contentHash = () => h(state.headings);
  const maybeFail = (name) => {
    state.calls.push(name);
    const f = state.fail[name];
    if (f) { delete state.fail[name]; throw err(f.code, f.message); }
  };
  const fieldHashes = (doc) => Object.fromEntries(['name', 'url', 'description', 'image', 'jobTitle', 'knowsAbout', 'sameAs', 'worksFor'].map((f) => [f, h(doc?.fields?.[f])]));
  const op = (id) => ({ id: id || crypto.randomUUID(), atomic: true, alreadyApplied: false });

  const bridge = {
    state,
    async readSchemaOverrides() {
      maybeFail('readSchemaOverrides');
      return {
        entries: clone(state.entries),
        entry_hashes: Object.fromEntries(Object.entries(state.entries).map(([k, v]) => [k, h(v)])),
        authors: authors.map((uid) => ({ user_id: uid, doc: state.persons[uid] ? clone(state.persons[uid]) : null, field_hashes: fieldHashes(state.persons[uid]) })),
        content_hash: contentHash(),
      };
    },
    async putSchemaOverride(c, postId, { issueKey, ops, expectedEntryHash }) {
      maybeFail('putSchemaOverride');
      const now = h(state.entries[issueKey]);
      if (now === h(ops)) return { entry_hash: now, operation: { ...op(), alreadyApplied: true }, purged: ['object_cache'] };
      if (now !== expectedEntryHash) throw err('CONFLICT');
      state.entries[issueKey] = clone(ops);
      return { entry_hash: h(ops), operation: op(), purged: ['object_cache'] };
    },
    async deleteSchemaOverride(c, postId, { issueKey, expectedEntryHash }) {
      maybeFail('deleteSchemaOverride');
      const now = h(state.entries[issueKey]);
      if (now === '') return { entry_hash: '', operation: { ...op(), alreadyApplied: true } };
      if (now !== expectedEntryHash) throw err('CONFLICT');
      delete state.entries[issueKey];
      return { entry_hash: '', operation: op() };
    },
    async putPersonOverride(c, postId, userId, { nodeId, create = false, set = {}, unset = [], expected = {} }) {
      maybeFail('putPersonOverride');
      const doc = state.persons[userId] ? clone(state.persons[userId]) : { node_id: nodeId, create, fields: {} };
      if (doc.node_id !== nodeId && Object.keys(doc.fields).length) throw err('CONFLICT');
      for (const f of [...Object.keys(set), ...unset]) {
        const now = h(doc.fields[f]);
        const want = f in set ? h(set[f]) : '';
        if (now !== want && now !== (expected[f] || '')) throw err('CONFLICT');
      }
      Object.assign(doc.fields, clone(set));
      for (const f of unset) delete doc.fields[f];
      doc.node_id = nodeId;
      doc.create = create || doc.create;
      if (Object.keys(doc.fields).length) state.persons[userId] = doc; else delete state.persons[userId];
      return { doc: state.persons[userId] || null, field_hashes: fieldHashes(state.persons[userId]), operation: op() };
    },
    async putContentHeadings(c, postId, { adapter, ops, expectedContentHash }) {
      maybeFail('putContentHeadings');
      if (contentHash() !== expectedContentHash) throw err('CONFLICT');
      const before = contentHash();
      const next = clone(state.headings);
      for (const o of ops) {
        const hit = adapter === 'gutenberg_heading'
          ? next.find((x) => JSON.stringify(x.block_path) === JSON.stringify(o.locator.block_path))
          : next.find((x) => x.text === o.text && x.level === o.from);
        if (!hit || hit.level !== o.from || hit.text !== o.text) throw err('CONFLICT', 'target_changed');
        hit.level = o.to;
      }
      state.revisions.push(clone(state.headings));
      state.headings = next;
      return { before_hash: before, after_hash: contentHash(), revision_id: state.revisions.length, operation: op() };
    },
    async restoreContentHeadings(c, postId, { revisionId, expectedContentHash }) {
      maybeFail('restoreContentHeadings');
      const rev = state.revisions[revisionId - 1];
      if (!rev) throw err('CONFLICT');
      if (h(rev) === contentHash()) return { operation: { ...op(), alreadyApplied: true } };
      if (contentHash() !== expectedContentHash) throw err('CONFLICT');
      state.headings = clone(rev);
      return { before_hash: expectedContentHash, after_hash: contentHash(), operation: op() };
    },
    async purgePostCache() { return { purged: ['object_cache'] }; },
    /** simulate an editor saving the post (another heading's text changes) */
    editContent(fn) { fn(state.headings); },
    contentHash,
  };
  return bridge;
}

export default createFakeBridge;
