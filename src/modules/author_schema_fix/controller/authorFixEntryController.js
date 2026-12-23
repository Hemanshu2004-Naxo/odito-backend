/**
 * Entry points of the Author & Schema Auto-Fix from the On-Page list:
 *
 *   GET  /api/wordpress/author-fix-eligibility?projectId=     who fixes each of the seven issues, per page (read-only)
 *   POST /api/projects/:projectId/agent/author-fix            "Fix with AI": { issueCode, pageUrls? } -> the fix tasks
 *                                                             and an AI Agent chat about them -> { runId }
 *
 * The handoff re-checks eligibility on the server: only pages in v1 scope on a site with a new enough Bridge are handed
 * to the agent, whatever the client sends. The agent previews and explains; the owner approves and applies in the
 * fix card (existing /tasks/:taskId/author-schema-fix routes).
 */
import { getAuthorFixEligibility, AUTHOR_FIX_ISSUE_CODES } from '../service/eligibility.js';
import { ensureFixTask } from '../service/fixTasks.js';

const ISSUE_LABELS = Object.freeze({
  invalid_schema_type: 'schema type', article_schema: 'Article schema', author_name_bio: 'author name and bio',
  person_schema_linked: 'author expertise in the schema', author_photo: 'author photo', multiple_h1_tags: 'multiple H1 headings',
  heading_hierarchy_skipped: 'skipped heading levels',
});
/** Pages handed to one chat: the agent works page by page and asks before the next one. */
export const MAX_HANDOFF_PAGES = 10;

const pathOf = (url) => { try { const u = new URL(url); return decodeURIComponent(u.pathname) || '/'; } catch { return url; } };
const norm = (u) => String(u || '').trim().replace(/[?#].*$/, '').replace(/\/+$/, '').toLowerCase();

/** The first chat message, written as the owner's request (page paths only, never page text). */
export function buildAuthorFixMessage(issueCode, pages, totalPages) {
  const label = ISSUE_LABELS[issueCode] || issueCode;
  const list = pages.map((p) => `• ${pathOf(p.url) === '/' ? 'the home page' : pathOf(p.url)}`).join('\n');
  const more = totalPages > pages.length ? `\n(${totalPages - pages.length} more pages have this issue; we can do them after these.)` : '';
  return [
    `Please fix the ${label} issue on ${pages.length === 1 ? 'this page' : `these ${pages.length} pages`} with the Author & Schema fix:`,
    `${list}${more}`,
    'Start with the first page only. Preview the fix and explain the plan in plain words: what will change, the heading outline, the schema changes, and anything you need from me, such as the author\'s real name, photo or bio (I can fill in the author profile form in the fix card).',
    'Don\'t change anything yet: I will approve and apply it myself in the fix card. Then tell me how many pages are left and ask before the next one.',
  ].join('\n\n');
}

const fail = (res, status, code, message) => res.status(status).json({ success: false, code, message });

export async function getAuthorFixEligibilityHandler(req, res) {
  try {
    const data = await getAuthorFixEligibility(req.projectId);
    return res.status(200).json({ success: true, data });
  } catch (error) {
    console.error(`[AUTHOR-FIX] eligibility failed | projectId=${req.projectId}: ${error?.message}`);
    return fail(res, 500, 'ELIGIBILITY_FAILED', 'Odito could not check which author & schema issues it can fix. Try again in a moment.');
  }
}

export class AuthorFixHandoffError extends Error {
  constructor(status, code, message) { super(message); this.name = 'AuthorFixHandoffError'; this.status = status; this.code = code; }
}

/**
 * The handoff itself, shared by the dashboard route below and the WordPress plugin's "Fix with AI" (pluginFixService):
 * re-checks eligibility, creates the fix tasks and starts the chat. Throws AuthorFixHandoffError on a refusal; a runner
 * refusal (AgentRunError) passes through.
 * @param {{ projectId, userId: string, planId?: string|null, issueCode: string, pageUrls?: string[]|null, origin?: object|null }} input
 * @param deps (tests) { eligibility, ensureTask, getRunner }
 * @returns {Promise<{ runId: string, pages: { url: string, taskId: string }[], totalPages: number }>}
 */
export async function startAuthorFixHandoff({ projectId, userId, planId = null, issueCode, pageUrls = null, origin = null }, deps = {}) {
  if (!AUTHOR_FIX_ISSUE_CODES.includes(issueCode)) throw new AuthorFixHandoffError(400, 'INVALID_INPUT', 'issueCode must be one of the seven author & schema issues.');
  const wanted = Array.isArray(pageUrls) ? pageUrls.filter((u) => typeof u === 'string' && u.length <= 2048).slice(0, 500) : null;

  const eligibility = await (deps.eligibility || getAuthorFixEligibility)(projectId);
  const verdict = eligibility.issues?.[issueCode];
  // a chat started inside WordPress keeps the page-by-page flow: its Apply button lives in the WordPress admin
  if (verdict && issueCode === 'invalid_schema_type' && !origin) return startSchemaTypeHandoff({ projectId, userId, planId, pageUrls: wanted }, deps);
  if (!verdict) throw new AuthorFixHandoffError(404, 'ISSUE_NOT_OPEN', 'This issue is not open on any page in the latest audit.');
  if (verdict.who !== 'auto') {
    const code = verdict.who === 'update' ? 'BRIDGE_UPDATE_REQUIRED' : 'NOT_AUTO_FIXABLE';
    throw new AuthorFixHandoffError(409, code, verdict.reason || 'Odito cannot fix this issue automatically on this site.');
  }
  const wantedSet = wanted?.length ? new Set(wanted.map(norm)) : null;
  const supported = verdict.pages.filter((p) => p.supported && (!wantedSet || wantedSet.has(norm(p.url))));
  if (!supported.length) throw new AuthorFixHandoffError(409, 'NOT_AUTO_FIXABLE', 'None of these pages can be fixed automatically. Open the issue to see the steps.');

  const chosen = supported.slice(0, MAX_HANDOFF_PAGES);
  const pages = [];
  for (const p of chosen) {
    // eslint-disable-next-line no-await-in-loop
    const task = await (deps.ensureTask || ensureFixTask)({ projectId, issueCode, pageUrl: p.url, userId });
    pages.push({ url: p.url, taskId: String(task._id) });
  }
  const runner = await (deps.getRunner || (async () => (await import('../../agent/service/agentRunner.js')).getAgentRunner()))();
  const { runId } = await runner.startRun({
    projectId,
    userId,
    planId,
    task: { kind: 'custom', text: buildAuthorFixMessage(issueCode, chosen, supported.length) },
    authorFix: { issueCode, pages },
    ...(origin ? { origin: { ...origin, pageUrl: pages[0].url, totalPages: supported.length } } : {}),
  });
  return { runId, pages, totalPages: supported.length };
}

/**
 * Schema type issue: every affected page is checked live by the server (service/schemaTypeCheck.js) and the chat shows
 * the table with the owner's choices. The check is read-only, so it runs whatever state the plugin is in.
 */
async function startSchemaTypeHandoff({ projectId, userId, planId, pageUrls }, deps) {
  const { startCheck } = deps.schemaTypes || await import('../service/schemaTypeCheck.js');
  const { check, run } = await startCheck({ projectId, userId, pageUrls });
  const runner = await (deps.getRunner || (async () => (await import('../../agent/service/agentRunner.js')).getAgentRunner()))();
  const total = check.pages.length;
  const { runId } = await runner.startRun({
    projectId, userId, planId,
    task: { kind: 'custom', text: `Check the schema type of ${total === 1 ? 'the page' : `all ${total} pages`} where it doesn't match the page, and tell me what each one needs. Don't change anything yet: I choose and approve in the table below.` },
    authorFix: { issueCode: 'invalid_schema_type', checkId: String(check._id), pages: [] },
  });
  Promise.resolve().then(run).catch((e) => console.error(`[SCHEMA-TYPE] check crashed: ${e?.message}`));
  return { runId, pages: check.pages.map((p) => ({ url: p.url })), totalPages: total };
}

/** deps (tests): { eligibility, ensureTask, getRunner } */
export function createStartAuthorFixRunHandler(deps = {}) {
  return async function startAuthorFixRunHandler(req, res) {
    try {
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const issueCode = typeof body.issueCode === 'string' ? body.issueCode : '';
      const { runId, pages, totalPages } = await startAuthorFixHandoff({
        projectId: req.projectId,
        userId: String(req.user?._id || req.user?.id),
        planId: req.user?.subscription?.plan ?? null,
        issueCode,
        pageUrls: body.pageUrls,
      }, deps);
      return res.status(202).json({ success: true, data: { runId, issueCode, pages, totalPages } });
    } catch (error) {
      if (error?.name === 'AgentRunError' || (error?.code && Number.isInteger(error?.statusCode || error?.status))) {
        return fail(res, error.statusCode || error.status || 503, error.code || 'AGENT_UNAVAILABLE', error.message);
      }
      console.error(`[AUTHOR-FIX] handoff failed | projectId=${req.projectId}: ${error?.message}`);
      return fail(res, 500, 'HANDOFF_FAILED', 'Odito could not open the AI Agent for this fix. Try again in a moment.');
    }
  };
}

export const startAuthorFixRunHandler = createStartAuthorFixRunHandler();
