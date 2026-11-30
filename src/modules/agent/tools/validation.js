/**
 * The checks runTool applies before a tool's handler (agent/tools/registry.js). Each throws a ToolRefusal; none of them
 * calls a service that could act on a site, except page resolution, which only READS from WordPress and runs last
 * among the input checks (after the policy and plan checks).
 *
 *   forbiddenFieldsCheck  any key, at any depth, named like projectId / project / userId / siteUrl / credentials /
 *                         approved / status (case, "_" and "-" ignored) -> FORBIDDEN_FIELD, even if the schema allowed it
 *   schemaCheck           ajv against the tool's inputSchema; unknown properties and over-long strings refused ->
 *                         INVALID_INPUT with a short reason; inputs over maxInputChars refused outright
 *   urlCheck              every URL field the tool declares (def.urlFields) must be on the project's own site: http(s),
 *                         no credentials, no IP literal, default port, same registrable domain (tldts) as the project
 *                         -> TARGET_NOT_ON_SITE. Fields declared 'post' are then resolved to a WordPress post/page with
 *                         the existing resolver -> TARGET_NOT_FOUND / TARGET_NOT_ON_SITE
 *   runCapCheck           per-run call cap; runs right after the tool-exists check -> LIMIT_REACHED
 *   limitsCheck           per-project proposal cap per 15 minutes, plan allowance; after URLs -> LIMIT_REACHED
 */
import net from 'node:net';
import Ajv from 'ajv';
import { getDomain } from 'tldts';
import { refusal, ToolRefusal } from './refusal.js';
import { toolConfig } from './toolConfig.js';

// ── forbidden fields ───────────────────────────────────────────────────────────────────────────────────────────────
export const FORBIDDEN_FIELDS = Object.freeze(['projectId', 'project', 'userId', 'siteUrl', 'credentials', 'approved', 'status']);
const FORBIDDEN_KEYS = new Set(FORBIDDEN_FIELDS.map((k) => k.toLowerCase()));
export const normalizeKey = (k) => String(k).toLowerCase().replace(/[_-]/g, '');

/** Path of the first forbidden key found (depth-limited walk), or null. */
export function findForbiddenField(value, path = 'input', depth = 0) {
  if (depth > 8 || !value || typeof value !== 'object') return null;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) { const hit = findForbiddenField(value[i], `${path}[${i}]`, depth + 1); if (hit) return hit; }
    return null;
  }
  for (const key of Object.keys(value)) {
    if (FORBIDDEN_KEYS.has(normalizeKey(key))) return `${path}.${key}`;
    const hit = findForbiddenField(value[key], `${path}.${key}`, depth + 1);
    if (hit) return hit;
  }
  return null;
}

export function forbiddenFieldsCheck(ctx, def, input) {
  const hit = findForbiddenField(input);
  if (hit) throw refusal('FORBIDDEN_FIELD', undefined, { field: hit.replace(/^input\./, '') });
}

// ── schema ─────────────────────────────────────────────────────────────────────────────────────────────────────────
const ajv = new Ajv({ allErrors: false, strict: true, coerceTypes: false, useDefaults: false, removeAdditional: false });
const compiled = new WeakMap();

function validatorFor(def) {
  let v = compiled.get(def);
  if (!v) { v = ajv.compile(def.inputSchema); compiled.set(def, v); }
  return v;
}

export function createSchemaCheck({ config = toolConfig() } = {}) {
  return function schemaCheck(ctx, def, input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw refusal('INVALID_INPUT', 'The tool input must be a JSON object.');
    let size;
    try { size = JSON.stringify(input).length; } catch { throw refusal('INVALID_INPUT', 'The tool input could not be read.'); }
    if (size > config.maxInputChars) throw refusal('INVALID_INPUT', `The tool input is too large (over ${config.maxInputChars} characters).`);
    const validate = validatorFor(def);
    if (!validate(input)) {
      const e = validate.errors?.[0] || {};
      const where = (e.instancePath || '').replace(/^\//, '').replace(/\//g, '.') || 'input';
      const extra = e.keyword === 'additionalProperties' ? ` (${e.params?.additionalProperty})` : '';
      throw refusal('INVALID_INPUT', `${where} ${e.message || 'is invalid'}${extra}`.slice(0, 200), { field: where });
    }
  };
}

// ── on-site URLs ───────────────────────────────────────────────────────────────────────────────────────────────────
const MAX_URL = 2048;

/** The registrable domain of an http(s) URL string, or null. */
export function registrableDomainOf(raw) {
  try { return getDomain(new URL(String(raw)).hostname) || null; } catch { return null; }
}

/**
 * Normalizes a URL the model supplied and proves it is on the project's own website, or throws TARGET_NOT_ON_SITE.
 * @returns {string} the URL without its #fragment
 */
export function assertOnSite(raw, ctx, field, { otherDomainCode = 'TARGET_NOT_ON_SITE' } = {}) {
  const off = (why) => refusal('TARGET_NOT_ON_SITE', `${field} must be a page on this project's website (${why}).`, { field });
  if (typeof raw !== 'string' || !raw || raw.length > MAX_URL) throw off('missing or too long');
  let url;
  try { url = new URL(raw); } catch { throw off('not a valid URL'); }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw off('only http and https');
  if (url.username || url.password) throw off('no credentials in URLs');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (net.isIP(host)) throw off('IP addresses are not allowed');
  if (url.port) throw off('only the default port');
  const site = registrableDomainOf(ctx?.project?.mainUrl);
  const target = getDomain(host);
  if (!site || !target || site !== target) {
    // A well-formed URL on ANOTHER domain may get a more specific code (IMAGE_NOT_ON_SITE for CDN-hosted images).
    if (site && target && otherDomainCode !== 'TARGET_NOT_ON_SITE') throw refusal(otherDomainCode, undefined, { field });
    throw off(`not on ${site || 'the project site'}`);
  }
  url.hash = '';
  return url.toString();
}

/** The real page resolver: the project's WordPress connection and the same resolver the Task flow uses (reads only). */
async function defaultResolvePage(ctx, pageUrl) {
  const [{ default: wordPressService }, { RESOLUTION_REASONS }] = await Promise.all([
    import('../../external_integration/service/wordPressService.js'),
    import('../../external_integration/service/wordPressUrlResolver.js'),
  ]);
  const connection = await wordPressService.getHydratedConnectionOrThrow(ctx.projectId);
  const result = await wordPressService.resolveWordPressResource(connection, pageUrl);
  if (result?.resolved) {
    const type = { pages: 'page', posts: 'post' }[result.postType];
    if (!type) throw refusal('TARGET_NOT_FOUND', 'That URL is not a WordPress post or page.', { field: 'pageUrl' });
    return { type, id: Number(result.postId), url: pageUrl };
  }
  if (result?.reason === RESOLUTION_REASONS.CROSS_SITE) throw refusal('TARGET_NOT_ON_SITE', 'That URL is not on the connected WordPress site.', { field: 'pageUrl' });
  throw refusal('TARGET_NOT_FOUND', undefined, { field: 'pageUrl' });
}

/**
 * def.urlFields: { [inputField]: 'site' | 'post' | 'image' }. 'site' = on-site check only; 'image' = the same, but another
 * domain is IMAGE_NOT_ON_SITE; 'post' = on-site check, then resolved
 * to the WordPress post/page (call.targets[field]). Normalized URLs go to call.urls[field].
 */
export function createUrlCheck({ resolvePage = defaultResolvePage } = {}) {
  return async function urlCheck(ctx, def, input, call) {
    const fields = Object.entries(def.urlFields || {}).filter(([field]) => input[field] !== undefined);
    // Pass 1: every URL is checked to be on the site BEFORE any of them is resolved through WordPress.
    for (const [field, mode] of fields) {
      call.urls[field] = assertOnSite(input[field], ctx, field, { otherDomainCode: mode === 'image' ? 'IMAGE_NOT_ON_SITE' : 'TARGET_NOT_ON_SITE' });
    }
    // Pass 2: 'post' fields are resolved to their WordPress post/page (reads only).
    for (const [field, mode] of fields) {
      if (mode !== 'post') continue;
      try {
        call.targets[field] = await resolvePage(ctx, call.urls[field]);
      } catch (error) {
        if (error instanceof ToolRefusal) throw new ToolRefusal(error.code, error.message, { field });
        throw refusal('UPSTREAM_ERROR', undefined, { retryable: true });
      }
    }
  };
}

// ── Bridge version (propose tools) ─────────────────────────────────────────────────────────────────────────────────
/**
 * Every PROPOSE tool needs a KNOWN Odito SEO Bridge version at or above the agent minimum (agent/config.js,
 * minBridgeVersion): an unknown, missing or older version is BRIDGE_REQUIRED, before any page is resolved or any
 * WordPress request is made. Read tools stay lenient (an unknown version is tried). The change service still checks
 * the version a specific change needs (e.g. 1.7.0 to undo an added FAQ).
 */
export function createBridgeVersionCheck({ minVersion = null, isAtLeast = null } = {}) {
  return async function bridgeVersionCheck(ctx, def) {
    if (def.kind !== 'propose') return;
    const min = minVersion || (await import('../config.js')).agentConfig().minBridgeVersion;
    const atLeast = isAtLeast || (await import('../../external_integration/service/seoBridgeVersion.js')).isVersionAtLeast;
    const wp = ctx.connections?.wordpress || {};
    const installed = typeof wp.bridgeVersion === 'string' && wp.bridgeVersion ? wp.bridgeVersion : null;
    if (!wp.bridgeInstalled || !atLeast(installed, min, { unknownIs: false })) {
      throw refusal('BRIDGE_REQUIRED', `Agent changes need the Odito SEO Bridge ${min} or newer on this site, with a known version (installed: ${installed ? String(installed).slice(0, 20) : 'unknown'}).`, { details: { required: min, installed } });
    }
  };
}

// ── limits ─────────────────────────────────────────────────────────────────────────────────────────────────────────
/** Counts from the call log (agent_tool_calls). Injectable for tests. */
async function defaultCounters() {
  const [{ default: AgentToolCall }, { default: AgentUsageCounter, monthPeriod }] = await Promise.all([
    import('../model/AgentToolCall.js'),
    import('../model/AgentUsageCounter.js'),
  ]);
  return {
    callsInRun: (runId) => AgentToolCall.countDocuments({ runId }),
    proposalsSince: (projectId, since) => AgentToolCall.countDocuments({ projectId, kind: { $in: ['propose', 'draft'] }, code: 'OK', createdAt: { $gte: since } }),
    // The monthly plan cap counts from the usage counter (kept 13 months), not from the 30-day call log, so a 31-day month
    // is counted in full. `since` is the start of the UTC month.
    userCallsSince: async (userId, since) => {
      const doc = await AgentUsageCounter.findOne({ scope: 'user_month', key: String(userId), period: monthPeriod(since) }, { toolCalls: 1 }).lean();
      return doc?.toolCalls || 0;
    },
  };
}

const limitRefusal = (name, retryAfterSeconds = null) => refusal('LIMIT_REACHED', undefined, { details: { limit: name, retryAfterSeconds } });

/**
 * Per-run call cap. Runs right after the tool-exists check (before forbidden fields, schema, policy and URL
 * resolution), so a run over its cap never reaches WordPress. Refused calls are logged too, so they count.
 */
export function createRunCapCheck({ config = toolConfig(), counters = null } = {}) {
  let resolved = counters;
  return async function runCapCheck(ctx) {
    if (!ctx.runId) return;
    resolved ||= await defaultCounters();
    if ((await resolved.callsInRun(ctx.runId)) >= config.maxCallsPerRun) throw limitRefusal('calls_per_run');
  };
}

/** Per-project proposal/draft cap per 15 minutes, then the plan allowance. Runs after URL resolution. */
export function createLimitsCheck({ config = toolConfig(), counters = null, getAllowance = null, now = () => new Date() } = {}) {
  let resolved = counters;
  return async function limitsCheck(ctx, def) {
    resolved ||= await defaultCounters();
    const allowanceOf = getAllowance || (await import('../../../config/plans.js')).getAgentAllowance;
    const limit = limitRefusal;
    const t = now();
    if ((def.kind === 'propose' || def.kind === 'draft')
      && (await resolved.proposalsSince(ctx.projectId, new Date(t.getTime() - 15 * 60 * 1000))) >= config.maxProposalsPer15m) {
      throw limit('proposals_per_15_minutes', 15 * 60);
    }
    const allowance = allowanceOf(ctx.plan?.id);
    if (!allowance.allowed) throw limit('plan');
    if (Number.isInteger(allowance.monthlyToolCalls)) {
      const monthStart = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth(), 1));
      if ((await resolved.userCallsSince(ctx.userId, monthStart)) >= allowance.monthlyToolCalls) throw limit('plan_monthly_tool_calls');
    }
  };
}

export default { forbiddenFieldsCheck, createSchemaCheck, createUrlCheck, createRunCapCheck, createBridgeVersionCheck, createLimitsCheck, assertOnSite, findForbiddenField, FORBIDDEN_FIELDS };
