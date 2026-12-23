import { test, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { noticeDeps, noteRunFinished, runPluginFixNoticeSweepOnce, EMAIL_INTERVAL_MS } from './pluginFixNotices.js';
import { recheckDeps, recheckAfterChange, recheckAfterAuthorFix } from './pluginFixRecheck.js';
import { wordPressFixApprovalText } from '../../mail/templates/wordpress/fixApprovalText.js';
import { LoggerUtil } from '../../../utils/LoggerUtil.js';

// The approval email (at most one per project per hour) and the page check after "applied". No database, no email, no crawl.
const P = 'p1';
const saved = { n: { ...noticeDeps }, r: { ...recheckDeps } };
let doc; let now; let sent; let status; let sendOk;
const run = (id) => ({ _id: id, projectId: P, origin: { issueCode: 'title_too_short', pageUrl: `https://example.com/${id}/?q=1` } });

beforeEach(() => {
  doc = null; now = new Date('2026-12-22T10:00:00Z'); sent = []; status = {}; sendOk = true;
  for (const m of ['info', 'warn']) mock.method(LoggerUtil, m, () => {});
  const free = () => doc?.pendingRunIds.length && (!doc.lastEmailAt || now - doc.lastEmailAt >= EMAIL_INTERVAL_MS);
  Object.assign(noticeDeps, {
    enabled: () => true, now: () => now,
    add: async (_p, ids) => { doc ??= { _id: P, pendingRunIds: [], lastEmailAt: null }; doc.pendingRunIds = [...new Set([...doc.pendingRunIds, ...ids])]; },
    claim: async (_p, t) => { if (!free()) return null; const before = { ...doc }; doc = { ...doc, pendingRunIds: [], lastEmailAt: t }; return before; },
    unclaim: async (_p, _t, previous) => { doc.lastEmailAt = previous ?? null; },
    due: async () => (free() ? [{ _id: P }] : []),
    loadRuns: async (ids) => ids.map(run),
    fixStatus: async (r) => status[r._id] || 'awaiting_approval',
    reviewUrl: async (id, p) => `https://app.example/app/agent?run=${id}&project=${p}`,
    optedOut: async () => false,
    loadProject: async () => ({ project_name: 'Example', user_id: 'u' }),
    loadOwner: async () => ({ email: 'owner@example.com', firstName: 'Ann' }),
    send: async (to, data) => { sent.push({ to, ...data }); return sendOk; },
  });
});
afterEach(() => { Object.assign(noticeDeps, saved.n); Object.assign(recheckDeps, saved.r); mock.restoreAll(); });
const later = (min) => { now = new Date(now.getTime() + min * 60000); };

test('first fix is emailed at once; the next ones wait and go out together when the hour is over', async () => {
  assert.equal(await noteRunFinished(run('a')), 'sent');
  later(5); assert.equal(await noteRunFinished(run('b')), 'waiting');
  later(5); assert.equal(await noteRunFinished(run('c')), 'waiting');
  await runPluginFixNoticeSweepOnce();
  assert.equal(sent.length, 1);
  later(50); await runPluginFixNoticeSweepOnce();
  assert.equal(sent.length, 2);
  assert.deepEqual(sent[1].items.map((i) => i.path), ['/b/', '/c/']);
  await runPluginFixNoticeSweepOnce();
  assert.equal(sent.length, 2);
});

test('fixes already decided are left out; with none left no email is sent and the hour is not used', async () => {
  await noteRunFinished(run('a'));
  later(1); await noteRunFinished(run('b')); await noteRunFinished(run('c'));
  status.b = 'applied';
  later(60); await runPluginFixNoticeSweepOnce();
  assert.deepEqual(sent[1].items.map((i) => i.path), ['/c/']);
  status.d = 'rejected'; later(61);
  assert.equal(await noteRunFinished(run('d')), 'nothing_waiting');
  assert.equal(await noteRunFinished(run('e')), 'sent');
});

test('the opt-out is respected; a failed send is tried again an hour later', async () => {
  noticeDeps.optedOut = async () => true;
  assert.equal(await noteRunFinished(run('a')), 'opted_out');
  assert.equal(sent.length, 0);
  noticeDeps.optedOut = async () => false; sendOk = false;
  assert.equal(await noteRunFinished(run('b')), 'failed');
  sendOk = true; await runPluginFixNoticeSweepOnce();
  assert.equal(sent.length, 1);
  later(60); await runPluginFixNoticeSweepOnce();
  assert.deepEqual(sent[1].items.map((i) => i.path), ['/b/']);
});

test('the email is plain text: links and our own names, no HTML', () => {
  const t = wordPressFixApprovalText({ firstName: 'Ann\r\nBcc: x', projectName: '<img src=x onerror=1>Shop', items: [{ name: 'Meta titles', path: '/about/', url: 'https://app.example/app/agent?run=1&project=2' }, { name: 'FAQ schema', path: null, url: 'https://app.example/2' }] });
  assert.doesNotMatch(t, /[<>\r]/);
  assert.match(t, /^2 fixes started from WordPress/m);
  assert.match(t, /^- Meta titles \(\/about\/\)\n {2}Review: https:\/\/app\.example\/app\/agent\?run=1&project=2$/m);
});

function recheck({ code = 'STARTED', crawled = true, root = { _id: 'r', projectId: P, origin: { pageUrl: 'https://example.com/a' } } } = {}) {
  const calls = { verify: [], saved: [] };
  Object.assign(recheckDeps, {
    ready: () => true, rootOfRun: async () => root, rootOfTask: async () => root, suggestedPage: async () => null, ownerOf: async () => 'owner',
    crawledUrl: async (_p, u) => (crawled ? `${u}/` : null),
    verify: async (...a) => { calls.verify.push(a); if (code instanceof Error) throw code; return { code }; },
    save: async (id, v) => { calls.saved.push(v.state); },
  });
  return calls;
}
const change = (extra = {}) => ({ _id: 'c', projectId: P, runId: 'r', status: 'executed', target: { type: 'page', url: 'https://example.com/b' }, ...extra });

test('applied: the changed page is checked again, as the owner, by its crawled URL', async () => {
  const c = recheck();
  assert.equal(await recheckAfterChange(change()), 'started');
  assert.deepEqual(c.verify, [[P, 'https://example.com/b/', 'owner']]);
  assert.deepEqual(c.saved, ['started']);
  await recheckAfterChange(change({ target: { type: 'attachment', url: 'https://example.com/x.png' } }));
  assert.equal(c.verify[1][1], 'https://example.com/a/', 'an image change checks the page, not the file');
  assert.equal(await recheckAfterAuthorFix({ projectId: P, taskId: 't', pageUrl: 'https://example.com/b', pageStatus: 'applied_verified' }), 'started');
});

test('skipped quietly: already running, not crawled, an error', async () => {
  for (const [o, n] of [[{ code: 'ALREADY_RUNNING' }, 1], [{ crawled: false }, 0], [{ code: new Error('down') }, 1]]) {
    const c = recheck(o);
    assert.equal(await recheckAfterChange(change()), 'skipped');
    assert.equal(c.verify.length, n);
    assert.deepEqual(c.saved, ['skipped']);
  }
});

test('AgentChange approvals: nothing happens when the change was not applied or the fix was not started from WordPress', async () => {
  const c = recheck({ root: null });
  assert.equal(await recheckAfterChange(change()), null);
  recheck();
  assert.equal(await recheckAfterChange(change({ status: 'failed' })), null);
  assert.equal(await recheckAfterAuthorFix({ projectId: P, taskId: 't', pageUrl: 'x', pageStatus: 'failed' }), null);
  assert.equal(c.verify.length, 0);
});

test('author & schema fixes: a dashboard fix and an Undo check the page again too, so the count follows', async () => {
  for (const pageStatus of ['applied_verified', 'rolled_back']) {
    const c = recheck({ root: null });
    await recheckAfterAuthorFix({ projectId: P, taskId: 't', pageUrl: 'https://shop.example/a', pageStatus });
    assert.equal(c.verify.length, 1, pageStatus);
    assert.equal(c.save?.length ?? 0, 0, 'no WordPress chat to note it on');
  }
});
