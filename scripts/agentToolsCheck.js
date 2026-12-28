/**
 * DEV-ONLY check of the AI SEO agent's tool layer (Phase 3), against YOUR dev database and YOUR dev project's real
 * connections. In-process (no HTTP): it builds the same server-side tool context the agent will get, lists the tools
 * Claude would see (toAnthropicTools), then calls every READ tool once through runTool.
 *
 * It never calls a propose or draft tool, so it creates no AgentChange and no ReviewReplyDraft and writes nothing to
 * WordPress or Google. It does make real READ requests: WordPress/Bridge (read_page_seo), Search Console Search
 * Analytics, the live pages the breadcrumb and Organization previews look at, and ONE URL Inspection (read_index_status, which counts toward the per-project daily inspection cap and is
 * then cached 24 h), and it adds one agent_tool_calls record per call (the normal call log, kept 30 days).
 *
 * Printed per call: tool name, result code and result size in characters. Never the result content, tokens,
 * credentials or connection strings.
 *
 * Refuses to run when NODE_ENV is "production", when MONGO_URI points at an oditoai.com host, or when the project id is
 * missing or invalid.
 *
 * Environment (names only):
 *   AGENT_TOOLS_CHECK_PROJECT_ID   the dev project to check (its owner is used as the user)
 *   AGENT_TOOLS_CHECK_PAGE_URL     optional: a page URL on that project's site, for read_page_seo / read_index_status
 *                                  and the page variants of read_issues / read_search_console (skipped when absent)
 *   plus odito_backend/.env: MONGO_URI, MONGO_DB_NAME, WORDPRESS_CREDENTIAL_ENCRYPTION_KEY and the Google OAuth settings,
 *   and, only for a WordPress on localhost/a private address: WORDPRESS_ALLOW_PRIVATE_HOSTS=true
 *
 * Usage (from odito_backend/):  node scripts/agentToolsCheck.js
 */
import dotenv from 'dotenv';
import mongoose from 'mongoose';
import { pathToFileURL } from 'node:url';

/**
 * Pure safety gate, run before anything else (no connection, no request).
 * @returns {{ ok: true, projectId: string, pageUrl: string|null } | { ok: false, reason: string }}
 */
export function checkToolsCheckSafety(env = process.env) {
  if (String(env.NODE_ENV || '').toLowerCase() === 'production') return { ok: false, reason: 'NODE_ENV is production. This script is for development only.' };
  const mongo = String(env.MONGO_URI || '');
  if (/oditoai\.com/i.test(mongo)) return { ok: false, reason: 'MONGO_URI points at an oditoai.com host (production). Refusing.' };
  const projectId = env.AGENT_TOOLS_CHECK_PROJECT_ID;
  if (!projectId) return { ok: false, reason: 'Missing environment variable: AGENT_TOOLS_CHECK_PROJECT_ID' };
  if (!/^[0-9a-f]{24}$/i.test(projectId)) return { ok: false, reason: 'AGENT_TOOLS_CHECK_PROJECT_ID is not a valid id.' };
  const pageUrl = env.AGENT_TOOLS_CHECK_PAGE_URL || null;
  if (pageUrl && !/^https?:\/\//i.test(pageUrl)) return { ok: false, reason: 'AGENT_TOOLS_CHECK_PAGE_URL must be a full http(s) URL.' };
  if (pageUrl && /oditoai\.com/i.test(pageUrl)) return { ok: false, reason: 'AGENT_TOOLS_CHECK_PAGE_URL is on oditoai.com. Refusing.' };
  return { ok: true, projectId, pageUrl };
}

/**
 * Answers that are not a failure here. The author / schema tools only work inside a chat opened with "Fix with AI"; this script has no
 * chat, so they must refuse with these codes before they plan, crawl or generate anything.
 */
export const EXPECTED_REFUSALS = Object.freeze(['NOT_AVAILABLE', 'LIMIT_REACHED', 'NOT_AN_AUTHOR_FIX_CHAT', 'NOT_A_SCHEMA_TYPE_CHAT']);

/** The read-tool calls this script makes, in order. Only READ tools; a pageUrl-only call is skipped without a page URL. */
export function readToolCalls(pageUrl) {
  const calls = [
    { tool: 'read_issues', input: { limit: 5 } },
    { tool: 'read_search_console', input: { days: 7, limit: 5 } },
    { tool: 'read_reviews', input: { limit: 5 } },
    { tool: 'list_datasets', input: { module: 'site_audit' } },
    { tool: 'query_dataset', input: { dataset: 'seo_issues', filters: [{ field: 'status', op: 'eq', value: 'open' }], limit: 5 } },
    { tool: 'summarize_dataset', input: { dataset: 'seo_issues', groupBy: ['severity'] } },
    { tool: 'breadcrumb_fix_preview', input: {} },
    { tool: 'organization_fix_preview', input: {} },
    { tool: 'author_fix_schema_check', input: {} },
    { tool: 'generate_service_schema', input: {} },
  ];
  if (pageUrl) {
    calls.push(
      { tool: 'read_issues', input: { pageUrl, limit: 5 } },
      { tool: 'read_page_seo', input: { pageUrl } },
      { tool: 'read_crawled_page', input: { pageUrl } },
      { tool: 'read_search_console', input: { pageUrl, days: 28, limit: 5 } },
      { tool: 'read_index_status', input: { pageUrl } },
      { tool: 'author_fix_preview', input: { page_url: pageUrl } },
      { tool: 'author_fix_status', input: { page_url: pageUrl } },
    );
  }
  return calls;
}

async function main() {
  dotenv.config();
  const gate = checkToolsCheckSafety(process.env);
  if (!gate.ok) { console.error(`REFUSED: ${gate.reason}`); process.exitCode = 2; return; }
  const { projectId, pageUrl } = gate;

  const [{ default: connectDB }, { default: SeoProject }, { default: User }, { buildToolContext }, { getToolRegistry }] = await Promise.all([
    import('../src/config/database.js'),
    import('../src/modules/app_user/model/SeoProject.js'),
    import('../src/modules/user/model/User.js'),
    import('../src/modules/agent/tools/context.js'),
    import('../src/modules/agent/tools/registry.js'),
  ]);

  let failed = 0;
  try {
    await connectDB();
    const project = await SeoProject.findById(projectId).lean();
    if (!project) { console.error('REFUSED: project not found in the dev database.'); process.exitCode = 2; return; }
    const user = await User.findById(project.user_id).lean();
    if (!user) { console.error('REFUSED: the project owner was not found.'); process.exitCode = 2; return; }

    const ctx = await buildToolContext({ project, user, runId: new mongoose.Types.ObjectId().toString() });
    console.log(`project: ${projectId}  runId: ${ctx.runId}`);
    console.log(`connections: wordpress=${ctx.connections.wordpress.connected} bridge=${ctx.connections.wordpress.bridgeInstalled}`
      + `${ctx.connections.wordpress.bridgeVersion ? `@${ctx.connections.wordpress.bridgeVersion}` : ''}`
      + ` searchConsole=${ctx.connections.searchConsole.connected} businessProfile=${ctx.connections.businessProfile.connected}`);

    const registry = await getToolRegistry();
    const tools = await registry.toAnthropicTools(ctx);
    console.log(`tools Claude would see (${tools.length}): ${tools.map((t) => t.name).join(', ') || '(none)'}`);
    const listed = new Set(tools.map((t) => t.name));

    for (const { tool, input } of readToolCalls(pageUrl)) {
      const label = `${tool}${input.pageUrl ? ' (page)' : ''}`;
      if (!listed.has(tool)) { console.log(`${label.padEnd(28)} SKIPPED (not listed for this project)`); continue; }
      const started = Date.now();
      const result = await registry.runTool(ctx, tool, input);
      if (result.isError && !EXPECTED_REFUSALS.includes(result.code)) failed += 1;
      console.log(`${label.padEnd(28)} ${result.code.padEnd(20)} ${String(result.content.length).padStart(6)} chars  ${Date.now() - started} ms`);
    }
    if (!pageUrl) console.log('page tools skipped: set AGENT_TOOLS_CHECK_PAGE_URL to include them');
  } finally {
    await mongoose.disconnect().catch(() => {});
  }
  console.log(failed ? `DONE with ${failed} failing call(s)` : 'DONE: every listed read tool answered');
  process.exitCode = failed ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
