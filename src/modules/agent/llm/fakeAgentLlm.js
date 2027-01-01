/**
 * DEV-ONLY fake model for agent runs (Phase 5), so the agent UI can be exercised end to end without Anthropic credits.
 * Enabled only when AGENT_FAKE_LLM=true AND NODE_ENV is not "production" (isFakeLlmEnabled); constructing it under
 * NODE_ENV=production throws, whatever the flag says. It speaks the same create() contract as agentLlm.js and drives
 * the REAL tools through runTool, so refusals, limits, proposals and events are all real:
 *
 *   1. read_issues                       -> 2. read_page_seo on the first page with a title/meta issue
 *   3. propose_meta_title + propose_meta_description for that page (plain text inside the Phase 2 bounds)
 *   4. a short summary (end_turn)
 *
 * Each step waits a little (stepDelayMs) so live progress is visible, and honours the run's AbortSignal (cancel).
 * It only reads the tool results the runner sends back; it never sees credentials and calls no network service.
 */
export const FAKE_MODEL_NAME = 'fake-agent-llm (dev only)';

export function isFakeLlmEnabled(env = process.env) {
  return env.AGENT_FAKE_LLM === 'true' && String(env.NODE_ENV || '').toLowerCase() !== 'production';
}

const unwrap = (s) => (typeof s === 'string' ? s.replace(/^<untrusted_evidence label="[a-z0-9_-]+">/, '').replace(/<\/untrusted_evidence>$/, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>') : '');
const plain = (s) => String(s || '').replace(/[<>%]/g, ' ').replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim();

/** Page topic from its URL path ("/services/eye-care" -> "Eye Care"). */
function topicOf(pageUrl) {
  try {
    const u = new URL(pageUrl);
    const last = u.pathname.split('/').filter(Boolean).pop();
    const words = (last || 'Home').replace(/[-_]+/g, ' ').replace(/\.[a-z0-9]+$/i, '');
    return plain(words).replace(/\b\w/g, (c) => c.toUpperCase()).slice(0, 40) || 'Home';
  } catch { return 'Home'; }
}
const brandOf = (pageUrl) => { try { return new URL(pageUrl).hostname.replace(/^www\./, ''); } catch { return 'our site'; } };

export function fakeTitle(pageUrl) {
  const t = `${topicOf(pageUrl)} | ${brandOf(pageUrl)}`;
  return (t.length < 10 ? `${t} – Overview` : t).slice(0, 65).trim();
}
export function fakeDescription(pageUrl) {
  const d = `Learn about ${topicOf(pageUrl).toLowerCase()} at ${brandOf(pageUrl)}: what we offer, how it works and how to get in touch with our team today.`;
  return d.slice(0, 300).trim();
}

const parse = (content) => { try { return JSON.parse(content); } catch { return null; } };
const lastToolResults = (messages) => {
  const last = messages[messages.length - 1];
  return Array.isArray(last?.content) ? last.content.filter((b) => b.type === 'tool_result') : [];
};

const sleep = (ms, signal) => new Promise((resolve, reject) => {
  const abortErr = () => Object.assign(new Error('CLAUDE_ABORTED'), { claudeErrorCode: 'CLAUDE_ABORTED' });
  if (signal?.aborted) { reject(abortErr()); return; }
  const t = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
  const onAbort = () => { clearTimeout(t); reject(abortErr()); };
  signal?.addEventListener('abort', onAbort, { once: true });
});

let seq = 0;
const toolUse = (name, input) => ({ type: 'tool_use', id: `toolu_fake_${Date.now().toString(36)}_${(seq += 1)}`, name, input });
const reply = (content, stopReason, i) => ({
  id: `msg_fake_${Date.now().toString(36)}_${i}`, type: 'message', role: 'assistant', model: FAKE_MODEL_NAME, content, stop_reason: stopReason,
  usage: { input_tokens: 900 + i * 400, output_tokens: 120, cache_read_input_tokens: i > 0 ? 700 : 0, cache_creation_input_tokens: i === 0 ? 700 : 0 },
});

/** The fake's next turn from the conversation so far (pure; exported for tests). */
export function nextFakeTurn(messages) {
  // 0-based model call index in THIS run: assistant turns after the newest task message (a user message that is not
  // tool results). Earlier chat turns come before it and do not count.
  const isTask = (m) => m.role === 'user' && !(Array.isArray(m.content) && m.content.some((b) => b.type === 'tool_result'));
  let taskAt = -1;
  messages.forEach((m, i) => { if (isTask(m)) taskAt = i; });
  const turn = messages.slice(taskAt + 1).filter((m) => m.role === 'assistant').length;
  const results = lastToolResults(messages);
  const byName = (name) => {
    const prev = messages[messages.length - 2];
    const ids = (prev?.content || []).filter((b) => b.type === 'tool_use' && b.name === name).map((b) => b.id);
    return results.filter((r) => ids.includes(r.tool_use_id));
  };

  if (turn === 0) return reply([{ type: 'text', text: 'I\'ll start by reading the open SEO issues for this site.' }, toolUse('read_issues', { limit: 20 })], 'tool_use', turn);

  if (turn === 1) {
    const issues = parse(byName('read_issues')[0]?.content)?.issues || [];
    const target = issues.find((i) => /title|meta|description/i.test(String(i.issue_code || '')) && i.page_url) || issues.find((i) => i.page_url);
    if (!target) return reply([{ type: 'text', text: 'I read the open issues but found no page with an issue my tools can fix, so I made no proposals.' }], 'end_turn', turn);
    return reply([{ type: 'text', text: 'This page has title and description issues. Let me read its current values.' }, toolUse('read_page_seo', { pageUrl: target.page_url })], 'tool_use', turn);
  }

  if (turn === 2) {
    const r = byName('read_page_seo')[0];
    const page = parse(r?.content);
    if (!page || r?.is_error) {
      const code = parse(r?.content)?.error?.code || 'UNKNOWN';
      return reply([{ type: 'text', text: `I could not read the page's current values (${code}), so I made no proposals. Connect WordPress with the Odito plugin to let me propose fixes.` }], 'end_turn', turn);
    }
    const reason = (field, now) => `The current ${field} ${now ? `("${plain(unwrap(now)).slice(0, 60)}") ` : ''}is missing or outside the recommended length, so it may be cut off or ignored in search results. The new one names the page topic and the site.`;
    return reply([
      { type: 'text', text: 'I\'ll propose a clearer title and meta description for this page.' },
      toolUse('propose_meta_title', { pageUrl: page.pageUrl, value: fakeTitle(page.pageUrl), reason: reason('title', page.title) }),
      toolUse('propose_meta_description', { pageUrl: page.pageUrl, value: fakeDescription(page.pageUrl), reason: reason('meta description', page.metaDescription) }),
    ], 'tool_use', turn);
  }

  const outcomes = results.map((r) => {
    const p = parse(r.content);
    return r.is_error ? `one proposal was refused (${p?.error?.code || 'error'})` : `proposed a new ${p?.field === 'meta_description' ? 'meta description' : p?.field || 'value'}`;
  });
  const text = `Summary (dev fake run): I read the open issues, checked one page's current title and description, and ${outcomes.join(' and ') || 'made no proposals'}. Nothing on the site has changed: every proposal waits for your approval.`;
  return reply([{ type: 'text', text }], 'end_turn', turn);
}

/**
 * "Fix with AI" chats (author & schema, only the author_fix_* tools are offered): preview the first page, then explain
 * the plan from the tool result. Pure; exported for tests.
 */
export function nextFakeAuthorFixTurn(messages) {
  const isTask = (m) => m.role === 'user' && !(Array.isArray(m.content) && m.content.some((b) => b.type === 'tool_result'));
  let taskAt = -1;
  messages.forEach((m, i) => { if (isTask(m)) taskAt = i; });
  const turn = messages.slice(taskAt + 1).filter((m) => m.role === 'assistant').length;
  if (turn === 0) return reply([{ type: 'text', text: 'I\'ll preview the fix for the first page.' }, toolUse('author_fix_preview', {})], 'tool_use', turn);
  const r = lastToolResults(messages)[0];
  const out = parse(r?.content);
  if (!out || r?.is_error) {
    return reply([{ type: 'text', text: `I could not preview the fix (${out?.error?.code || 'error'}): ${plain(out?.error?.message || '')}`.trim() }], 'end_turn', turn);
  }
  const lines = (out.issues || []).map((i) => `- **${plain(i.issue)}**: ${plain(i.status).replace(/_/g, ' ')}${i.needs_from_owner?.length ? ` (I need: ${i.needs_from_owner.map(plain).join(', ')})` : ''}${i.heading_changes ? `, ${i.heading_changes} heading change(s)` : ''}`);
  const text = [
    `Plan for ${plain(out.page_url)} (dev fake run): ${plain(out.status)}${out.approval_required ? ', approval needed' : ''}.`,
    ...lines,
    'Nothing has changed yet. Review the plan in the fix card below, then approve and apply it there.',
    out.pages_in_this_fix > 1 ? `${out.pages_in_this_fix - 1} more page(s) are in this fix. Shall I do the next one?` : '',
  ].filter(Boolean).join('\n');
  return reply([{ type: 'text', text }], 'end_turn', turn);
}

/** Schema type chats: read the check, then one short answer. */
export function nextFakeSchemaCheckTurn(messages) {
  const results = messages.at(-1)?.role === 'user' && Array.isArray(messages.at(-1).content) ? lastToolResults(messages) : [];
  if (!results.length) return reply([toolUse('author_fix_schema_check', {})], 'tool_use', 0);
  const out = parse(results[0]?.content);
  return reply([{ type: 'text', text: `I checked your pages (dev fake run). ${plain(out?.summary || '')}. Choose what to fix in the table below; nothing changes before you approve it.` }], 'end_turn', 1);
}

/** Writes the reply's text word by word through onText, as the streamed real model does. */
async function streamText(message, { onText, signal }, wordDelayMs) {
  const full = message.content.filter((b) => b.type === 'text').map((b) => b.text).join('\n');
  if (!onText || !full) return message;
  let soFar = '';
  for (const word of full.match(/\s*\S+/g) || []) { soFar += word; onText(soFar); await sleep(wordDelayMs, signal); }
  return message;
}

/** Same contract as createAgentLlm(): { isAvailable(), create(args) }. */
export function createFakeAgentLlm({ env = process.env, stepDelayMs = 900, wordDelayMs = 30 } = {}) {
  if (String(env.NODE_ENV || '').toLowerCase() === 'production') throw new Error('The fake agent model cannot run in production.');
  return Object.freeze({
    fake: true,
    isAvailable: () => true,
    async create(args) {
      await sleep(stepDelayMs, args.signal);
      return streamText(this.next(args), args, wordDelayMs);
    },
    /** The scripted reply to this request. */
    next(args) {
      // Small talk ("Hi", "thanks") is sent with no tools: answer in plain text, as the real model does.
      if (!(args.tools || []).length) return reply([{ type: 'text', text: 'Hi! I can show your most important SEO issues, summarise your Search Console clicks or suggest better meta titles. Which one should I start with?' }], 'end_turn', 0);
      if ((args.tools || []).some((t) => t.name === 'author_fix_schema_check')) return nextFakeSchemaCheckTurn(args.messages || []);
      const authorFix = (args.tools || []).some((t) => t.name === 'author_fix_preview');
      return authorFix ? nextFakeAuthorFixTurn(args.messages || []) : nextFakeTurn(args.messages || []);
    },
  });
}

export default { createFakeAgentLlm, isFakeLlmEnabled, nextFakeTurn, nextFakeAuthorFixTurn, FAKE_MODEL_NAME };
