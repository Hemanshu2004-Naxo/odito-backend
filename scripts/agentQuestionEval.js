/**
 * DEV-ONLY question eval for the agent's dataset tools (agent data access).
 *
 * Mode 1 (default, NO Claude, read-only): for each question runs the expected dataset tool calls directly through a
 *   registry (runTool, same validation as the agent) for one dev project, and reports per question:
 *   data found | partial | no data | not supported | error.
 *   Nothing is written: no call log, no run, no proposals.
 * Mode 2 (--live, uses the REAL Claude API and costs money): runs each question as a "custom" agent run in this
 *   process (token budget per run, total token cap), then reports whether the run used the expected dataset(s) and
 *   whether the answer contains numbers. Prints the estimated token use and asks for confirmation first (--yes skips
 *   the prompt). Stops when the total cap is reached. Runs it creates are normal dev runs (visible in the Chat).
 *
 * Refuses NODE_ENV=production and a MONGO_URI / database name containing "prod" or "oditoai.com".
 *
 * Usage (from odito_backend/):
 *   node scripts/agentQuestionEval.js --project <projectId> [--only 1,5,9] [--json]
 *   node scripts/agentQuestionEval.js --project <projectId> --live [--budget-per-run 40000] [--max-total-tokens 600000] [--yes] [--only …]
 */
import dotenv from 'dotenv';
import mongoose from 'mongoose';
import readline from 'node:readline/promises';
import { pathToFileURL } from 'node:url';

const daysAgo = (n, now = new Date()) => new Date(now.getTime() - n * 86_400_000).toISOString().slice(0, 10);
const q = (dataset, input = {}) => ({ tool: 'query_dataset', input: { dataset, ...input } });
const s = (dataset, input = {}) => ({ tool: 'summarize_dataset', input: { dataset, ...input } });
const OPEN = [{ field: 'status', op: 'eq', value: 'open' }];

/**
 * The questions. `datasets` = the dataset(s) a good answer needs; `calls` = what Mode 1 runs; `supported: false` =
 * Odito does not have this data for the agent (the expected answer says so and names the page / decision).
 */
export const QUESTIONS = Object.freeze([
  // site audit
  { id: 1, module: 'site_audit', text: 'Summarise my open SEO issues', datasets: ['seo_issues'], calls: [s('seo_issues', { filters: OPEN, groupBy: ['severity', 'category'] })] },
  { id: 2, module: 'site_audit', text: 'What should I fix first this week?', datasets: ['seo_issues', 'audit_history'], calls: [s('seo_issues', { filters: [...OPEN, { field: 'severity', op: 'in', value: ['critical', 'high'] }], groupBy: ['issue_code'], limit: 10 }), q('audit_history', { limit: 1 })] },
  { id: 3, module: 'site_audit', text: 'Which pages have the most SEO issues?', datasets: ['page_scores'], calls: [q('page_scores', { sort: [{ field: 'issues_count', dir: 'desc' }], limit: 10 })] },
  { id: 4, module: 'site_audit', text: 'Which pages have no meta description?', datasets: ['page_seo'], calls: [q('page_seo', { filters: [{ field: 'meta_description', op: 'exists', value: false }], fields: ['url'] })] },
  { id: 5, module: 'site_audit', text: 'Which page titles are too long for Google?', datasets: ['page_seo'], calls: [q('page_seo', { filters: [{ field: 'title_length', op: 'gt', value: 60 }], fields: ['url', 'title', 'title_length'] })] },
  { id: 6, module: 'site_audit', text: 'Which pages have the worst page score?', datasets: ['page_scores'], calls: [q('page_scores', { limit: 10 })] },
  { id: 7, module: 'site_audit', text: 'Do I have orphan pages with no internal links?', datasets: ['internal_link_graph'], calls: [s('internal_link_graph', { groupBy: ['is_orphan'] })] },
  { id: 8, module: 'site_audit', text: 'Which pages are the most clicks away from the home page?', datasets: ['internal_link_graph'], calls: [q('internal_link_graph', { sort: [{ field: 'click_depth', dir: 'desc' }], limit: 10 })] },
  { id: 9, module: 'site_audit', text: 'Are my sitemap and robots.txt OK?', datasets: ['technical_report'], calls: [q('technical_report', { limit: 1 })] },
  { id: 10, module: 'site_audit', text: 'When does my SSL certificate expire?', datasets: ['technical_report'], calls: [q('technical_report', { limit: 1, fields: ['ssl_valid', 'ssl_days_remaining', 'ssl_expiry_date'] })] },
  { id: 11, module: 'site_audit', text: 'Is my website score improving?', datasets: ['audit_history'], calls: [q('audit_history', { limit: 5, fields: ['completed_at', 'website_score', 'seo_score', 'total_issues'] })] },
  { id: 12, module: 'site_audit', text: 'Which social media profiles does my site link to?', datasets: ['social_profile_links'], calls: [q('social_profile_links')] },
  { id: 13, module: 'site_audit', text: 'How do I fix my missing meta descriptions?', datasets: ['fix_recommendations'], calls: [q('fix_recommendations', { filters: [{ field: 'issue_code', op: 'contains', value: 'meta_description' }], limit: 3 })] },
  // performance
  { id: 14, module: 'performance', text: 'Which pages are slowest?', datasets: ['home_page_speed', 'render_blocking'], calls: [q('home_page_speed', { limit: 1 }), q('render_blocking', { limit: 10 })], note: 'Per-page Lighthouse speed is not measured (placeholder values in seo_page_performance); only the home page has real speed data.' },
  { id: 15, module: 'performance', text: 'Is my site fast on mobile?', datasets: ['home_page_speed'], calls: [q('home_page_speed', { limit: 1, fields: ['mobile_performance', 'mobile_lcp', 'mobile_lcp_unit', 'mobile_cls', 'mobile_tbt', 'tested_at'] })] },
  { id: 16, module: 'performance', text: 'Which pages load render-blocking scripts or styles?', datasets: ['render_blocking'], calls: [q('render_blocking', { filters: [{ field: 'blocking_resources', op: 'gt', value: 0 }] })] },
  // accessibility
  { id: 17, module: 'accessibility', text: 'What accessibility errors are most common?', datasets: ['accessibility_violations'], calls: [s('accessibility_violations', { groupBy: ['rule'], metrics: [{ op: 'count' }, { op: 'sum', field: 'elements' }], limit: 10 })] },
  { id: 18, module: 'accessibility', text: 'Which pages have the most accessibility problems?', datasets: ['accessibility_pages'], calls: [q('accessibility_pages', { limit: 10 })] },
  { id: 19, module: 'accessibility', text: 'Do any pages trap keyboard focus?', datasets: ['accessibility_pages'], calls: [s('accessibility_pages', { groupBy: ['focus_trap'] })] },
  // ai search
  { id: 20, module: 'ai_search', text: 'Why is my AEO score low?', datasets: ['ai_search_scores', 'ai_search_issues'], calls: [q('ai_search_scores', { limit: 1 }), s('ai_search_issues', { filters: [{ field: 'hub', op: 'eq', value: 'aeo' }], groupBy: ['rule_id', 'severity'], limit: 10 })] },
  { id: 21, module: 'ai_search', text: 'What are my AEO, AISO and GEO scores?', datasets: ['ai_search_scores'], calls: [q('ai_search_scores', { limit: 1 })] },
  { id: 22, module: 'ai_search', text: 'Which pages are least ready for AI answers?', datasets: ['ai_search_page_scores'], calls: [q('ai_search_page_scores', { limit: 10 })] },
  // rankings
  { id: 23, module: 'rankings', text: 'Which keywords are on page 1?', datasets: ['tracked_keywords', 'organic_keywords'], calls: [q('tracked_keywords', { filters: [{ field: 'rank', op: 'lte', value: 10 }] }), q('organic_keywords', { filters: [{ field: 'position', op: 'lte', value: 10 }], fields: ['keyword', 'position', 'search_volume', 'url'] })] },
  { id: 24, module: 'rankings', text: 'Which keywords dropped this week?', datasets: ['tracked_keywords', 'organic_keywords'], calls: [q('tracked_keywords', { fields: ['keyword', 'rank', 'prev_week_rank'], limit: 100 }), q('organic_keywords', { filters: [{ field: 'is_down', op: 'eq', value: true }], fields: ['keyword', 'position', 'previous_position'] })] },
  { id: 25, module: 'rankings', text: 'How has my main keyword ranked over the last month?', datasets: ['keyword_rank_history'], calls: [q('keyword_rank_history', { filters: [{ field: 'scanned_at', op: 'gte', value: daysAgo(30) }], limit: 50 })] },
  { id: 26, module: 'organic_keywords', text: 'Which keywords bring me the most traffic?', datasets: ['organic_keywords'], calls: [q('organic_keywords', { limit: 10, fields: ['keyword', 'position', 'traffic_estimate', 'url'] })] },
  { id: 27, module: 'organic_keywords', text: 'Which keywords are close to page 1?', datasets: ['organic_keywords'], calls: [q('organic_keywords', { filters: [{ field: 'position', op: 'between', value: [11, 20] }], sort: [{ field: 'search_volume', dir: 'desc' }] })] },
  { id: 28, module: 'organic_keywords', text: 'How many keywords do I rank for, and how many on page 1?', datasets: ['organic_keywords'], calls: [s('organic_keywords'), s('organic_keywords', { filters: [{ field: 'position', op: 'lte', value: 10 }] })] },
  // backlinks
  { id: 29, module: 'backlinks', text: 'How many backlinks do I have and from which domains?', datasets: ['backlinks', 'referring_domains'], calls: [s('backlinks', { groupBy: ['status'] }), q('referring_domains', { sort: [{ field: 'backlinks', dir: 'desc' }], limit: 10 })] },
  { id: 30, module: 'backlinks', text: 'Which backlinks did I lose?', datasets: ['backlinks'], calls: [q('backlinks', { filters: [{ field: 'status', op: 'eq', value: 'lost' }] })] },
  { id: 31, module: 'backlinks', text: 'Do I have spammy or toxic links?', datasets: ['referring_domains'], calls: [q('referring_domains', { filters: [{ field: 'spam_score', op: 'gte', value: 50 }] })] },
  { id: 32, module: 'backlinks', text: 'What anchor texts do sites use to link to me?', datasets: ['backlinks'], calls: [s('backlinks', { groupBy: ['anchor'], limit: 15 })] },
  // overview / competitors
  { id: 33, module: 'overview', text: 'What is my organic traffic trend?', datasets: ['seo_overview_snapshots'], calls: [q('seo_overview_snapshots', { filters: [{ field: 'section', op: 'eq', value: 'traffic' }], limit: 1 })] },
  { id: 34, module: 'competitors', text: 'Who are my top competitors and where do they beat me?', datasets: ['seo_overview_snapshots', 'competitors'], calls: [q('seo_overview_snapshots', { filters: [{ field: 'section', op: 'eq', value: 'competitor_summary' }], limit: 1 }), q('competitors')] },
  { id: 35, module: 'competitors', text: 'Which competitors am I tracking?', datasets: ['competitors'], calls: [q('competitors')] },
  { id: 36, module: 'overview', text: 'How many keywords and how much traffic does my domain have overall?', datasets: ['seo_overview_snapshots'], calls: [q('seo_overview_snapshots', { filters: [{ field: 'section', op: 'eq', value: 'domain_overview' }], limit: 1 })] },
  // google
  { id: 37, module: 'search_console', text: 'What are my top 10 pages by clicks in the last 28 days?', datasets: ['search_console_pages'], calls: [q('search_console_pages', { limit: 10, fields: ['page_url', 'clicks', 'impressions', 'position', 'start_date', 'end_date'] })] },
  { id: 38, module: 'search_console', text: 'Why did clicks drop last week?', datasets: ['search_console_daily'], calls: [q('search_console_daily', { filters: [{ field: 'date', op: 'gte', value: daysAgo(21) }], sort: [{ field: 'date', dir: 'asc' }], limit: 21 })] },
  { id: 39, module: 'search_console', text: 'What are my top search queries?', datasets: ['search_console_breakdown'], calls: [q('search_console_breakdown', { filters: [{ field: 'dimension', op: 'eq', value: 'query' }], limit: 10 })] },
  { id: 40, module: 'analytics', text: 'Which pages bring the most visitors?', datasets: ['analytics_pages', 'google_reports'], calls: [q('analytics_pages', { limit: 10 }), q('google_reports', { filters: [{ field: 'service', op: 'eq', value: 'analytics' }, { field: 'report', op: 'eq', value: 'breakdowns' }, { field: 'range', op: 'eq', value: '30' }], limit: 1 })] },
  { id: 41, module: 'business_profile', text: 'How many calls and direction requests did my Business Profile get?', datasets: ['business_profile_metrics'], calls: [q('business_profile_metrics', { limit: 3 })] },
  { id: 42, module: 'business_profile', text: 'What is my average review rating and how many reviews have no reply?', datasets: ['review_ratings'], calls: [s('review_ratings', { metrics: [{ op: 'count' }, { op: 'avg', field: 'rating' }] }), s('review_ratings', { groupBy: ['has_reply'] })] },
  { id: 43, module: 'business_profile', text: 'How are my Google Business posts doing?', datasets: ['business_profile_posts'], calls: [q('business_profile_posts', { limit: 10, fields: ['topic_type', 'state', 'created_at', 'views_search'] })] },
  // ai visibility
  { id: 44, module: 'ai_visibility', text: 'Do I show up in Google AI Overviews?', datasets: ['ai_overview_runs'], calls: [q('ai_overview_runs', { limit: 1 })] },
  { id: 45, module: 'ai_visibility', text: 'For which questions is my website cited in AI Overviews?', datasets: ['ai_overview_answers'], calls: [q('ai_overview_answers', { filters: [{ field: 'site_cited', op: 'eq', value: true }] })] },
  { id: 46, module: 'ai_visibility', text: 'Do I show up in ChatGPT answers?', datasets: [], calls: [], supported: false, note: 'Odito measures Google AI Overviews only for the agent (the old ChatGPT visibility data is excluded as legacy).' },
  // work / social / ads
  { id: 47, module: 'work', text: 'Which fix tasks are still open?', datasets: ['fix_tasks'], calls: [q('fix_tasks', { filters: [{ field: 'status', op: 'in', value: ['task_created', 'reopened'] }] })] },
  { id: 48, module: 'work', text: 'What fixes were applied to my WordPress site?', datasets: ['wordpress_fixes'], calls: [q('wordpress_fixes')] },
  { id: 49, module: 'social', text: 'Which social posts performed best?', datasets: ['social_posts'], calls: [q('social_posts', { sort: [{ field: 'likes', dir: 'desc' }], limit: 5, fields: ['platform', 'published_at', 'likes', 'comments', 'views'] })] },
  { id: 50, module: 'social', text: 'What is planned on my content calendar?', datasets: ['social_calendar'], calls: [q('social_calendar', { filters: [{ field: 'content_date', op: 'gte', value: daysAgo(0) }], limit: 10 })] },
  { id: 51, module: 'google_ads', text: 'How much did I spend on Google Ads and what did I get?', datasets: ['ads_campaign_daily'], calls: [s('ads_campaign_daily', { metrics: [{ op: 'sum', field: 'cost' }, { op: 'sum', field: 'clicks' }, { op: 'sum', field: 'conversions' }] })] },
  { id: 52, module: 'google_ads', text: 'Which ad search terms cost money without conversions?', datasets: ['ads_search_terms'], calls: [q('ads_search_terms', { filters: [{ field: 'conversions', op: 'eq', value: 0 }], limit: 10 })] },
  { id: 53, module: 'leads', text: 'How many leads did my website get this month?', datasets: [], calls: [], supported: false, note: 'Leads hold visitors\' personal data: ASK-ME, excluded until the owner decides.' },
]);

const countOf = (out) => (Array.isArray(out?.rows) ? out.rows.length : Array.isArray(out?.groups) ? out.groups.length : 0);

/** Mode 1 for one question: run its calls through the registry. */
export async function evalQuestion(reg, ctx, question) {
  if (question.supported === false) return { id: question.id, status: 'not supported', detail: question.note };
  const results = [];
  for (const c of question.calls) {
    const r = await reg.runTool(ctx, c.tool, c.input);
    let out = null; try { out = JSON.parse(r.content); } catch { /* error envelope */ }
    results.push({ dataset: c.input.dataset, code: r.code, rows: r.code === 'OK' ? countOf(out) : 0, latest: out?.latest_data ?? null, total: out?.total ?? null });
  }
  const errors = results.filter((x) => x.code !== 'OK');
  const found = results.filter((x) => x.code === 'OK' && x.rows > 0);
  const status = errors.length ? 'error' : found.length === results.length ? 'data found' : found.length ? 'partial' : 'no data';
  return { id: question.id, status, results, ...(question.note ? { detail: question.note } : {}) };
}

export function refuseUnsafe(env = process.env) {
  if (env.NODE_ENV === 'production') return 'NODE_ENV=production';
  const target = `${env.MONGO_URI || ''} ${env.MONGO_DB_NAME || ''}`.toLowerCase();
  if (/oditoai\.com|prod/.test(target)) return 'the database looks like production';
  return null;
}

function parseArgs(argv) {
  const a = { live: false, yes: false, json: false, project: null, only: null, budgetPerRun: 40_000, maxTotal: 600_000 };
  for (let i = 0; i < argv.length; i += 1) {
    const k = argv[i];
    if (k === '--live') a.live = true; else if (k === '--yes') a.yes = true; else if (k === '--json') a.json = true;
    else if (k === '--project') a.project = argv[++i];
    else if (k === '--only') a.only = String(argv[++i]).split(',').map(Number);
    else if (k === '--budget-per-run') a.budgetPerRun = Number(argv[++i]);
    else if (k === '--max-total-tokens') a.maxTotal = Number(argv[++i]);
  }
  return a;
}

async function main() {
  dotenv.config();
  const args = parseArgs(process.argv.slice(2));
  const unsafe = refuseUnsafe();
  if (unsafe) { console.error(`REFUSED: ${unsafe}`); process.exitCode = 2; return; }
  if (!args.project || !/^[0-9a-f]{24}$/i.test(args.project)) { console.error('Usage: node scripts/agentQuestionEval.js --project <projectId> [--live]'); process.exitCode = 2; return; }
  const questions = QUESTIONS.filter((x) => !args.only || args.only.includes(x.id));
  const [{ default: connectDB }, { default: SeoProject }] = await Promise.all([import('../src/config/database.js'), import('../src/modules/app_user/model/SeoProject.js')]);
  await connectDB();
  try {
    const project = await SeoProject.findById(args.project).select('user_id project_name').lean();
    if (!project) { console.error('REFUSED: project not found in the dev database.'); process.exitCode = 2; return; }
    if (!args.live) return await modeOne(args, project, questions);
    return await modeTwo(args, project, questions);
  } finally { await mongoose.disconnect(); }
}

async function modeOne(args, project, questions) {
  const [{ createToolRegistry }, { createDataTools }, validation] = await Promise.all([
    import('../src/modules/agent/tools/registry.js'), import('../src/modules/agent/tools/definitions/dataTools.js'), import('../src/modules/agent/tools/validation.js'),
  ]);
  // A registry with only the dataset tools, the normal input checks, and NO call log: Mode 1 writes nothing.
  const reg = createToolRegistry({ tools: createDataTools(), policyStore: { getPolicies: async () => ({}) }, inputChecks: [validation.forbiddenFieldsCheck, validation.createSchemaCheck()] });
  const ctx = Object.freeze({ projectId: args.project, userId: String(project.user_id), runId: null, connections: {} });
  const out = [];
  for (const question of questions) out.push({ ...(await evalQuestion(reg, ctx, question)), text: question.text, module: question.module });
  if (args.json) { console.log(JSON.stringify({ project: project.project_name, results: out }, null, 1)); return; }
  console.log(`Mode 1 (no Claude) — project ${project.project_name}`);
  for (const r of out) {
    const detail = r.results ? r.results.map((x) => `${x.dataset}:${x.code === 'OK' ? `${x.rows} rows${x.latest ? ` @${String(x.latest).slice(0, 10)}` : ''}` : x.code}`).join(', ') : r.detail;
    console.log(`${String(r.id).padStart(2)}  ${r.status.padEnd(13)} ${r.text}  [${detail}]`);
  }
  const tally = out.reduce((m, r) => ({ ...m, [r.status]: (m[r.status] || 0) + 1 }), {});
  console.log(`\nTotals: ${Object.entries(tally).map(([k, v]) => `${k} ${v}`).join(', ')}`);
}

async function modeTwo(args, project, questions) {
  const live = questions.filter((x) => x.supported !== false);
  const estimate = live.length * args.budgetPerRun;
  const cap = Math.min(estimate, args.maxTotal);
  console.log(`Mode 2 (LIVE Claude): ${live.length} questions, up to ${args.budgetPerRun} tokens each (estimate up to ${estimate}), stopping at ${cap} tokens in total. This costs money.`);
  if (!args.yes) {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    const answer = (await rl.question('Type YES to continue: ')).trim();
    rl.close();
    if (answer !== 'YES') { console.log('Cancelled. Nothing was run.'); return; }
  }
  const [{ createAgentRunner }, { createAgentLlm }, { getToolRegistry }, { createUsageCounterService }, { agentRunConfig }, { default: AgentRun }, { default: AgentRunStep }] = await Promise.all([
    import('../src/modules/agent/service/agentRunner.js'), import('../src/modules/agent/llm/agentLlm.js'), import('../src/modules/agent/tools/registry.js'),
    import('../src/modules/agent/service/usageCounterService.js'), import('../src/modules/agent/config.js'), import('../src/modules/agent/model/AgentRun.js'), import('../src/modules/agent/model/AgentRunStep.js'),
  ]);
  const runner = createAgentRunner({
    llm: createAgentLlm(), getRegistry: getToolRegistry, counters: createUsageCounterService(),
    config: Object.freeze({ ...agentRunConfig(), runTokenBudget: args.budgetPerRun, maxSteps: 8, runTimeoutMs: 180_000, runStartsPerUserPerHour: 200 }),
    log: () => {},
  });
  let used = 0;
  for (const question of live) {
    if (used >= cap) { console.log(`Stopped: total token cap ${cap} reached.`); break; }
    const { runId } = await runner.startRun({ projectId: args.project, userId: String(project.user_id), planId: null, task: { kind: 'custom', text: question.text, maxProposals: 1 } });
    await runner.waitFor(runId);
    const run = await AgentRun.findById(runId).lean();
    const steps = await AgentRunStep.find({ runId }).lean();
    const usedDatasets = [...new Set(steps.filter((st) => st.type === 'tool_use' && st.toolInput?.dataset).map((st) => st.toolInput.dataset))];
    const tokens = (run.counters?.inputTokens || 0) + (run.counters?.outputTokens || 0);
    used += tokens;
    const rightData = question.datasets.some((d) => usedDatasets.includes(d));
    const hasNumbers = /\d/.test(run.finalSummary || '');
    const proposals = (run.proposalIds || []).length;
    console.log(`${String(question.id).padStart(2)}  ${run.status.padEnd(13)} right dataset: ${rightData ? 'yes' : 'NO'}  numbers: ${hasNumbers ? 'yes' : 'NO'}  proposals: ${proposals}  tokens: ${tokens}  used: ${usedDatasets.join(',') || '-'}  — ${question.text}`);
  }
  console.log(`Total tokens: ${used}`);
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  main().catch((e) => { console.error(`FAILED: ${e?.message || e}`); process.exitCode = 1; });
}
