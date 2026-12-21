/**
 * Claude for Weekly Tasks (design §2.2 steps 8–9). Claude is used ONLY to
 *   (a) order the candidates that tie at the selection cut-off (borderline), and
 *   (b) rewrite each selected task's title / why / steps in plain words for THIS page or keyword.
 * It never adds, removes or changes a task, a target, a value or a number: (a) must return a permutation of the ids it
 * was given, (b) passes explanationGuard against the task's facts. Any failure -> deterministic order / template text.
 *
 * Facts sent to the model are numbers, paths, catalog ids and the owner's own tracked keywords. Page text read from
 * the site (titles, descriptions, review text) is never sent: it is untrusted input and the explanation does not need it.
 * One explanation call per plan, one optional ordering call, both inside the plan's token budget.
 */
import { guardExplanation, guardOrdering } from './explanationGuard.js';
import { parseJsonReply } from './weeklyLlm.js';

export const PROMPT_VERSION = 'weekly-explain-2026-11-30.1';

const pathOf = (url) => { try { return decodeURIComponent(new URL(url).pathname) || '/'; } catch { return null; } };

/** The facts one task may be described with (no site text). */
export function factsFor(task) {
  const v = task.evidence?.values || {};
  const f = { catalogId: task.catalogId, type: task.type, manualFallback: !!task.manualFallback };
  // details: Odito's own finding data for DIY-HEADINGS / DIY-SCHEMA (H1 count, skipped levels, missing business fields).
  // The logo address is read from the site's markup, so it is left out like any other site text.
  const detailsOf = (d) => (d ? Object.fromEntries(Object.entries(d).map(([code, x]) => [code, Object.fromEntries(Object.entries(x || {}).filter(([k]) => k !== 'logoUrl'))])) : null);
  const pages = (v.pages || []).map((p) => ({ path: pathOf(p.url), issue: p.issueCodes?.length ? p.issueCodes.join(', ') : (p.issueCode || null), currentLength: p.currentLength ?? null, brokenLinks: (p.brokenLinks || []).map((l) => ({ path: pathOf(l.url), status: l.statusCode ?? null })), ...(p.details ? { details: detailsOf(p.details) } : {}) }));
  if (pages.length) { f.pages = pages; f.pagePaths = pages.map((p) => p.path).filter(Boolean); }
  if (v.images) { f.images = v.images.map((i) => ({ file: pathOf(i.src), page: pathOf(i.pageUrl) })); f.pagePaths = [...new Set([...(f.pagePaths || []), ...v.images.map((i) => pathOf(i.pageUrl)), ...v.images.map((i) => pathOf(i.src))].filter(Boolean))]; }
  for (const k of ['impressions', 'clicks', 'ctr', 'position', 'expectedCtr', 'daysSinceLastPost', 'count', 'lowRated', 'windowDays', 'currentRank', 'weekAgoRank', 'drop', 'pageCount', 'missingFields']) if (v[k] !== undefined && v[k] !== null) f[k] = v[k];
  if (v.pageUrl) f.pagePaths = [...new Set([...(f.pagePaths || []), pathOf(v.pageUrl)])];
  if (v.rankingUrl) f.pagePaths = [...new Set([...(f.pagePaths || []), pathOf(v.rankingUrl)])];
  if (v.keyword) f.keywords = [v.keyword];
  if (v.linkedKeywords?.length) f.keywords = [...new Set([...(f.keywords || []), ...v.linkedKeywords.map((x) => x.keyword)])];
  return f;
}

const SYSTEM = [
  'You write short, plain-language SEO task explanations for small-business owners who are not SEO experts.',
  'You are given tasks that a rules engine already chose, with their FACTS and a TEMPLATE text. Rewrite each task\'s title, why and steps so they are specific to its pages or keyword and easy to follow.',
  'Rules: use ONLY the facts given. Do not add numbers, dates, rankings, prices, page paths or quotes that are not in the facts or template. Do not promise results. Do not mention Odito internals, rules or scores. No markdown, no links, no HTML.',
  'Keep the same meaning and the same safety steps as the template (preview, approve, undo for auto tasks; never ask the owner to give Odito passwords).',
  'Title: at most 80 characters. Why: 1–2 sentences, at most 400 characters. Steps: 2–6 short imperative steps.',
  'Answer with JSON only: {"tasks":[{"id":"<id>","title":"...","why":"...","steps":["..."]}]} with one entry per task id given.',
].join(' ');

/**
 * @param {object[]} tasks  task docs (plain) with _id, catalogId, type, evidence, explanation (template), batch
 * @returns {Promise<{ explanations: Map<string, {title,why,steps,source,promptVersion}>, usage: {calls,inputTokens,outputTokens,fallbacks} }>}
 */
export async function explainTasks(tasks, { llm, business = {}, config, budgetTokens = 20000 } = {}) {
  const usage = { calls: 0, inputTokens: 0, outputTokens: 0, fallbacks: 0 };
  const explanations = new Map();
  if (!tasks.length || !config?.llm?.enabled || !llm || !(await llm.isAvailable())) return { explanations, usage, skipped: 'LLM_OFF' };
  const items = tasks.map((t) => ({ id: String(t._id), facts: factsFor(t), template: { title: t.explanation?.title, why: t.explanation?.why, steps: t.explanation?.steps || [] } }));
  const user = JSON.stringify({ business: { name: business.name || null, city: business.city || null, industry: business.industry || null }, tasks: items });
  if (user.length / 3 > budgetTokens) return { explanations, usage, skipped: 'OVER_BUDGET' };
  const r = await llm.call({ system: SYSTEM, user, maxTokens: Math.min(config.llm.maxOutputTokens, budgetTokens), model: config.llm.model, timeoutMs: config.llm.timeoutMs });
  usage.calls += 1; usage.inputTokens += r.inputTokens || 0; usage.outputTokens += r.outputTokens || 0;
  const parsed = r.error ? null : parseJsonReply(r.text);
  const byId = new Map((Array.isArray(parsed?.tasks) ? parsed.tasks : []).filter((x) => x && typeof x.id === 'string').map((x) => [x.id, x]));
  for (const it of items) {
    const out = byId.get(it.id);
    const g = out ? guardExplanation(out, { facts: it.facts, template: it.template }) : { ok: false, reasons: ['MISSING'] };
    if (!g.ok) { usage.fallbacks += 1; continue; }
    const task = tasks.find((t) => String(t._id) === it.id);
    const b = task?.batch;
    const suffix = b?.of > 1 ? ` (${b.index} of ${b.of})` : '';
    const title = suffix && !g.value.title.endsWith(suffix) ? `${g.value.title}${suffix}` : g.value.title;
    explanations.set(it.id, { ...g.value, title, source: 'llm', promptVersion: PROMPT_VERSION });
  }
  return { explanations, usage, error: r.error || null };
}

const RANK_SYSTEM = [
  'You help order SEO tasks for a small business. You get candidate tasks with the same priority score.',
  'Order them from most to least useful for this business this week, using only the facts given.',
  'Answer with JSON only: {"order":["<id>", ...]} containing every id exactly once.',
].join(' ');

/**
 * Orders borderline candidates. Returns { order: string[] | null, usage }. `null` = keep the deterministic order.
 * @param {object[]} candidates  with a temporary string `id`
 */
export async function rankBorderline(candidates, { llm, business = {}, config, budgetTokens = 4000 } = {}) {
  const usage = { calls: 0, inputTokens: 0, outputTokens: 0, fallbacks: 0 };
  if (candidates.length < 2 || !config?.llm?.enabled || !llm || !(await llm.isAvailable())) return { order: null, usage };
  const items = candidates.map((c) => ({ id: c.id, catalogId: c.catalogId, type: c.type, impact: c.score?.impact, effort: c.score?.effort, facts: factsFor(c) }));
  const user = JSON.stringify({ business: { name: business.name || null, city: business.city || null, industry: business.industry || null }, candidates: items });
  if (user.length / 3 > budgetTokens) return { order: null, usage };
  const r = await llm.call({ system: RANK_SYSTEM, user, maxTokens: 400, model: config.llm.model, timeoutMs: config.llm.timeoutMs });
  usage.calls += 1; usage.inputTokens += r.inputTokens || 0; usage.outputTokens += r.outputTokens || 0;
  const parsed = r.error ? null : parseJsonReply(r.text);
  const ids = candidates.map((c) => c.id);
  if (!guardOrdering(parsed?.order, ids)) { usage.fallbacks += 1; return { order: null, usage, error: r.error || null }; }
  return { order: parsed.order.map(String), usage };
}

export default { explainTasks, rankBorderline, factsFor, PROMPT_VERSION };
