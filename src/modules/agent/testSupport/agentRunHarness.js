/**
 * Test harness for agent runs: a SCRIPTED fake Anthropic client, a fake website (Bridge readers/writers that record
 * every call), the REAL Phase 3 registry with its validation pipeline and call log, and the REAL Phase 2 change service.
 * Needs a connected throwaway MongoDB (the caller connects). No network.
 */
import mongoose from 'mongoose';
import { createAgentRunner } from '../service/agentRunner.js';
import { createUsageCounterService } from '../service/usageCounterService.js';
import { createAgentLlm } from '../llm/agentLlm.js';
import { logClaudeCall } from '../../../services/ai/llm.js';
import { agentRunConfig } from '../config.js';
import { buildToolContext } from '../tools/context.js';
import { createToolRegistry } from '../tools/registry.js';
import { createReadTools } from '../tools/definitions/readTools.js';
import { createProposeTools } from '../tools/definitions/proposeTools.js';
import { forbiddenFieldsCheck, createSchemaCheck, createUrlCheck, createRunCapCheck, createLimitsCheck, createBridgeVersionCheck } from '../tools/validation.js';
import { wrapSiteText } from '../tools/siteText.js';
import { createToolCallLogger } from '../service/toolCallLog.js';
import { createChangeService } from '../service/changeService.js';
import { createWriters } from '../tools/writers/index.js';
import oditoSeoBridgeService from '../../external_integration/service/oditoSeoBridgeService.js';

export const WRITE_METHODS = ['writeSeoField', 'writeFaqSchema', 'deleteFaqSchema', 'swapMediaAlt', 'writeRatingSchema', 'updateSiteSchemaField'];
const quiet = { info: () => {}, warn: () => {}, error: () => {} };

// ── response builders ───────────────────────────────────────────────────────────────────────────────────────────────
let seq = 0;
export const toolUse = (name, input, id = `toolu_${(seq += 1)}`) => ({ type: 'tool_use', id, name, input });
export const text = (t) => ({ type: 'text', text: t });
export const reply = (content, stop_reason = 'tool_use', usage = {}) => ({
  id: `msg_${(seq += 1)}`, type: 'message', role: 'assistant', model: 'claude-sonnet-4-6', content, stop_reason,
  usage: { input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, ...usage },
});

/**
 * @param {object} o
 *   script: array of (args, i) => response | Promise<response> | throws  (one per model call)
 *   site: { [postId]: { title, meta_description, canonical } }
 *   issues: issue docs for read_issues
 *   config: overrides for agentRunConfig
 *   project/user: fixtures (default: fresh ids, main_url https://shop.example)
 */
export function createHarness(o = {}) {
  const projectId = o.projectId || new mongoose.Types.ObjectId().toString();
  const userId = o.userId || new mongoose.Types.ObjectId().toString();
  const project = { _id: projectId, user_id: userId, project_name: 'Shop', main_url: 'https://shop.example', industry: o.industry ?? null };
  const user = { _id: userId, subscription: { plan: o.plan ?? null, status: 'active' } };

  // Fake site.
  const site = o.site || { 42: { title: 'Old page title that is far too long for any search result page', meta_description: 'Short.', canonical: null } };
  const bridgeCalls = [];
  const bridge = {
    SUPPORTED_FIELDS: oditoSeoBridgeService.SUPPORTED_FIELDS,
    async readSeoData(conn, postId) { bridgeCalls.push(['readSeoData', postId]); return { provider: 'yoast', fields: { ...(site[postId] || {}) } }; },
    async readFaqSchema(conn, postId) { bridgeCalls.push(['readFaqSchema', postId]); return { pairs: null }; },
    async readMediaAlt() { bridgeCalls.push(['readMediaAlt']); return { id: 1, alt: '', file: 'a.jpg' }; },
    ...Object.fromEntries(WRITE_METHODS.map((m) => [m, async () => { bridgeCalls.push([m]); return {}; }])),
  };
  const writes = () => bridgeCalls.filter(([m]) => WRITE_METHODS.includes(m));

  const readCalls = [];
  const tools = [
    // Extra tool definitions a test adds (e.g. the author_fix tools with fake deps).
    ...(o.extraTools || []),
    ...createReadTools({
      findIssues: async (q) => { readCalls.push(['findIssues', q]); const docs = o.issues || []; return { docs: docs.slice(0, q.limit), total: docs.length }; },
      findCrawledPage: o.findCrawledPage || (async () => null),
      wordPressConnection: async () => ({ site_url: 'https://shop.example' }),
      bridge: async () => bridge,
      ...(o.readDeps || {}),
    }),
    ...createProposeTools({
      changeService: async () => changeService,
      findCrawledPage: o.findCrawledPage || (async () => null),
      resolveAttachment: o.resolveAttachment || (async () => ({ status: 'unsupported', message: 'not in test' })),
    }),
  ];
  const changeService = createChangeService({
    writers: createWriters({ bridge, resolvePage: async () => ({ postId: 42, postType: 'pages' }), pageFaqPairs: async () => [] }),
    siteContext: async (pid) => ({ projectId: String(pid), connection: { site_url: 'https://shop.example' }, bridge: { installed: true, version: '1.7.0' } }),
    log: quiet,
  });
  const registry = createToolRegistry({
    tools,
    policyStore: { getPolicies: async () => new Map() },
    inputChecks: [createRunCapCheck(), forbiddenFieldsCheck, createSchemaCheck()],
    checks: [
      createBridgeVersionCheck(),
      createUrlCheck({ resolvePage: async (c, url) => ({ type: 'page', id: 42, url }) }),
      createLimitsCheck({ getAllowance: () => ({ allowed: true, monthlyToolCalls: null }) }),
    ],
    finish: (c, def, r) => wrapSiteText(r, def.siteTextFields),
    onCall: createToolCallLogger({ log: quiet }),
  });

  // Scripted model.
  const requests = [];
  const script = o.script || [];
  let calls = 0;
  const llm = createAgentLlm({
    isAvailable: () => o.available !== false,
    sleep: async () => {},
    maxAttempts: o.maxAttempts ?? 3,
    callApi: async (args) => {
      const i = calls; calls += 1;
      requests.push({ ...args, messages: JSON.parse(JSON.stringify(args.messages)), signalAborted: args.signal?.aborted ?? false, signal: args.signal });
      const step = script[i];
      if (!step) throw Object.assign(new Error('SCRIPT_EXHAUSTED'), { claudeErrorCode: 'CLAUDE_HTTP_400' });
      // As the real client does (src/services/ai/llm.js): one llm_calls row per attempt, $inc'ed onto the run.
      let r;
      try { r = await step(args, i); } catch (e) {
        await logClaudeCall({ ctx: { ...args.llmContext, attempt: args.attempt }, model: args.model, usage: null, error: e?.claudeErrorCode || 'error' });
        throw e;
      }
      await logClaudeCall({ ctx: { ...args.llmContext, attempt: args.attempt }, model: args.model, usage: r?.usage, requestId: `req_test_${i}` });
      return r;
    },
  });

  const events = [];
  const counters = createUsageCounterService();
  const config = Object.freeze({ ...agentRunConfig({}), ...(o.config || {}) });
  const runner = createAgentRunner({
    // o.llm: drive the run with another model (e.g. the dev fake) instead of the scripted one.
    llm: o.llm || llm,
    getRegistry: async () => registry,
    counters,
    loadProjectAndUser: async () => ({ project, user }),
    buildContext: (args) => buildToolContext({
      ...args,
      loadConnections: async () => (o.connections || { wordpress: { connected: true, bridgeInstalled: true, bridgeVersion: '1.7.0' }, searchConsole: { connected: false, siteUrl: null }, businessProfile: { connected: false } }),
    }),
    getAllowance: o.getAllowance || (() => ({ allowed: true, monthlyToolCalls: null, monthlyRuns: null, monthlyTokens: null })),
    emit: (kind, run, extra) => events.push({ kind, runId: String(run._id ?? run.runId), status: run.status, extra }),
    config,
    // o.cost: turn on the cost controls (agent/costControls.js) for this runner; off by default, as before.
    cost: o.cost || null,
    vision: o.vision || null,
    log: o.log || (() => {}),
    schedule: o.schedule || ((fn) => setImmediate(fn)),
  });

  return {
    runner, registry, llm, requests, events, bridgeCalls, writes, readCalls, counters, config, projectId, userId, project, user,
    get modelCalls() { return calls; },
    start: (task = { kind: 'fix_issues', maxProposals: 2 }) => runner.startRun({ projectId, userId, planId: user.subscription.plan, task }),
  };
}

export default { createHarness, toolUse, text, reply, WRITE_METHODS };
