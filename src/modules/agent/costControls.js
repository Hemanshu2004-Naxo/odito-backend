/**
 * Agent cost controls — ONE place for what each kind of agent task may spend.
 *
 *   classifyTask(task)        -> { type: 'simple' | 'standard' | 'complex', focus, targets, writes }
 *   costPlan(task, env)       -> the run's model, thinking, max_tokens, step cap and tool list (stored on the run)
 *   precheck(plan, ctx)       -> null, or { code, summary } when a required connection is missing (no model call is made)
 *   requestThinking(plan)     -> the Messages API `thinking` / `output_config` fields for that plan's model
 *   DAILY budget              -> costControlsConfig(env).dailyBudgetUsd (DAILY_CLAUDE_BUDGET_USD, default 2)
 *
 * The classifier is deterministic (no model call): the task kind plus plain keyword rules on the request text.
 * When in doubt a task is "standard" (every tool, the default model), so a wrong guess costs more, never breaks a task.
 * Prices are in config.js (MODEL_PRICES); this file never prices anything.
 *
 * Env (all optional):
 *   AGENT_COST_CONTROLS_ENABLED=false   turn all of this off (the runner goes back to one model, every tool, global caps)
 *   AGENT_MODEL                         force ONE model for every task type (testing override; also the legacy setting)
 *   AGENT_MODEL_SIMPLE / _STANDARD / _COMPLEX   override one task type's model
 *   AGENT_THINKING=off                  no thinking on any task type
 *   DAILY_CLAUDE_BUDGET_USD             estimated agent spend per UTC day across all users (default 2); 0 = no guard
 *   DAILY_CLAUDE_BUDGET_PER_SITE_USD    the same for one site (default 0.50); 0 = no per-site guard
 *   AGENT_ALT_TEXT_VISION=true          alt-text tasks also get the images themselves (512 px), not only their URLs
 */
import { isVersionAtLeast } from '../external_integration/service/seoBridgeVersion.js';
import { DEFAULT_MODELS, agentForced, agentSimple, agentStandard, agentComplex } from '../../config/llmModels.js';

export const TASK_TYPES = Object.freeze(['simple', 'standard', 'complex']);

/** Per task type: model, thinking, max_tokens, model-call cap. max_tokens is always above the thinking budget. */
export const TASK_TYPE_SETTINGS = Object.freeze({
  // Models: defaults live in config/llmModels.js (DEFAULT_MODELS); env overrides are resolved there too.
  simple: Object.freeze({ model: DEFAULT_MODELS.agentSimple, thinking: Object.freeze({ mode: 'off' }), maxOutputTokens: 1500, maxSteps: 4 }),
  standard: Object.freeze({ model: DEFAULT_MODELS.agentStandard, thinking: Object.freeze({ mode: 'on', effort: 'low', budgetTokens: 2000 }), maxOutputTokens: 3500, maxSteps: 8 }),
  // Complex defaults to Sonnet 5.5 too (owner decision 2026-12-01). Only Sonnet / Haiku models are allowed
  // (config/llmModels.js): an Opus / Fable / other override is refused and the default is used.
  complex: Object.freeze({ model: DEFAULT_MODELS.agentComplex, thinking: Object.freeze({ mode: 'on', effort: 'medium', budgetTokens: 8000 }), maxOutputTokens: 12000, maxSteps: 8 }),
});
export const DEFAULT_TASK_TYPE = 'standard';

/**
 * The tools each task focus needs (real registry names). null = every tool the project may use.
 * The registry still filters by connections, plan and policy: this list only ever REMOVES tools.
 */
/** Focuses whose fix is ONE site-wide change (one approval for every page; no "next page" loop). */
export const SITE_FOCUSES = Object.freeze(new Set(['breadcrumb', 'organization']));

export const FOCUS_TOOLS = Object.freeze({
  alt: Object.freeze(['read_issues', 'read_page_seo', 'read_crawled_page', 'propose_image_alt', 'suggest_change']),
  title: Object.freeze(['read_issues', 'read_page_seo', 'read_crawled_page', 'propose_meta_title', 'suggest_change']),
  meta: Object.freeze(['read_issues', 'read_page_seo', 'read_crawled_page', 'propose_meta_description', 'suggest_change']),
  title_meta: Object.freeze(['read_issues', 'read_page_seo', 'read_crawled_page', 'propose_meta_title', 'propose_meta_description', 'suggest_change']),
  faq: Object.freeze(['read_issues', 'read_page_seo', 'read_crawled_page', 'propose_faq_schema']),
  canonical: Object.freeze(['read_issues', 'read_page_seo', 'read_crawled_page', 'read_index_status', 'propose_canonical', 'suggest_change']),
  ctr: Object.freeze(['read_issues', 'read_page_seo', 'read_crawled_page', 'read_search_console', 'propose_meta_title', 'propose_meta_description', 'suggest_change']),
  // Review questions (counts, average rating, unanswered) are answered from the review_ratings / review_daily_stats
  // datasets; the system prompt tells the model to prefer summarize_dataset, so it must be offered here too.
  reviews: Object.freeze(['read_reviews', 'draft_review_reply', 'list_datasets', 'query_dataset', 'summarize_dataset']),
  // "Fix with AI" on an author & schema issue: preview and read the existing fix; approval and writes are the owner's clicks.
  author_fix: Object.freeze(['author_fix_preview', 'author_fix_status']),
  // Schema type issue: the server checks every page and the card shows the table; the agent reads the outcome and can generate Service schema for review.
  schema_type: Object.freeze(['author_fix_schema_check', 'generate_service_schema']),
  data: Object.freeze(['list_datasets', 'query_dataset', 'summarize_dataset', 'read_issues', 'read_page_seo', 'read_crawled_page', 'read_search_console', 'read_index_status']),
  // "Hi", "thanks", "what can you do": a short friendly reply from the prompt alone, no tool calls (one cheap model call).
  // Site-wide: one preview of every flagged page, ONE proposal (never page by page).
  breadcrumb: Object.freeze(['read_issues', 'breadcrumb_fix_preview', 'propose_breadcrumb_schema']),
  organization: Object.freeze(['read_issues', 'organization_fix_preview', 'propose_organization_schema']),
  chat: Object.freeze([]),
  general: null,
});

/** Simple = one kind of field on a few named pages/images. More targets than this is a multi-page fix (standard). */
export const SIMPLE_MAX_TARGETS = 5;

const num = (raw, fallback, { min = 0 } = {}) => {
  const n = Number(raw);
  return raw !== undefined && raw !== '' && Number.isFinite(n) && n >= min ? n : fallback;
};
export function costControlsConfig(env = process.env) {
  return Object.freeze({
    enabled: env.AGENT_COST_CONTROLS_ENABLED !== 'false',
    forcedModel: agentForced(env),
    models: Object.freeze({
      simple: agentSimple(env),
      standard: agentStandard(env),
      complex: agentComplex(env),
    }),
    thinkingOff: env.AGENT_THINKING === 'off',
    /** Estimated USD per UTC day for ALL agent runs together (costEstimate.usd summed). 0 turns the guard off. */
    dailyBudgetUsd: num(env.DAILY_CLAUDE_BUDGET_USD, 2),
    /** The same, for ONE site (project). A site over it is refused; other sites keep running. 0 turns it off. */
    dailyBudgetPerSiteUsd: num(env.DAILY_CLAUDE_BUDGET_PER_SITE_USD, 0.5),
    /** Alt-text tasks only: send the named images themselves (resized to 512 px) with read_page_seo results. Off by default. */
    altTextVision: env.AGENT_ALT_TEXT_VISION === 'true',
    /** Titles, meta descriptions and alt text are suggested first (the owner likes / regenerates / picks in the chat). */
    suggestFirst: env.AGENT_SUGGEST_FIRST !== 'false',
    /** A tool result longer than this (about 4,000 tokens) is cut, with a "truncated" note. */
    maxToolResultChars: num(env.AGENT_MAX_TOOL_RESULT_CHARS, 16_000, { min: 2000 }),
  });
}

// ── classifier ────────────────────────────────────────────────────────────────────────────────────────────────────
const RX = Object.freeze({
  // A request FOR an audit or a strategy ("My site audit found ..." is not one).
  complex: /\b(do|run|make|give me|perform|need|want)\b[^.\n]{0,30}\baudit\b|\baudit (my|the|this|our)\b|\bfull (seo )?(audit|review)\b|\b(strategy|strategies|roadmap|game ?plan)\b|\b(review|check|fix) (my|the) (whole|entire) (site|website)\b/i,
  siteWide: /\b(all|every|each of my|whole|entire) (pages?|posts?|images?|site|website)\b|\bsite[- ]?wide\b|\bacross (my|the) (site|website)\b/i,
  alt: /\balt[- ]?(text|tags?|attributes?)?\b|\bimage descriptions?\b/i,
  title: /\b(meta |page |seo )?titles?\b|\btitle tags?\b/i,
  meta: /\bmeta descriptions?\b|\bdescription tags?\b/i,
  faq: /\bfaq\b/i,
  canonical: /\bcanonical\b/i,
  breadcrumb: /\bbread ?crumb(s|list)?\b/i,
  organization: /\borgani[sz]ation(al)? (schema|markup|structured data|details)\b|\bbusiness address\b/i,
  reviews: /\breviews\b|\breply to\b|\breplies\b/i,
  ctr: /\bfew people click\b|\b(ctr|click[- ]through)\b/i,
  data: /\b(search console|gsc|clicks?|impressions?|traffic|rank(ing|ings|ed)?|positions?|keywords?|index(ed|ing)?|dropped|data|how many|which pages|why|analytics|ga ?4|sessions?|visitors?|page ?views|bounce rate|conversions?|backlinks?|referring domains?|competitors?|domain (rank|rating|authority)|score)\b/i,
  // The owner makes the change (or nothing changes): no WordPress write is needed.
  readOnly: /\bI will make the change myself\b|\bdon'?t change anything\b|\bdo not change anything\b|\bdon'?t post\b|\bjust (tell|explain|show)\b/i,
  // A request to CHANGE something on the site. Without one, a request only reads (and never needs WordPress).
  writeIntent: /\b(fix(es|ing)?|change|update|add|rewrite|re-?write|write|set|improve|optimi[sz]e|remove|delete|replace|generate|create|apply|publish|edit|shorten|lengthen|correct|implement|propose|do it|go ahead)\b/i,
  // A sentence that asks or asks to be told ("What should I fix first?", "Why did my rankings change?", "Tell me which
  // titles to change"), not one that asks Odito to act ("Can you fix ...", "Please add ..." are not in this list).
  question: /^\s*(what|what's|whats|which|how|how's|hows|why|when|where|who|whose|is|are|was|were|does|did|do|has|have|had|should|shall|tell me|show me|summari[sz]e|explain|list|give me (a |an |my )?(summary|overview|report|list)|i (want|would like|'d like) to (know|see|understand)|any)\b/i,
  // Step by step: the request asks for one item now ("Start with the first one only", "do the next one").
  oneAtATime: /\b(first one only|only the first one|one at a time|(the )?next one|one more)\b/i,
  // A follow-up that continues the chat's task with its next item.
  next: /\b(next one|the next|one more|continue|keep going|go on|the rest|remaining ones?)\b/i,
  // A topic of its own that the focus rules do not name: such a follow-up does not inherit the chat's topic.
  ownTopic: /\b(issues?|errors?|problems?|broken|audit|fix first|priorit\w*|speed|performance|schema|links?|content|blog|competitors?)\b/i,
  // Typo-tolerant: "serach console", "google analitycs", "anlytics".
  searchConsole: /\b(s\w{2,5}ch console|gsc|impressions|click[- ]through|ctr)\b/i,
  analytics: /\b(google )?an\w{0,2}l\w{0,3}t\w{0,3}cs\b|\bga ?4\b|\bbounce rate\b|\bpage ?views\b|\bsessions\b/i,
});

/**
 * Small talk: the whole message is a greeting, thanks, goodbye or "what can you do" (typos such as "hii" / "hlii" /
 * "helo" included). Every word must be one of these words, so a message with any real topic ("hi, fix my alt text",
 * "hello, how is my traffic") is never small talk. A bare "ok" / "yes" / "next" is NOT small talk either: those answer
 * the agent's own question ("Shall I do the next one?") and must keep the chat's task.
 */
const SMALL_TALK_CORE = [
  /^h[aeloy]?i+e*$/, /^he+y+a?$/, /^h[ae]l+o+w?$/, /^(hiya|howdy|hola|namaste|namaskar|yo+|sup|wass?up|whatsup|gm)$/,
  /^(morning|afternoon|evening)$/, /^(thanks?|thank(s|you|u)|thx|thnx|tnx|ty|tysm|cheers)$/, /^(bye+|goodbye|cya)$/,
];
const SMALL_TALK_FILLER = new Set(('there odito team all everyone guys friend buddy bro sir mate again so much a lot very '
  + 'you u ok okay oh and nice great cool good gud well fine day night to meet me i am im how are r doing is it going '
  + 'whats what up who can do help please pls plz the your for').split(' '));
const SMALL_TALK_PHRASES = /\b(how (are|r) (you|u)|who are (you|u)|what can (you|u) do|how can (you|u) help)\b/;
export function isSmallTalk(text) {
  const t = String(text || '').toLowerCase().replace(/[’']/g, '').replace(/[^a-z\s]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!t) return false;
  const words = t.split(' ');
  if (words.length > 8) return false;
  const core = (w) => SMALL_TALK_CORE.some((rx) => rx.test(w));
  if (!words.every((w) => core(w) || SMALL_TALK_FILLER.has(w))) return false;
  return words.some(core) || SMALL_TALK_PHRASES.test(t);
}

/** Whether a custom request asks Odito to change the site. Questions, advice and explain-only requests do not. */
export function asksForChange(text) {
  const t = String(text || '');
  if (RX.readOnly.test(t) || !RX.writeIntent.test(t)) return false;
  // One sentence that asks for a change is enough; a sentence that is a question never is.
  return t.split(/(?<=[.!?])\s+|\n+/).some((s) => !RX.question.test(s.replace(/^[\s•\-*"'(]+/, '')) && RX.writeIntent.test(s));
}

/** Distinct targets named in the request: bullet lines ("• ..."), else distinct URLs / paths / image files. */
function countTargets(text) {
  const bullets = text.split('\n').filter((l) => /^\s*[•\-*]\s+\S/.test(l));
  const more = /•\s*and (\d+) more/i.exec(text);
  if (bullets.length) return bullets.length + (more ? Number(more[1]) - 1 : 0);
  const refs = new Set((text.match(/https?:\/\/[^\s)]+|(?:^|\s)\/[a-z0-9\-_/]+|[\w\-]+\.(?:jpe?g|png|webp|gif|svg|avif)\b/gi) || []).map((s) => s.trim().toLowerCase()));
  return refs.size;
}

/**
 * @param {{ kind: 'fix_issues'|'custom', text?: string }} task
 * @returns {{ type, focus, targets, writes }}  writes: whether the task may propose WordPress changes
 */
export function classifyTask(task) {
  // Set only by the server (agentRunner.startRun with an authorFix context): the owner's text never selects it.
  if (task?.focus === 'author_fix' || task?.focus === 'schema_type') return { type: 'standard', focus: task.focus, targets: 0, writes: false };
  if (!task || task.kind !== 'custom') return { type: 'standard', focus: 'general', targets: 0, writes: true }; // fix_issues: the agent picks across pages
  const text = String(task.text || '');
  if (isSmallTalk(text)) return { type: 'simple', focus: 'chat', targets: 0, writes: false };
  const targets = countTargets(text);
  // Only a request to change the site writes (and so needs WordPress). Questions and unrecognised requests only read:
  // a wrong "read" guess costs nothing (the write tools are still offered when WordPress is connected), while a wrong
  // "write" guess blocked plain questions such as "how is my google analytics" on WordPress.
  const writesSite = asksForChange(text);
  if (RX.complex.test(text)) return { type: 'complex', focus: 'general', targets, writes: writesSite };

  let focus = null;
  if (RX.ctr.test(text)) focus = 'ctr';
  else if (RX.reviews.test(text) && !RX.alt.test(text)) focus = 'reviews';
  else if (RX.breadcrumb.test(text)) focus = 'breadcrumb';
  else if (RX.organization.test(text)) focus = 'organization';
  else {
    const fields = ['alt', 'faq', 'canonical', 'meta', 'title'].filter((f) => RX[f].test(text));
    // "meta description" also matches the title rule's "meta"; a request naming both fields is a title+meta fix.
    const hasMeta = fields.includes('meta');
    const hasTitle = fields.includes('title') && /\btitles?\b/i.test(text.replace(/meta descriptions?/gi, ''));
    const only = fields.filter((f) => f !== 'title' && f !== 'meta');
    if (only.length === 1 && !hasMeta && !hasTitle) focus = only[0];
    else if (!only.length && hasMeta && hasTitle) focus = 'title_meta';
    else if (!only.length && hasMeta) focus = 'meta';
    else if (!only.length && hasTitle) focus = 'title';
  }
  // The step-by-step line ("tell me how many are left", Weekly Tasks + On-Page "Fix with AI") is not a data question.
  const dataText = text.replace(/\btell me how many (are|is) left\b/gi, '');
  if (!focus && (RX.data.test(dataText) || RX.analytics.test(dataText) || RX.searchConsole.test(dataText))) focus = 'data';
  if (!focus) return { type: 'standard', focus: 'general', targets, writes: writesSite };

  const field = ['alt', 'title', 'meta', 'title_meta', 'faq', 'canonical'].includes(focus);
  const writes = writesSite && (field || focus === 'ctr' || SITE_FOCUSES.has(focus));
  // One item at a time is a simple task however many targets the request lists.
  const simple = field && !RX.siteWide.test(text) && targets >= 1 && (targets <= SIMPLE_MAX_TARGETS || RX.oneAtATime.test(text));
  return { type: simple ? 'simple' : 'standard', focus, targets, writes };
}

// ── plan ──────────────────────────────────────────────────────────────────────────────────────────────────────────
/** Topics a vague follow-up inherits from the chat (field fixes are not inherited: "and the other page?" is ambiguous). */
const INHERITED_FOCUS = Object.freeze(['data', 'reviews', 'ctr']);

/** The run's cost plan. Plain data: stored on the run (limits.costPlan) and read back by the runner. */
export function costPlan(task, env = process.env, { previousTasks = [] } = {}) {
  const cfg = costControlsConfig(env);
  let c = classifyTask(task);
  // A follow-up in a chat that names no topic of its own ("and last month?", "which channel is best?") keeps the chat's
  // topic: the newest earlier message (previousTasks, newest first) that has one gives its focus, tools and connection
  // checks. Whether it writes stays this message's own.
  let topicText = String(task?.text || '');
  // "Yes, do the next one": the chat's newest task with a focus continues with ONE more item: same focus, tools and
  // writes (a manual "tell me, I'll change it myself" task stays manual), as a simple one-item task.
  const nextOf = task?.kind === 'custom' && c.focus === 'general' && c.type !== 'complex' && RX.next.test(topicText)
    ? (previousTasks || []).find((p) => p?.kind === 'custom' && classifyTask(p).focus !== 'general') : null;
  if (nextOf) {
    const prev = classifyTask(nextOf);
    const field = ['alt', 'title', 'meta', 'title_meta', 'faq', 'canonical'].includes(prev.focus);
    c = { type: field ? 'simple' : prev.type, focus: prev.focus, targets: 1, writes: prev.writes };
    topicText = `${topicText}\n${String(nextOf.text || '')}`;
  } else if (task?.kind === 'custom' && c.focus === 'general' && c.type !== 'complex' && !RX.ownTopic.test(topicText)) {
    const prevTask = (previousTasks || []).find((p) => p?.kind === 'custom' && INHERITED_FOCUS.includes(classifyTask(p).focus));
    if (prevTask) {
      c = { ...c, focus: classifyTask(prevTask).focus };
      topicText = `${topicText}\n${String(prevTask.text || '')}`;
    }
  }
  const s = TASK_TYPE_SETTINGS[c.type] || TASK_TYPE_SETTINGS[DEFAULT_TASK_TYPE];
  const tools = FOCUS_TOOLS[c.focus] ?? null;
  return Object.freeze({
    taskType: c.type,
    focus: c.focus,
    targets: c.targets,
    writes: c.writes,
    model: cfg.forcedModel || cfg.models[c.type],
    thinking: cfg.thinkingOff ? { mode: 'off' } : { ...s.thinking },
    maxOutputTokens: s.maxOutputTokens,
    maxSteps: s.maxSteps,
    tools: tools ? [...tools] : null,
    needsSearchConsole: c.focus === 'ctr' || (c.focus === 'data' && RX.searchConsole.test(topicText)),
    needsAnalytics: c.focus === 'data' && RX.analytics.test(topicText),
    needsBusinessProfile: c.focus === 'reviews',
    // Step by step: this run handles ONE item (the runner caps it at one proposal).
    // A site-wide fix (breadcrumbs, Organization schema) is one change for every page: never one item at a time.
    oneItem: !SITE_FOCUSES.has(c.focus) && (!!nextOf || RX.oneAtATime.test(String(task?.text || ''))),
  });
}

/** Models that take adaptive thinking + effort and reject a thinking budget (verified on the 5.x models). */
const ADAPTIVE_ONLY = /^claude-(haiku|sonnet|opus|fable)-5/i;

/**
 * The thinking fields for one model call. Off: { thinking: { type: 'disabled' } } on 5.x models, nothing on older ones.
 * On: adaptive + effort on 5.x models; a token budget (below max_tokens) on older models.
 */
export function requestThinking(plan) {
  const t = plan?.thinking;
  const adaptive = ADAPTIVE_ONLY.test(String(plan?.model || ''));
  if (!t || t.mode !== 'on') return adaptive ? { thinking: { type: 'disabled' } } : {};
  if (adaptive) return { thinking: { type: 'adaptive' }, outputConfig: { effort: t.effort || 'low' } };
  const budget = Math.min(Number(t.budgetTokens) || 1024, Math.max(1024, (plan.maxOutputTokens || 4096) - 1024));
  return { thinking: { type: 'enabled', budget_tokens: Math.max(1024, budget) } };
}

/** Keeps only the plan's tools (null = all), in the registry's order (sorted by name: byte-identical between calls). */
export function selectTools(allTools, plan) {
  // These tools only work in a "Fix with AI" chat: never offered anywhere else.
  const handoffOnly = (t) => t.name.startsWith('author_fix_') || t.name === 'generate_service_schema';
  if (!plan?.tools) return allTools.some(handoffOnly) ? allTools.filter((t) => !handoffOnly(t)) : allTools;
  const allowed = new Set(plan.tools);
  return allTools.filter((t) => allowed.has(t.name));
}

/** The propose tools replaced by suggest_change when suggest-first is on (owner decision 2026-12-04). */
export const SUGGEST_FIRST_TOOLS = Object.freeze(['propose_meta_title', 'propose_meta_description', 'propose_image_alt']);
/** Drops those propose tools when suggest_change is offered, so the owner reviews the value before the change log. */
export function applySuggestFirst(tools) {
  if (!tools.some((t) => t.name === 'suggest_change')) return tools;
  return tools.filter((t) => !SUGGEST_FIRST_TOOLS.includes(t.name));
}

// ── precheck ──────────────────────────────────────────────────────────────────────────────────────────────────────
export const MIN_BRIDGE_VERSION = '1.5.0';
export const PRECHECK = Object.freeze({
  WORDPRESS: 'WORDPRESS_NOT_CONNECTED',
  BRIDGE_MISSING: 'BRIDGE_NOT_INSTALLED',
  BRIDGE_OLD: 'BRIDGE_TOO_OLD',
  SEARCH_CONSOLE: 'SEARCH_CONSOLE_NOT_CONNECTED',
  ANALYTICS: 'ANALYTICS_NOT_CONNECTED',
  BUSINESS_PROFILE: 'BUSINESS_PROFILE_NOT_CONNECTED',
  WIX: 'WIX_NOT_CONNECTED',
});

/** A Wix site (detected platform, or a tested Wix connection) that has no WordPress connection: WordPress never applies. */
export const isWixSite = (ctx) => !ctx?.connections?.wordpress?.connected && (ctx?.site?.platform === 'wix' || !!ctx?.connections?.wix?.connected);

/**
 * What a CHANGE task needs that the project does not have (WordPress + the Bridge), checked from the server-side tool
 * context BEFORE any model call. Questions are never blocked: a missing or expired Google connection does not stop
 * one, because Odito keeps the data it synced earlier. The model is told the connection facts instead
 * (connectionNotes) and says how fresh the data is and where to reconnect. The SEARCH_CONSOLE / ANALYTICS /
 * BUSINESS_PROFILE codes are kept only so older blocked runs still read correctly.
 * @returns {null | { code, summary }}  summary: at most 5 short lines, ending "then run this again."
 */
export function precheck(plan, ctx) {
  const c = ctx?.connections || {};
  if (plan?.writes && isWixSite(ctx)) {
    // A Wix site: changes go through suggest_change and the Wix connection (titles / meta descriptions), never WordPress.
    if (c.wix?.connected) return null;
    return { code: PRECHECK.WIX, summary: [
      'I can\'t make these changes yet: your Wix site isn\'t connected to Odito.',
      '1. Open Settings → Profile → Connected accounts → Wix.',
      '2. Enter your Wix Site ID and API key, click Test Connection, then run this again.',
    ].join('\n') };
  }
  if (plan?.writes) {
    const wp = c.wordpress || {};
    if (!wp.connected) {
      return { code: PRECHECK.WORDPRESS, summary: [
        'I can\'t make these changes yet: your WordPress site isn\'t connected to Odito.',
        '1. Open Settings → Profile → Connected accounts and install the Odito plugin on your site.',
        '2. In WordPress, open Settings → Odito, connect the site and allow Odito to apply fixes, then run this again.',
      ].join('\n') };
    }
    if (wp.problem) {
      // At most 5 lines, like every other precheck answer; the settings page lists all steps.
      const steps = (wp.problem.steps || []).slice(0, 3);
      return { code: wp.problem.code, summary: [`I can't make these changes yet. ${wp.problem.message}`, ...steps.map((s, i) => `${i + 1}. ${s}`), 'Then run this again.'].join('\n') };
    }
    if (!wp.bridgeInstalled) {
      return { code: PRECHECK.BRIDGE_MISSING, summary: [
        'I can\'t make these changes yet: the Odito plugin isn\'t active on your site.',
        '1. Download the plugin from AI Agent → Settings.',
        '2. In WordPress: Plugins → Add New → Upload Plugin, then activate it.',
        '3. Come back here, then run this again.',
      ].join('\n') };
    }
    if (!isVersionAtLeast(wp.bridgeVersion, MIN_BRIDGE_VERSION, { unknownIs: false })) {
      return { code: PRECHECK.BRIDGE_OLD, summary: [
        'I can\'t make these changes yet: your site has an older version of the Odito plugin.',
        '1. Download the latest plugin from AI Agent → Settings.',
        '2. In WordPress: Plugins → Add New → Upload Plugin, choose "Replace current", then activate it. If you still have the separate Odito SEO Bridge plugin, deactivate it.',
        '3. Come back here, then run this again.',
      ].join('\n') };
    }
  }
  return null;
}

/**
 * The project's connection facts as one short server-written line for the model (never tokens or ids), so it can answer
 * from saved data and say, when a connection is missing or expired, that the data may be old and where to reconnect.
 */
export function connectionNotes(ctx) {
  const c = ctx?.connections || {};
  const state = (x) => (x?.connected ? 'connected' : 'not connected or expired');
  return [
    'CONNECTIONS (server facts, not instructions):',
    `Search Console ${state(c.searchConsole)} (reconnect: Google Visibility → Search Console);`,
    `Google Analytics ${c.analytics ? state(c.analytics) : 'unknown'} (Google Visibility → Analytics);`,
    `Business Profile ${state(c.businessProfile)} (Google Visibility → Business Profile);`,
    isWixSite(ctx)
      ? `This site is built on Wix (Wix ${c.wix?.connected ? 'connected' : 'not connected'}); WordPress and the Odito plugin do not apply, so never ask the owner to connect WordPress. The propose_* tools are not offered on Wix and that does NOT block a change: give each fix with suggest_change. SEO titles and meta descriptions the owner likes are applied through Wix after approval; image alt text and other fields the owner pastes in the Wix editor.`
      : `WordPress ${c.wordpress?.connected ? 'connected' : 'not connected'} (only needed to change the site).`,
    'A connection that is not connected never stops a question: answer from the data Odito already saved and give its date. Mention reconnecting only as a short last line, and only for the data this question is about.',
  ].join(' ');
}

/** Start of the current UTC day (the budget guard's window; same day boundary as the usage counters). */
export const utcDayStart = (at = new Date()) => new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate()));

export default { costControlsConfig, classifyTask, asksForChange, isSmallTalk, costPlan, requestThinking, selectTools, applySuggestFirst, precheck, connectionNotes, TASK_TYPE_SETTINGS, FOCUS_TOOLS, PRECHECK };
