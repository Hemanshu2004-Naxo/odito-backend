/**
 * The two judgment calls the rule engine may make, both on Haiku 5.5 through services/ai/llm.js and both
 * OFF unless AUTHOR_FIX_LLM_ENABLED=true. Code lists always decide first; a judgment is only asked
 * what code cannot settle, and its answer is never written to the site on its own:
 *   authorName   one-word author names no list decides ("Sam" vs "Seoteam") -> person | organization | placeholder
 *   knowsAbout   topic SUGGESTIONS for the author profile form; the owner picks, Odito never applies them
 * Any failure (disabled, no key, HTTP error, bad JSON) returns null and the engine falls back to
 * asking the site owner.
 *
 * DRY RUN (always, while disabled): every judgment the engine WOULD ask is recorded - which judgment,
 * its input and the code fallback the engine used instead - as one LoggerUtil.info line (and on the
 * in-memory `dryRunLog` for tests). INTERNAL ONLY: it is never put in the engine output, a stored plan,
 * an API response or the dashboard. No request is sent and nothing is written to llm_calls.
 */
import { callClaude } from '../../../services/ai/llm.js';
import { DEFAULT_MODELS, assertAllowedModel } from '../../../config/llmModels.js';
import { LoggerUtil } from '../../../utils/LoggerUtil.js';

const ANTHROPIC_VERSION = '2023-06-01';
const TIMEOUT_MS = 20_000;

export const judgmentsEnabled = (env = process.env) => String(env.AUTHOR_FIX_LLM_ENABLED || '').toLowerCase() === 'true';

const clean = (s, max) => String(s || '').replace(/[\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);

function parseJson(text) {
  const m = /\{[\s\S]*\}/.exec(String(text || ''));
  if (!m) return null;
  try { return JSON.parse(m[0]); } catch { return null; }
}

/** What the engine does when a judgment returns null (kept here so the dry-run log can say it). */
export const JUDGMENT_FALLBACKS = Object.freeze({
  authorName: 'treated as a person name (the same as the python audit rule)',
  knowsAbout: 'no suggestions; the owner types the topics in the author profile form',
});

function dryRunJudgments({ log = (m, c) => LoggerUtil.info(m, c), ctx = {} } = {}) {
  const dryRunLog = [];
  const record = (judgment, input) => {
    const entry = { judgment, model: DEFAULT_MODELS.authorSchemaFix, input, decided_by: 'code', fallback: JUDGMENT_FALLBACKS[judgment] };
    dryRunLog.push(entry);
    try { log('[AUTHOR_FIX] Haiku judgment dry run (AUTHOR_FIX_LLM_ENABLED is off)', { ...entry, projectId: ctx.projectId || null, pageUrl: ctx.pageUrl || null }); } catch { /* logging never breaks planning */ }
    return null;
  };
  return {
    enabled: false,
    dryRunLog,
    authorName: async ({ name, siteNames = [] }) => record('authorName', { name: clean(name, 80), siteNames: siteNames.map((x) => clean(x, 80)).slice(0, 5) }),
    knowsAbout: async ({ title, headings = [] }) => record('knowsAbout', { title: clean(title, 200), headings: headings.map((h) => clean(h, 120)).slice(0, 20) }),
  };
}

/**
 * @param {{ env?: object, call?: Function, ctx?: object, log?: Function }} [deps] call(body) -> parsed Messages API response
 *   (tests inject it); log(message, context) receives the dry-run lines while disabled.
 */
export function createJudgments({ env = process.env, call = null, ctx = {}, log } = {}) {
  if (!judgmentsEnabled(env)) return dryRunJudgments({ log, ctx });
  const model = DEFAULT_MODELS.authorSchemaFix;
  assertAllowedModel(model);
  const apiKey = env.ANTHROPIC_API_KEY || env.CLAUDE_API_KEY || null;

  const send = call || (async (body, purpose) => {
    if (!apiKey) return null;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
    try {
      const res = await callClaude(body, { ...ctx, purpose }, {
        headers: { 'content-type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': ANTHROPIC_VERSION },
        signal: controller.signal,
      });
      return res.ok ? res.json() : null;
    } finally {
      clearTimeout(timer);
    }
  });

  const ask = async (purpose, system, user, maxTokens) => {
    try {
      const data = await send({ model, max_tokens: maxTokens, system, messages: [{ role: 'user', content: user }] }, purpose);
      const text = (data?.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('');
      return parseJson(text);
    } catch {
      return null;
    }
  };

  return {
    enabled: true,
    async authorName({ name, siteNames = [] }) {
      const out = await ask('author_fix:author_name',
        'You classify the author name shown on a blog post. Answer only JSON: {"kind":"person"|"organization"|"placeholder"}. '
        + 'person = a human first name, surname or nickname a real person uses; organization = a company, brand, team or desk; '
        + 'placeholder = a default or role account (admin, editor, test). If unsure, answer person.',
        `Author name: "${clean(name, 80)}"\nSite name(s): ${siteNames.map((s) => `"${clean(s, 80)}"`).join(', ') || 'unknown'}`, 30);
      return ['person', 'organization', 'placeholder'].includes(out?.kind) ? out.kind : null;
    },
    async knowsAbout({ title, headings = [] }) {
      const out = await ask('author_fix:knows_about',
        'Suggest up to 5 short topic names (1-4 words each) an author of this article plausibly has expertise in. '
        + 'Only topics the article itself covers. Answer only JSON: {"topics":["..."]}.',
        `Title: ${clean(title, 200)}\nHeadings:\n${headings.map((h) => `- ${clean(h, 120)}`).join('\n')}`, 120);
      const topics = Array.isArray(out?.topics) ? out.topics.filter((t) => typeof t === 'string').map((t) => clean(t, 60)).filter(Boolean) : [];
      return topics.length ? [...new Set(topics)].slice(0, 5) : null;
    },
  };
}
