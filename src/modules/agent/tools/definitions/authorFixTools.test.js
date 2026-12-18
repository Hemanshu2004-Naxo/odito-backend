import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createAuthorFixTools, summarizePlan } from './authorFixTools.js';
import { assertToolDefinition } from '../toolDefinition.js';
import { ToolRefusal } from '../refusal.js';
import { classifyTask, costPlan, selectTools, FOCUS_TOOLS } from '../../costControls.js';
import { createStartAuthorFixRunHandler, buildAuthorFixMessage } from '../../../author_schema_fix/controller/authorFixEntryController.js';

const PLAN = {
  status: 'ready',
  approval: { required: true, reasons: ['7 headings change on this page.'] },
  outline: { changes: 7 },
  issues: [
    { key: 'author_name_bio', status: 'needs_input', reasons: ['The author name "admin" is a placeholder.'], ops: [{ op: 'author_meta.request', fields: ['display_name', 'description'] }, { op: 'author_box.enable_offer' }] },
    { key: 'heading_hierarchy_skipped', status: 'approval_required', reasons: ['Skipped levels: H2 -> H4.'], ops: [{ op: 'heading.retag', from: 4, to: 3 }, { op: 'heading.retag', from: 4, to: 3 }] },
    { key: 'invalid_schema_type', status: 'auto_fix', reasons: [], ops: [{ op: 'jsonld.remove_node', node_id: 'https://x.test/p/#richSnippet', reason: 'Article is not valid for this page type.' }] },
  ],
  results: [],
  job: { kind: 'preview', state: 'done', error: null },
};

describe('author_fix tools', () => {
  test('both are valid read-only tools', () => {
    for (const def of createAuthorFixTools()) {
      const frozen = assertToolDefinition(def);
      assert.equal(frozen.kind, 'read');
    }
  });

  test('the plan summary names what the owner must give, the heading and schema changes, and approval', () => {
    const s = summarizePlan(PLAN);
    assert.equal(s.approval_required, true);
    assert.equal(s.heading_changes_total, 7);
    assert.deepEqual(s.issues[0].needs_from_owner, ['real name', 'short bio']);
    assert.equal(s.issues[0].offers_author_box, true);
    assert.equal(s.issues[1].heading_changes, 2);
    assert.equal(s.issues[2].schema_changes, 'Article is not valid for this page type.');
  });

  const fix = { issueCode: 'author_photo', pages: [{ url: 'https://x.test/a/', taskId: 't1' }, { url: 'https://x.test/b/', taskId: 't2' }] };
  const make = (over = {}) => {
    const calls = [];
    const tools = createAuthorFixTools({
      loadFix: async () => fix,
      loadTask: async (ctx, taskId) => ({ _id: taskId, projectId: ctx.projectId }),
      startPreview: async (task) => { calls.push(['preview', task._id]); return { plan: {}, run: async () => { calls.push(['run', task._id]); } }; },
      latestPlan: async (task) => { calls.push(['latest', task._id]); return PLAN; },
      previewWaitMs: 50,
      ...over,
    });
    return { preview: tools[0], status: tools[1], calls };
  };
  const ctx = { projectId: 'p1', userId: 'u1', runId: 'r1' };

  test('preview: first page by default, waits for run(), returns the summary', async () => {
    const { preview, calls } = make();
    const out = await preview.handler(ctx, {});
    assert.equal(out.page_url, 'https://x.test/a/');
    assert.equal(out.pages_in_this_fix, 2);
    // The page's plan, then every page's plan for the overview (the same plans the fix cards read).
    assert.deepEqual(calls, [['preview', 't1'], ['run', 't1'], ['latest', 't1'], ['latest', 't1'], ['latest', 't2']]);
    assert.equal(out.status, 'ready');
  });

  test('every page\'s status comes from its plan: not checked = pending, nothing to change = no_changes', async () => {
    const plans = {
      t1: { status: 'previewed', pageStatus: 'no_changes', pageStatusReason: 'Not an article page.', changeCount: 0, issues: [] },
      t2: null,
    };
    const { status } = make({ latestPlan: async (task) => plans[task._id] });
    const out = await status.handler(ctx, {});
    assert.equal(out.page_status, 'no_changes');
    assert.equal(out.page_status_reason, 'Not an article page.');
    assert.equal(out.pages, 'https://x.test/a/: no_changes | https://x.test/b/: pending');
    assert.equal(out.pages_summary, '1 no_changes, 1 pending');
    assert.equal(summarizePlan(null).page_status, 'pending');
  });

  test('a page outside this chat is refused; the model never names a task', async () => {
    const { preview } = make();
    await assert.rejects(preview.handler(ctx, { page_url: 'https://x.test/other' }), (e) => e instanceof ToolRefusal && e.code === 'PAGE_NOT_IN_THIS_FIX');
    const out = await preview.handler(ctx, { page_url: 'https://X.test/b' });
    assert.equal(out.page_url, 'https://x.test/b/');
  });

  test('a chat not opened from Fix with AI has nothing to preview', async () => {
    const { preview } = make({ loadFix: async () => null });
    await assert.rejects(preview.handler(ctx, {}), (e) => e.code === 'NOT_AN_AUTHOR_FIX_CHAT');
  });

  test('a fix-service refusal reaches the model as a refusal with its code', async () => {
    const err = Object.assign(new Error('This page is not on the connected WordPress site.'), { code: 'PAGE_NOT_ON_SITE' });
    const { preview } = make({ startPreview: async () => { throw err; } });
    await assert.rejects(preview.handler(ctx, {}), (e) => e instanceof ToolRefusal && e.code === 'PAGE_NOT_ON_SITE');
  });

  test('a slow crawl: the tool returns while the plan is still planning, with a note', async () => {
    const { preview } = make({
      startPreview: async () => ({ plan: {}, run: () => new Promise(() => {}) }),
      latestPlan: async () => ({ ...PLAN, status: 'planning', issues: [] }),
    });
    const out = await preview.handler(ctx, {});
    assert.match(out.note, /still being made/);
  });

  test('status never starts a preview', async () => {
    const { status, calls } = make();
    await status.handler(ctx, {});
    assert.deepEqual(calls.filter(([k]) => k !== 'latest'), []);
  });
});

describe('cost plan: author_fix focus', () => {
  test('only a server-set focus selects it; the owner\'s words never do', () => {
    assert.equal(classifyTask({ kind: 'custom', text: 'Please fix the author photo issue with the author fix tools' }).focus === 'author_fix', false);
    const c = classifyTask({ kind: 'custom', text: 'x', focus: 'author_fix' });
    assert.deepEqual([c.focus, c.writes], ['author_fix', false]);
    const plan = costPlan({ kind: 'custom', text: 'Please fix the author photo on this page', focus: 'author_fix' }, {});
    assert.deepEqual(plan.tools, [...FOCUS_TOOLS.author_fix]);
  });
  test('author_fix tools are never offered in other chats', () => {
    const all = [{ name: 'read_issues' }, { name: 'author_fix_preview' }, { name: 'author_fix_status' }];
    assert.deepEqual(selectTools(all, { tools: null }).map((t) => t.name), ['read_issues']);
    assert.deepEqual(selectTools(all, { tools: ['author_fix_preview', 'author_fix_status'] }).map((t) => t.name), ['author_fix_preview', 'author_fix_status']);
  });
});

describe('POST /projects/:projectId/agent/author-fix', () => {
  const res = () => { const r = { code: null, body: null, status(c) { r.code = c; return r; }, json(b) { r.body = b; return r; } }; return r; };
  const page = (url, supported = true) => ({ url, supported, builder: supported ? 'gutenberg' : 'elementor' });
  const elig = (who = 'auto', pages = [page('https://x.test/a'), page('https://x.test/b', false), page('https://x.test/c')]) => async () => ({ issues: { author_photo: { who, reason: 'Update Odito plugin to fix automatically', pages } } });
  const req = (body) => ({ projectId: 'p1', user: { _id: 'u1' }, body });

  test('hands only supported pages to the agent, with server-made tasks, and returns the run', async () => {
    let started = null;
    const h = createStartAuthorFixRunHandler({
      eligibility: elig(),
      ensureTask: async ({ pageUrl }) => ({ _id: `task:${pageUrl}` }),
      getRunner: async () => ({ startRun: async (input) => { started = input; return { runId: 'run1' }; } }),
    });
    const r = res();
    await h(req({ issueCode: 'author_photo', pageUrls: ['https://x.test/a', 'https://x.test/b'] }), r);
    assert.equal(r.code, 202);
    assert.equal(r.body.data.runId, 'run1');
    assert.deepEqual(started.authorFix, { issueCode: 'author_photo', pages: [{ url: 'https://x.test/a', taskId: 'task:https://x.test/a' }] });
    assert.match(started.task.text, /Don't change anything yet/);
  });

  test('old Bridge -> 409 BRIDGE_UPDATE_REQUIRED; unknown issue -> 400', async () => {
    const h = createStartAuthorFixRunHandler({ eligibility: elig('update'), ensureTask: async () => assert.fail(), getRunner: async () => assert.fail() });
    const r = res();
    await h(req({ issueCode: 'author_photo' }), r);
    assert.deepEqual([r.code, r.body.code], [409, 'BRIDGE_UPDATE_REQUIRED']);
    const r2 = res();
    await h(req({ issueCode: 'meta_description' }), r2);
    assert.equal(r2.code, 400);
  });

  test('the first message lists page paths and asks for one page at a time', () => {
    const text = buildAuthorFixMessage('author_photo', [{ url: 'https://x.test/' }, { url: 'https://x.test/blog/post' }], 12);
    assert.match(text, /• the home page\n• \/blog\/post/);
    assert.match(text, /10 more pages/);
    assert.match(text, /Start with the first page only/);
  });
});
