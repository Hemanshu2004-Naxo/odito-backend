/**
 * Author & Schema Auto-Fix in the AI Agent ("Fix with AI" on the On-Page list). The agent only orchestrates and
 * explains: these tools start the existing preview (fixPlanService through fixTasks.startTaskPreview) and read the
 * existing plan. Approve, apply, check again and roll back are the owner's clicks on the fix card in the chat, which
 * call the existing /tasks/:taskId/author-schema-fix routes. No tool here writes to WordPress.
 *
 * Which pages: only the pages this chat was opened for (AgentRun.authorFix, written by the server at handoff). The model
 * names a page by URL; a URL outside that list is refused. Task ids never come from the model.
 */

import { ToolRefusal } from '../refusal.js';

const S = (maxLength, extra = {}) => ({ type: 'string', maxLength, ...extra });
const obj = (properties, required = []) => ({ type: 'object', additionalProperties: false, properties, required });

const ISSUE_LABELS = Object.freeze({
  invalid_schema_type: 'Schema type doesn\'t match page', article_schema: 'Article schema', author_name_bio: 'Author name and bio',
  person_schema_linked: 'Author expertise in schema', author_photo: 'Author photo', multiple_h1_tags: 'Multiple H1 headings',
  heading_hierarchy_skipped: 'Skipped heading levels',
});
const FIELD_WORDS = Object.freeze({
  display_name: 'real name', description: 'short bio', odito_job_title: 'job title', odito_knows_about: 'topics',
  odito_same_as: 'profile links', odito_works_for_site: 'whether they work for this site', odito_avatar_id: 'photo', avatar: 'photo',
});

const norm = (u) => String(u || '').trim().replace(/[?#].*$/, '').replace(/\/+$/, '').toLowerCase();
const clip = (s, n = 300) => (typeof s === 'string' ? (s.length > n ? `${s.slice(0, n - 1)}…` : s) : null);

const refuse = (code, message) => new ToolRefusal(code, message);
/** A fix-service refusal (PAGE_NOT_ON_SITE, POST_NOT_FOUND, a job already running, a reconnect...) as the model sees it. */
const asRefusal = (error) => (typeof error?.code === 'string' && /^[A-Z][A-Z0-9_]{2,40}$/.test(error.code)
  ? refuse(error.code, String(error.message || '').slice(0, 300)) : error);

/**
 * The compact view of a plan the model explains, one level deep like every tool result. Reasons, steps, schema notes,
 * result messages and errors may quote site data (author names, headings): they are joined strings, wrapped as site text.
 */
export function summarizePlan(plan) {
  if (!plan) return { status: 'none', page_status: 'pending', page_status_reason: null, change_count: 0, issues: [], results: [] };
  const issues = (plan.issues || []).map((i) => {
    const ops = i.ops || [];
    const needs = [...new Set(ops.filter((o) => o.op === 'author_meta.request').flatMap((o) => o.fields || []).map((f) => FIELD_WORDS[f] || f))];
    return {
      issue: ISSUE_LABELS[i.key] || i.key,
      status: i.status,
      reasons: clip((i.reasons || []).slice(0, 3).join(' | '), 600),
      needs_from_owner: needs,
      manual_steps: clip(ops.filter((o) => o.op === 'manual.instruction').slice(0, 3).map((o) => o.text).join(' | '), 900),
      offers_author_box: ops.some((o) => o.op === 'author_box.enable_offer'),
      heading_changes: ops.filter((o) => ['heading.retag', 'builder.heading_level'].includes(o.op)).length,
      schema_changes: clip(ops.filter((o) => ['jsonld.set_type', 'jsonld.remove_node', 'jsonld.service_node', 'schema_evidence.update'].includes(o.op))
        .map((o) => o.reason || o.op).join(' | '), 600),
    };
  });
  return {
    status: plan.status,
    // The page's one status (fixPlanService.pageStatusOf): the same value the fix card's badge shows.
    page_status: plan.pageStatus || 'pending',
    page_status_reason: clip(plan.pageStatusReason, 300),
    change_count: plan.changeCount || 0,
    approval_required: !!plan.approval?.required,
    approval_reasons: (plan.approval?.reasons || []).slice(0, 3).map((r) => clip(r)),
    heading_changes_total: plan.outline?.changes || 0,
    issues,
    results: (plan.results || []).map((r) => ({ issue: ISSUE_LABELS[r.issueKey] || r.issueKey, status: r.status, message: clip(r.message, 300), rolled_back_automatically: !!r.autoRolledBack })),
    step: plan.job ? { kind: plan.job.kind, state: plan.job.state } : null,
    step_error: plan.job?.error ? clip(plan.job.error.message, 300) : null,
  };
}

const OUTPUT_FIELDS = ['page_url', 'issue', 'pages_in_this_fix', 'pages', 'pages_summary', 'note', 'status', 'page_status', 'page_status_reason', 'change_count', 'approval_required', 'approval_reasons', 'heading_changes_total', 'issues', 'results', 'step', 'step_error'];
const SITE_TEXT = ['page_status_reason', 'issues[].reasons', 'issues[].manual_steps', 'issues[].schema_changes', 'results[].message', 'approval_reasons[]', 'step_error'];

export function createAuthorFixTools(deps = {}) {
  const d = {
    loadFix: deps.loadFix || (async (ctx) => {
      const { default: AgentRun } = await import('../../model/AgentRun.js');
      const run = await AgentRun.findById(ctx.runId, { authorFix: 1, conversationId: 1, projectId: 1 }).lean();
      if (run?.authorFix?.pages?.length) return run.authorFix;
      if (!run) return null;
      const earlier = await AgentRun.findOne({ projectId: run.projectId, conversationId: run.conversationId ?? run._id, 'authorFix.pages.0': { $exists: true } }, { authorFix: 1 }).sort({ createdAt: -1 }).lean();
      return earlier?.authorFix || null;
    }),
    loadTask: deps.loadTask || (async (ctx, taskId) => {
      const { default: Task } = await import('../../../tasks/model/Task.js');
      return Task.findOne({ _id: taskId, projectId: ctx.projectId, isDeleted: { $ne: true } });
    }),
    startPreview: deps.startPreview || (async (task, ctx) => (await import('../../../author_schema_fix/service/fixTasks.js')).startTaskPreview(task, { userId: ctx.userId })),
    latestPlan: deps.latestPlan || (async (task) => (await import('../../../author_schema_fix/service/fixPlanService.js')).latestPlan({ projectId: task.projectId, taskId: task._id })),
    previewWaitMs: deps.previewWaitMs ?? 150_000,
    loadCheckId: deps.loadCheckId || (async (ctx) => {
      const { default: AgentRun } = await import('../../model/AgentRun.js');
      return (await AgentRun.findById(ctx.runId, { authorFix: 1 }).lean())?.authorFix?.checkId || null;
    }),
    readCheck: deps.readCheck || (async (ctx, checkId) => {
      const { default: checks } = await import('../../../author_schema_fix/service/schemaTypeCheck.js');
      return checks.describeCheck(await checks.loadCheck({ checkId, projectId: ctx.projectId }));
    }),
    generateSchemas: deps.generateSchemas || (async (ctx, checkId, urls) => {
      const { default: checks } = await import('../../../author_schema_fix/service/schemaTypeCheck.js');
      return checks.startPreviews({ checkId, projectId: ctx.projectId, userId: ctx.userId, urls });
    }),
    pollMs: deps.pollMs ?? 2_000,
  };
  // Batched reads for the page overview (one query each instead of two per page). A caller that injects its own
  // per-page loadTask / latestPlan (tests) keeps the per-page path, so the injected behaviour is what runs.
  const loadTasks = deps.loadTasks || (deps.loadTask ? null : async (ctx, taskIds) => {
    const { default: Task } = await import('../../../tasks/model/Task.js');
    const tasks = await Task.find({ _id: { $in: taskIds }, projectId: ctx.projectId, isDeleted: { $ne: true } }).select('_id projectId').lean();
    return new Map(tasks.map((t) => [String(t._id), t]));
  });
  const pageStatuses = deps.pageStatuses || (deps.latestPlan ? null : async (projectId, taskIds) => (await import('../../../author_schema_fix/service/fixPlanService.js')).latestPageStatuses({ projectId, taskIds }));

  /**
   * Every page of this fix with its status, from the same plans the fix cards read: the model counts "pages left"
   * from this, never from memory. pages: "url: status" lines; pages_summary: the counts per status.
   */
  async function overviewOf(ctx, fix) {
    const lines = [];
    const counts = {};
    const taskIds = [...new Set(fix.pages.map((p) => String(p.taskId)))];
    const taskById = loadTasks && taskIds.length ? await loadTasks(ctx, taskIds) : null;
    const found = taskById ? [...taskById.values()] : [];
    const statusById = taskById && pageStatuses ? (found.length ? await pageStatuses(found[0].projectId, found.map((t) => t._id)) : new Map()) : null;
    for (const p of fix.pages) {
      let status;
      if (statusById) {
        const task = taskById.get(String(p.taskId));
        status = task ? statusById.get(String(task._id)) || 'pending' : 'pending';
      } else {
        // eslint-disable-next-line no-await-in-loop
        const task = taskById ? (taskById.get(String(p.taskId)) ?? null) : await d.loadTask(ctx, p.taskId);
        // eslint-disable-next-line no-await-in-loop
        status = task ? (await d.latestPlan(task))?.pageStatus || 'pending' : 'pending';
      }
      counts[status] = (counts[status] || 0) + 1;
      lines.push(`${p.url}: ${status}`);
    }
    return { pages: lines.join(' | '), pages_summary: Object.entries(counts).map(([k, n]) => `${n} ${k}`).join(', ') };
  }

  async function pageOf(ctx, pageUrl) {
    const fix = await d.loadFix(ctx);
    if (!fix?.pages?.length) throw refuse('NOT_AN_AUTHOR_FIX_CHAT', 'This chat was not opened from "Fix with AI" on an author & schema issue, so there is no fix to preview here.');
    const page = pageUrl ? fix.pages.find((p) => norm(p.url) === norm(pageUrl)) : fix.pages[0];
    if (!page) throw refuse('PAGE_NOT_IN_THIS_FIX', `Only these pages are part of this fix: ${fix.pages.map((p) => p.url).join(', ')}`);
    const task = await d.loadTask(ctx, page.taskId);
    if (!task) throw refuse('TASK_NOT_FOUND', 'The fix task for this page no longer exists. Open the issue again from the On-Page list.');
    return { fix, page, task };
  }

  const preview = {
    name: 'author_fix_preview',
    description: 'Starts the Author & Schema fix preview for one page of this chat: Odito uses the page data it already has (it crawls only a page it has never crawled), reads its WordPress facts and plans the exact changes (heading levels, schema, author fields). It waits for the plan (about a minute) and returns a short summary to explain. It never changes the site: the owner approves and applies in the fix card. page_status is the page\'s one status, the same the fix card shows: ready = concrete changes wait for approval; no_changes = nothing to change (say so, never "ready to apply"); needs_input = the owner must add author details first; manual = only a manual step in WordPress or the theme fixes it (give the steps; Odito changes nothing). pages lists every page of this fix with its status: count the pages left (pending) from it. Pass page_url, or leave it out for the first page.',
    kind: 'read',
    risk: 'low',
    requires: ['wordpress'],
    inputSchema: obj({ page_url: S(2048, { description: 'One of the pages this chat is about' }) }),
    outputFields: OUTPUT_FIELDS,
    siteTextFields: SITE_TEXT,
    maxResultChars: 8000,
    async handler(ctx, input) {
      const { fix, page, task } = await pageOf(ctx, input.page_url);
      let run;
      try { ({ run } = await d.startPreview(task, ctx)); } catch (error) { throw asRefusal(error); }
      let timedOut = false;
      await Promise.race([
        Promise.resolve().then(run),
        new Promise((resolve) => { setTimeout(() => { timedOut = true; resolve(); }, d.previewWaitMs).unref?.(); }),
      ]);
      const plan = summarizePlan(await d.latestPlan(task));
      const note = timedOut && plan.status === 'planning' ? 'The plan is still being made. The fix card shows it when it is ready.' : null;
      return { page_url: page.url, issue: ISSUE_LABELS[fix.issueCode] || fix.issueCode, pages_in_this_fix: fix.pages.length, ...(await overviewOf(ctx, fix)), note, ...plan };
    },
  };

  const status = {
    name: 'author_fix_status',
    description: 'Reads where the Author & Schema fix of one page of this chat stands: the newest plan, what the owner approved and applied (apply confirms each change by reading the live page back; no crawl runs afterwards) and any rollback. Use it when the owner says they approved, saved the author profile or rolled back. It never changes anything and never starts a crawl. page_status and pages mean the same as in author_fix_preview.',
    kind: 'read',
    risk: 'low',
    requires: ['wordpress'],
    inputSchema: obj({ page_url: S(2048, { description: 'One of the pages this chat is about' }) }),
    outputFields: OUTPUT_FIELDS,
    siteTextFields: SITE_TEXT,
    maxResultChars: 8000,
    async handler(ctx, input) {
      const { fix, page, task } = await pageOf(ctx, input.page_url);
      return { page_url: page.url, issue: ISSUE_LABELS[fix.issueCode] || fix.issueCode, pages_in_this_fix: fix.pages.length, ...(await overviewOf(ctx, fix)), note: null, ...summarizePlan(await d.latestPlan(task)) };
    },
  };

  const waitWhile = async (ctx, checkId, busy) => {
    const until = Date.now() + d.previewWaitMs;
    for (;;) {
      const view = await d.readCheck(ctx, checkId); // eslint-disable-line no-await-in-loop
      if (!busy(view.job) || Date.now() >= until) return view;
      await new Promise((r) => { setTimeout(r, d.pollMs).unref?.(); }); // eslint-disable-line no-await-in-loop
    }
  };
  /** The check this chat was opened with (always of the chat's own project), once its pages are read. */
  async function checkOfChat(ctx) {
    const checkId = await d.loadCheckId(ctx);
    if (!checkId) throw refuse('NOT_A_SCHEMA_TYPE_CHAT', 'This chat has no schema type check. Open it with "Fix with AI" on the issue "Schema type doesn\'t match page".');
    try { return { checkId, view: await waitWhile(ctx, checkId, (job) => job.kind === 'check' && job.running) }; } catch (error) { throw asRefusal(error); }
  }

  const schemaCheck = {
    name: 'author_fix_schema_check',
    description: 'Reads the schema type check of this chat: each checked page, what it is, the type it has and needs, and its state (ready to generate, correct, needs review, fixed, failed...). It waits for the check and changes nothing. The owner sees the full table with buttons (generate, edit, apply, undo) under your answer: never repeat it or list every page. Odito can generate and apply the right schema, Service schema included: never say it cannot help with a page, and never tell the owner to change schema in Rank Math, Yoast or WordPress themselves unless a page is "ready schema to copy". Talk only about these pages and their schema; suggest no other fixes. At most 3 short sentences: how many pages were checked, how many need a change and which kinds, and what needs the owner (review, an answer, a plugin step, or site_message). Never write schema code. Never say search engines penalise this.',
    kind: 'read',
    risk: 'low',
    requires: [],
    inputSchema: obj({}),
    outputFields: ['pages', 'summary', 'still_checking', 'site_ready', 'site_message'],
    siteTextFields: [],
    maxResultChars: 12000,
    async handler(ctx) {
      const { view } = await checkOfChat(ctx);
      const VERDICTS = { fix: 'ready to generate', correct: 'already correct', manual: 'ready schema to copy', needs_review: 'needs review by the owner first', needs_answer: 'needs the owner\'s answer in the card' };
      const OUTCOMES = { ready: 'generated, waits for the owner\'s approval', changed: 'changed since the approval, waits for a new one', draft: 'generated; a plugin step is needed before it can be applied', fixed: 'fixed', undone: 'undone', failed: 'failed' };
      const stateOf = (p) => OUTCOMES[p.outcome] || (p.state === 'failed' ? 'could not be read' : VERDICTS[p.check?.verdict] || 'being checked');
      const counts = {};
      const lines = view.pages.filter((p) => !p.blocked).flatMap((p) => {
        const s = stateOf(p);
        counts[s] = (counts[s] || 0) + 1;
        const c = p.check;
        if (c?.verdict === 'correct' && !p.outcome) return []; // counted in the summary
        return `${p.url}: ${s}${c ? `; ${c.label}; has ${c.currentTypes.join(' + ') || 'none'}; needs ${c.recommended.join(' + ')}; ${c.confidence} confidence${c.note ? `; ${c.note}` : ''}` : ''}${p.fixError ? `; ${p.fixError.message}` : ''}`;
      });
      return {
        pages: clip(lines.join(' | '), 9000), summary: `${view.pages.length} pages: ${[...Object.entries(counts).map(([k, n]) => `${n} ${k}`), ...(view.problem ? [`${view.problem.pages} not checked. ${view.problem.message} The card has a "Try again" button.`] : [])].join(', ')}`,
        still_checking: view.job.running, site_ready: view.site.ready, site_message: view.site.message || view.update?.message || null,
      };
    },
  };

  const generateService = {
    name: 'generate_service_schema',
    description: 'Generates the Service schema (the WebPage plus one linked Service, without the wrong Article) for the service pages of this chat, when the owner asks for it: all ready service pages at once, or only page_urls when the owner named pages. Also works with an old or disconnected plugin. It uses only facts of each live page and shows before/after in the card under your answer. Nothing is applied: the owner reviews, edits and approves there. Never write or repeat schema code yourself. At most 3 short sentences: how many were generated, which were not and why, and the owner\'s next step (review and apply in the card, answer a question, or the plugin step in site_message). Suggest no other fixes.',
    kind: 'read',
    risk: 'low',
    requires: [],
    inputSchema: obj({ page_urls: { type: 'array', maxItems: 50, items: S(2048), description: 'Only when the owner named pages' } }),
    outputFields: ['generated', 'not_generated', 'needs_owner', 'still_working', 'site_ready', 'site_message'],
    siteTextFields: ['not_generated'],
    maxResultChars: 8000,
    async handler(ctx, input) {
      const { checkId, view } = await checkOfChat(ctx);
      const named = input.page_urls?.length ? new Set(input.page_urls.map(norm)) : null;
      const services = view.pages.filter((p) => p.check?.recommended?.includes('Service') && (!named || named.has(norm(p.url))));
      if (named && services.length < named.size) throw refuse('PAGE_NOT_IN_THIS_FIX', 'Some of these pages are not service pages of this check. The card lists every page and what it is.');
      // pages that need review or an answer are the owner's click in the card, never the model's
      const todo = services.filter((p) => p.check.verdict === 'fix' && !['fixed', 'ready', 'draft', 'changed'].includes(p.outcome));
      const asks = services.filter((p) => ['needs_review', 'needs_answer'].includes(p.check.verdict) && !p.outcome);
      let after = view;
      if (todo.length) {
        try {
          const { run } = await d.generateSchemas(ctx, checkId, todo.map((p) => p.url));
          Promise.resolve().then(run).catch(() => {}); // run() stores every failure on its page
          after = await waitWhile(ctx, checkId, (job) => job.kind === 'preview' && job.running);
        } catch (error) { throw asRefusal(error); }
      }
      const now = new Map(after.pages.map((p) => [p.url, p]));
      const rows = services.map((p) => now.get(p.url) || p);
      const done = rows.filter((p) => ['ready', 'draft', 'changed'].includes(p.outcome));
      const failed = rows.filter((p) => p.fixError && !done.includes(p));
      const waiting = rows.filter((p) => p.needsUpdate && p.outcome === 'draft').length;
      return {
        generated: clip(`${done.length} of ${rows.length} service pages: ${done.map((p) => p.url).join(', ')}`, 4000),
        not_generated: clip(failed.map((p) => `${p.url}: ${p.fixError.message}`).join(' | '), 2000) || null,
        needs_owner: clip(asks.map((p) => `${p.url}: ${p.check.verdict === 'needs_review' ? 'needs review' : 'needs an answer in the card'}`).join(' | '), 1000) || null,
        still_working: after.job.running, site_ready: after.site.ready && !waiting, site_message: after.site.message || after.update?.message || null,
      };
    },
  };

  return [preview, status, schemaCheck, generateService];
}

export default createAuthorFixTools;
