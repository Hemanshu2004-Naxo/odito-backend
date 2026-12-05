/**
 * Thin client for the Weekly Tasks Claude calls (Step 2B), over the shared claudeService._callAPI (same API key,
 * model default, timeouts and logging as the rest of Odito). Injectable: tests pass a fake with the same shape.
 *
 *   isAvailable() -> boolean
 *   call({ system, user, maxTokens, model?, timeoutMs? }) -> { text, inputTokens, outputTokens }
 *
 * Never throws for a provider failure: returns { error: code } so the caller falls back to template text.
 */
export function createWeeklyLlm({ service = null } = {}) {
  let svc = service;
  async function claude() {
    if (svc) return svc;
    svc = (await import('../../recommendations/service/claudeService.js')).default;
    return svc;
  }
  return {
    async isAvailable() {
      try { return !!(await claude()).isAvailable(); } catch { return false; }
    },
    async call({ system, user, maxTokens = 2000, model = null, timeoutMs = 60000 }) {
      try {
        const c = await claude();
        const data = await c._callAPI(user, maxTokens, null, { system, ...(model ? { model } : {}), timeoutMs, purpose: 'weekly_tasks:llm' });
        const text = (data?.content || []).filter((b) => b?.type === 'text').map((b) => b.text).join('').trim();
        return { text, inputTokens: data?.usage?.input_tokens || 0, outputTokens: data?.usage?.output_tokens || 0, stopReason: data?.stop_reason || null };
      } catch (error) {
        // 'LLM_NO_CREDIT' = the provider account is out of credit (fixed code from claudeService, never provider text).
        const code = error?.providerReason === 'credit_balance' ? 'LLM_NO_CREDIT' : (error?.claudeErrorCode || error?.message?.slice(0, 40) || 'CLAUDE_FAILED');
        return { error: code, inputTokens: 0, outputTokens: 0 };
      }
    },
  };
}

/** Parses the first JSON object in a model reply (tolerates ``` fences). Returns null when there is none. */
export function parseJsonReply(text) {
  if (typeof text !== 'string' || !text.trim()) return null;
  let t = text.trim();
  if (t.startsWith('```')) t = t.replace(/^```[\w]*\n?/, '').replace(/\n?```$/, '').trim();
  try { return JSON.parse(t); } catch { /* fall through */ }
  const m = t.match(/\{[\s\S]*\}/);
  if (!m) return null;
  try { return JSON.parse(m[0]); } catch { return null; }
}

export default { createWeeklyLlm, parseJsonReply };
