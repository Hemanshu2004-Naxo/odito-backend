/**
 * The agent tool registry and dispatcher. runTool() is the ONLY way an agent tool is executed.
 *
 *   listTools(ctx)          the tools THIS project may use now: a tool set to "never", a tool whose connection is
 *                           missing (WordPress, Bridge, Search Console, Business Profile) and a tool the plan does not
 *                           include are not listed
 *   toAnthropicTools(ctx)   [{ name, description, input_schema }] for the Messages API, from listTools(ctx)
 *   runTool(ctx, name, input)  -> { content: string, isError: boolean, code: string }. Never throws.
 *
 * runTool, in order (every refusal happens before the handler, and before anything reads a site except step 8):
 *   1. ctx valid (server-built, frozen)                       INVALID_CONTEXT
 *   2. tool registered                                        UNKNOWN_TOOL
 *   3. per-run call cap                                       LIMIT_REACHED (calls_per_run)
 *   4. no forbidden field anywhere in the input               FORBIDDEN_FIELD
 *   5. input matches the tool's JSON Schema                   INVALID_INPUT
 *   6. policy: "never"                                        TOOL_DISABLED
 *   7. connection / plan feature present                      NOT_AVAILABLE
 *   7b. propose tools: a KNOWN Bridge version >= the agent minimum  BRIDGE_REQUIRED
 *   8. URL fields on the project's site; 'post' fields resolved through WordPress (read only)
 *                                                             TARGET_NOT_ON_SITE / TARGET_NOT_FOUND
 *   8b. limits: proposals per 15 min, plan allowance          LIMIT_REACHED
 *   9. handler(ctx, input, call)
 *  10. site text wrapped (untrustedText), only outputFields kept, result fitted to maxResultChars (valid JSON)
 *  11. the call is logged (allowed or refused) before runTool returns
 * Forbidden fields are checked before the schema (so they are reported as FORBIDDEN_FIELD, not as an unknown
 * property), and policy/connection/plan before URL resolution (a disabled tool never causes a WordPress request).
 */
import { assertToolDefinition } from './toolDefinition.js';
import { ToolRefusal, REFUSAL_MESSAGES, refusal } from './refusal.js';
import { getToolPolicyStore, policyFor } from '../service/toolPolicyService.js';
import { TOOL_DEFINITIONS } from './definitions/index.js';
import { shortenText } from './siteText.js';

export { ToolRefusal, REFUSAL_MESSAGES };

const defaultPlanAllows = () => true;

function requirementsMet(def, ctx) {
  const c = ctx.connections || {};
  return def.requires.every((r) => (
    (r === 'wordpress' && c.wordpress?.connected)
    || (r === 'bridge' && c.wordpress?.connected && c.wordpress?.bridgeInstalled)
    || (r === 'search_console' && c.searchConsole?.connected)
    || (r === 'business_profile' && c.businessProfile?.connected)
  ));
}

function assertContext(ctx) {
  if (!ctx || typeof ctx !== 'object' || !Object.isFrozen(ctx)) throw refusal('INVALID_CONTEXT');
  if (typeof ctx.projectId !== 'string' || !ctx.projectId || typeof ctx.userId !== 'string' || !ctx.userId || !ctx.connections) throw refusal('INVALID_CONTEXT');
  // A run id must be an ObjectId (or absent): proposals store it as AgentChange.runId, never silently as null.
  if (ctx.runId != null && !(typeof ctx.runId === 'string' && /^[0-9a-f]{24}$/i.test(ctx.runId))) throw refusal('INVALID_CONTEXT');
}

function pickFields(result, fields) {
  const out = {};
  if (result && typeof result === 'object') for (const f of fields) if (Object.prototype.hasOwnProperty.call(result, f)) out[f] = result[f];
  return out;
}

/**
 * Serializes `value` within `max` characters while staying valid JSON: drops trailing items of the longest array,
 * then shortens the longest string — the INSIDE of a wrapped site-text string, never its wrapper — until it fits.
 */
export function fitToLimit(value, max) {
  let text = JSON.stringify(value);
  if (text.length <= max) return { text, truncated: false };
  const copy = JSON.parse(text);
  copy.truncated = true;
  const walk = (node, visit) => {
    if (Array.isArray(node)) { visit(node); node.forEach((n) => walk(n, visit)); } else if (node && typeof node === 'object') { visit(node); Object.values(node).forEach((n) => walk(n, visit)); }
  };
  for (let guard = 0; guard < 10_000 && (text = JSON.stringify(copy)).length > max; guard += 1) {
    let longestArray = null;
    walk(copy, (n) => { if (Array.isArray(n) && n.length > 1 && (!longestArray || n.length > longestArray.length)) longestArray = n; });
    if (longestArray) { longestArray.pop(); continue; }
    let target = null; let key = null;
    walk(copy, (n) => {
      for (const [k, v] of Object.entries(n)) if (typeof v === 'string' && v.length > 120 && (!target || v.length > target[key].length)) { target = n; key = k; }
    });
    if (!target) break;
    target[key] = shortenText(target[key], Math.floor(target[key].length * 0.7));
  }
  if (text.length > max) text = JSON.stringify({ truncated: true, note: 'The result was too large to return.' });
  return { text, truncated: true };
}

const okEnvelope = (text) => ({ content: text, isError: false, code: 'OK' });
const errorEnvelope = (code, message, { field = null, retryable = false, details = null } = {}) => ({
  content: JSON.stringify({ error: { code, message, ...(field ? { field } : {}), ...(details ? details : {}), retryable } }),
  isError: true,
  code,
});

/**
 * @param {{ tools?, policyStore?, planAllows?, inputChecks?, checks?, finish?, onCall? }} [options]
 *   inputChecks : (ctx, def, input) checks that need no service (forbidden fields, schema), run before policy
 *   checks      : (ctx, def, input, call) checks after policy (URL resolution, limits); may fill call.urls/targets
 *   finish      : (ctx, def, result) -> result, before whitelisting (site-text wrapping)
 *   onCall      : async (record) once per call, awaited, never breaks the call (call log)
 */
export function createToolRegistry({ tools = TOOL_DEFINITIONS, policyStore = getToolPolicyStore(), planAllows = defaultPlanAllows, inputChecks = [], checks = [], finish = null, onCall = null } = {}) {
  const byName = new Map();
  for (const t of tools) {
    const def = assertToolDefinition(t);
    if (byName.has(def.name)) throw new Error(`Duplicate tool name: ${def.name}`);
    byName.set(def.name, def);
  }

  async function availability(ctx, def, policies) {
    if (policyFor(policies, def.name) === 'never') return 'TOOL_DISABLED';
    if (!requirementsMet(def, ctx) || !planAllows(ctx, def)) return 'NOT_AVAILABLE';
    return 'OK';
  }

  async function listTools(ctx) {
    assertContext(ctx);
    const policies = await policyStore.getPolicies(ctx.projectId);
    const out = [];
    for (const def of byName.values()) if ((await availability(ctx, def, policies)) === 'OK') out.push(def);
    return out.sort((a, b) => a.name.localeCompare(b.name));
  }

  async function toAnthropicTools(ctx) {
    return (await listTools(ctx)).map((def) => ({ name: def.name, description: def.description, input_schema: def.inputSchema }));
  }

  async function runTool(ctx, name, input) {
    const started = Date.now();
    let code = 'OK'; let resultChars = 0; let def = null; let envelope;
    try {
      assertContext(ctx);
      def = typeof name === 'string' && byName.has(name) ? byName.get(name) : null;
      if (!def) throw refusal('UNKNOWN_TOOL');
      for (const check of inputChecks) await check(ctx, def, input);
      const state = await availability(ctx, def, await policyStore.getPolicies(ctx.projectId));
      if (state !== 'OK') throw refusal(state);
      const call = { urls: {}, targets: {} };
      for (const check of checks) await check(ctx, def, input, call);

      let result = await def.handler(ctx, input, Object.freeze(call));
      if (finish) result = await finish(ctx, def, result);
      const { text } = fitToLimit(pickFields(result, def.outputFields), def.maxResultChars);
      resultChars = text.length;
      envelope = okEnvelope(text);
    } catch (error) {
      if (error instanceof ToolRefusal) {
        code = error.code;
        envelope = errorEnvelope(error.code, error.message, { field: error.field, retryable: error.retryable, details: error.details });
      } else if (error?.name === 'ChangeError' && typeof error.code === 'string' && /^[A-Z][A-Z0-9_]{2,40}$/.test(error.code)) {
        // A refusal from the Phase 2 change service (e.g. VALUE_OUT_OF_BOUNDS, BRIDGE_REQUIRED): its code and short message.
        code = error.code;
        envelope = errorEnvelope(error.code, String(error.message || '').slice(0, 300));
      } else {
        code = 'UPSTREAM_ERROR';
        envelope = errorEnvelope('UPSTREAM_ERROR', REFUSAL_MESSAGES.UPSTREAM_ERROR, { retryable: true });
      }
    }
    try {
      await onCall?.({ ctx, tool: def?.name || (typeof name === 'string' ? name.slice(0, 64) : null), kind: def?.kind ?? null, input, code, durationMs: Date.now() - started, resultChars });
    } catch { /* logging never breaks a call */ }
    return envelope;
  }

  /**
   * Every registered tool with whether THIS project may use it now and, if not, why — the same rules as listTools
   * (policy, connections, plan), plus a missing-requirement list. For the agent settings screen; runs no handler.
   * @returns {Promise<Array<{ name, kind, risk, requires, state: 'OK'|'TOOL_DISABLED'|'NOT_AVAILABLE', missing: string[] }>>}
   */
  async function describeTools(ctx) {
    assertContext(ctx);
    const policies = await policyStore.getPolicies(ctx.projectId);
    const out = [];
    for (const def of byName.values()) {
      const state = await availability(ctx, def, policies);
      const missing = def.requires.filter((r) => !requirementsMet({ ...def, requires: [r] }, ctx));
      out.push({ name: def.name, kind: def.kind, risk: def.risk, requires: [...def.requires], description: def.description, state, missing, policy: policyFor(policies, def.name) });
    }
    return out.sort((a, b) => a.name.localeCompare(b.name));
  }

  /** Names, kinds and risks of every registered tool (no availability; for settings screens). */
  const catalog = () => [...byName.values()].map((d) => ({ name: d.name, kind: d.kind, risk: d.risk })).sort((a, b) => a.name.localeCompare(b.name));

  return Object.freeze({ listTools, toAnthropicTools, describeTools, catalog, runTool, has: (name) => byName.has(name) });
}

/** The production registry: every v1 tool, with the full validation pipeline, site-text wrapping and the call log. */
export async function createDefaultToolRegistry(overrides = {}) {
  const [validation, { wrapSiteText }, { createToolCallLogger }, { getAgentAllowance }] = await Promise.all([
    import('./validation.js'),
    import('./siteText.js'),
    import('../service/toolCallLog.js'),
    import('../../../config/plans.js'),
  ]);
  return createToolRegistry({
    planAllows: (ctx) => getAgentAllowance(ctx.plan?.id).allowed,
    inputChecks: [validation.createRunCapCheck(), validation.forbiddenFieldsCheck, validation.createSchemaCheck()],
    checks: [validation.createBridgeVersionCheck(), validation.createUrlCheck(), validation.createLimitsCheck()],
    finish: (ctx, def, result) => wrapSiteText(result, def.siteTextFields),
    onCall: createToolCallLogger(),
    ...overrides,
  });
}

let defaultRegistry = null;
export async function getToolRegistry() {
  if (!defaultRegistry) defaultRegistry = await createDefaultToolRegistry();
  return defaultRegistry;
}

export default { createToolRegistry, createDefaultToolRegistry, getToolRegistry, ToolRefusal, fitToLimit, REFUSAL_MESSAGES };
