/**
 * Agent settings and side data for the agent UI (Phase 5). Every handler runs after `auth` and
 * `validateProjectAccess()` and uses ONLY req.projectId / req.project / req.user.
 *
 *   GET  /agent/tools                    what the agent can do on this project, with a reason per unavailable tool
 *   GET  /agent/policies                 per-tool "ask" | "never" (absent = "ask")
 *   PUT  /agent/policies                 { tool, mode } or { policies: { [tool]: mode } }; "auto" is refused (400)
 *   GET  /agent/review-drafts            the agent's review reply drafts (default: open drafts only)
 *   POST /agent/review-drafts/:id/discard
 */
import mongoose from 'mongoose';
import ReviewReplyDraft from '../model/ReviewReplyDraft.js';
import { getToolPolicyStore, ToolPolicyError } from '../service/toolPolicyService.js';
import { TOOL_POLICY_MODES } from '../model/AgentToolPolicy.js';
import { buildToolContext } from '../tools/context.js';
import { agentConfig } from '../config.js';
import { LoggerUtil } from '../../../utils/LoggerUtil.js';

const fail = (res, status, code, message) => res.status(status).json({ success: false, code, message });
const id = (v) => (v == null ? null : String(v));

/** Turns registry.describeTools() rows + the Bridge status into the UI's availability list. Pure; exported for tests. */
export function toToolAvailability(rows, ctx, { minBridgeVersion, isAtLeast }) {
  const wp = ctx.connections.wordpress || {};
  const bridgeOk = !!wp.bridgeInstalled && isAtLeast(wp.bridgeVersion, minBridgeVersion, { unknownIs: false });
  return rows.map((r) => {
    let reason = null; let connection = null;
    if (r.state === 'TOOL_DISABLED') reason = 'TOOL_DISABLED';
    else if (r.state === 'NOT_AVAILABLE') {
      if (r.missing.includes('wordpress') || (r.missing.includes('bridge') && !wp.connected)) { reason = 'NOT_CONNECTED'; connection = 'wordpress'; }
      else if (r.missing.includes('bridge')) reason = 'BRIDGE_REQUIRED';
      else if (r.missing.includes('search_console')) { reason = 'NOT_CONNECTED'; connection = 'search_console'; }
      else if (r.missing.includes('business_profile')) { reason = 'NOT_CONNECTED'; connection = 'business_profile'; }
      else reason = 'PLAN_NOT_ALLOWED';
    } else if (r.kind === 'propose' && !bridgeOk) reason = 'BRIDGE_REQUIRED';
    return { name: r.name, kind: r.kind, risk: r.risk, requires: r.requires, policy: r.policy, available: reason === null, reason, connection };
  });
}

/**
 * GET /:projectId/agent/capabilities: the capability registry, plus this project's site conditions read from its open audit
 * findings (a capability with notFixableSources / needsInputWhenMissing): `site: { fixable, needsInput, reason, manual }`.
 * A finding whose Organization entity is printed by the theme or a code snippet is not fixable by Odito: the On-Page list shows
 * the manual steps instead of "Fix with AI". No live page is fetched here; the agent re-checks the live site before proposing.
 */
export async function getCapabilitiesHandler(req, res) {
  const { capabilitiesForClient } = await import('../capabilities.js');
  const capabilities = capabilitiesForClient();
  try {
    const conditional = capabilities.filter((c) => c.notFixableSources.length || c.needsInputWhenMissing.length);
    if (conditional.length && req.project?._id) {
      const [{ default: mongoose }, { organizationManualSteps }, { entitySourceLabel, rankMathOrganizationId }] = await Promise.all([
        import('mongoose'),
        import('../../external_integration/schemaFix/organizationGuidance.js'),
        import('../../schema-evidence/organizationEntitiesClient.js'),
      ]);
      const codes = conditional.flatMap((c) => c.issueCodes);
      const rows = await mongoose.connection.db.collection('seo_page_issues')
        .find({ projectId: new mongoose.Types.ObjectId(String(req.project._id)), status: 'open', issue_code: { $in: codes } }, { projection: { issue_code: 1, context: 1, page_url: 1 } })
        .limit(200).toArray();
      for (const c of conditional) {
        const orgs = rows.filter((r) => c.issueCodes.includes(r.issue_code) && r.context?.organization).map((r) => ({ ...r.context.organization, url: r.page_url }));
        if (!orgs.length) continue; // audited before sources were recorded: unknown, the agent checks the live site
        // A theme / snippet entity under Rank Math's own @id (<home>/#organization) is the same entity: Rank Math completes it.
        const foreign = orgs.find((o) => c.notFixableSources.includes(o.source) && !(o.source !== 'yoast' && o.entity_id && o.entity_id === rankMathOrganizationId(o.url)));
        const missing = [...new Set(orgs.flatMap((o) => o.missing || []))];
        if (foreign) {
          c.site = {
            fixable: false, needsInput: false,
            reason: `The Organization schema is printed by ${entitySourceLabel(foreign.source)}, not by your SEO plugin, so Odito cannot change it.`,
            manual: organizationManualSteps({ provider: foreign.source === 'yoast' ? 'yoast' : 'rank_math', missing, foreign: foreign.source === 'yoast' ? null : { source: foreign.source, id: foreign.entity_id, types: foreign.types }, personBy: foreign.seo_plugin_person }),
          };
        } else {
          c.site = { fixable: true, needsInput: missing.some((f) => c.needsInputWhenMissing.includes(f)) || orgs.some((o) => o.status === 'missing' && o.seo_plugin_person), reason: null, manual: [] };
        }
      }
    }
  } catch (error) {
    console.warn('[AGENT] capability site conditions unavailable:', error?.message);
  }
  return res.json({ success: true, data: { capabilities } });
}

export async function getToolsHandler(req, res) {
  try {
    const [{ getToolRegistry }, { isVersionAtLeast, getLatestBridgeVersion }] = await Promise.all([
      import('../tools/registry.js'),
      import('../../external_integration/service/seoBridgeVersion.js'),
    ]);
    const ctx = await buildToolContext({ project: req.project, user: req.user, runId: null });
    const registry = await getToolRegistry();
    const minBridgeVersion = agentConfig().minBridgeVersion;
    const tools = toToolAvailability(await registry.describeTools(ctx), ctx, { minBridgeVersion, isAtLeast: isVersionAtLeast });
    const wp = ctx.connections.wordpress;
    let latestVersion = null;
    try { latestVersion = getLatestBridgeVersion(); } catch { /* source not on this server */ }
    return res.json({
      success: true,
      data: {
        // The site's platform (connection > address > crawl generator), so the UI offers the right connection.
        site: { platform: ctx.site?.platform || 'unknown', platformSource: ctx.site?.platformSource || 'none' },
        connections: {
          wordpress: { connected: !!wp.connected },
          wix: { connected: !!ctx.connections.wix?.connected, saved: !!ctx.connections.wix?.saved, homepageUrl: ctx.connections.wix?.homepageUrl || null },
          searchConsole: { connected: !!ctx.connections.searchConsole.connected },
          businessProfile: { connected: !!ctx.connections.businessProfile.connected },
        },
        bridge: {
          installed: !!wp.bridgeInstalled,
          version: wp.bridgeVersion || null,
          requiredVersion: minBridgeVersion,
          latestVersion,
          ok: !!wp.bridgeInstalled && isVersionAtLeast(wp.bridgeVersion, minBridgeVersion, { unknownIs: false }),
          downloadPath: '/wordpress/plugin/seo-bridge/download',
        },
        tools,
      },
    });
  } catch (error) {
    LoggerUtil.error('agent_tools_failed', { message: error?.message });
    return fail(res, 500, 'INTERNAL_ERROR', 'Could not load what the agent can do.');
  }
}

export async function getPoliciesHandler(req, res) {
  try {
    const TOOL_DEFINITIONS = (await (await import('../tools/registry.js')).getToolRegistry()).catalog();
    const map = await getToolPolicyStore().getPolicies(req.projectId);
    const policies = TOOL_DEFINITIONS.map((d) => ({ tool: d.name, kind: d.kind, mode: map.get(d.name) || 'ask' }));
    return res.json({ success: true, data: { modes: [...TOOL_POLICY_MODES], policies } });
  } catch (error) {
    LoggerUtil.error('agent_policies_failed', { message: error?.message });
    return fail(res, 500, 'INTERNAL_ERROR', 'Could not load the agent settings.');
  }
}

export async function putPoliciesHandler(req, res) {
  try {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const entries = body.policies && typeof body.policies === 'object' ? Object.entries(body.policies) : [[body.tool, body.mode]];
    if (!entries.length || entries.length > 50) return fail(res, 400, 'INVALID_POLICY', 'Send { tool, mode } or { policies: { tool: mode } }.');
    const TOOL_DEFINITIONS = (await (await import('../tools/registry.js')).getToolRegistry()).catalog();
    const known = new Set(TOOL_DEFINITIONS.map((d) => d.name));
    // Validate everything first: nothing is stored unless every entry is valid ("auto" included).
    for (const [tool, mode] of entries) {
      if (typeof tool !== 'string' || !known.has(tool)) return fail(res, 400, 'UNKNOWN_TOOL', 'There is no agent tool with that name.');
      if (mode === 'auto') return fail(res, 400, 'INVALID_POLICY', 'Automatic execution is not available: every change needs your approval.');
      if (!TOOL_POLICY_MODES.includes(mode)) return fail(res, 400, 'INVALID_POLICY', `mode must be one of ${TOOL_POLICY_MODES.join(', ')}.`);
    }
    const store = getToolPolicyStore();
    for (const [tool, mode] of entries) await store.setPolicy({ projectId: req.projectId, tool, mode, userId: req.user?._id || null });
    return getPoliciesHandler(req, res);
  } catch (error) {
    if (error instanceof ToolPolicyError) return fail(res, 400, error.code, error.message);
    LoggerUtil.error('agent_policies_put_failed', { message: error?.message });
    return fail(res, 500, 'INTERNAL_ERROR', 'Could not save the agent settings.');
  }
}

export function toPublicDraft(d) {
  return {
    id: id(d._id), reviewId: id(d.reviewId), googleReviewId: d.googleReviewId ?? null, text: d.text, reason: d.reason ?? null,
    status: d.status, revisions: d.revisions ?? 0, runId: id(d.runId), createdAt: d.createdAt ?? null, updatedAt: d.updatedAt ?? null,
    postedAt: d.postedAt ?? null, discardedAt: d.discardedAt ?? null, expiresAt: d.expiresAt ?? null,
  };
}

export async function listDraftsHandler(req, res) {
  try {
    const status = ['draft', 'posted', 'discarded', 'all'].includes(req.query.status) ? req.query.status : 'draft';
    const filter = { projectId: new mongoose.Types.ObjectId(String(req.projectId)), ...(status === 'all' ? {} : { status }) };
    const rows = await ReviewReplyDraft.find(filter).sort({ updatedAt: -1 }).limit(100).lean();
    // The review each draft answers (rating, text, author shown by the UI; no other review data).
    const { default: Review } = await import('../../app_user/model/BusinessProfileReview.js');
    const reviews = rows.length ? await Review.find({ _id: { $in: rows.map((r) => r.reviewId) }, project_id: filter.projectId }, {
      google_review_id: 1, star_rating: 1, comment: 1, reviewer_name: 1, review_create_time: 1, reply: 1,
    }).lean() : [];
    const byId = new Map(reviews.map((r) => [String(r._id), r]));
    const drafts = rows.map((d) => {
      const r = byId.get(String(d.reviewId));
      return { ...toPublicDraft(d), review: r ? {
        googleReviewId: r.google_review_id, rating: r.star_rating, comment: r.comment || '', reviewerName: r.reviewer_name || 'Anonymous',
        createdAt: r.review_create_time, hasReply: !!(r.reply?.comment && String(r.reply.comment).trim()),
      } : null };
    });
    return res.json({ success: true, data: { drafts } });
  } catch (error) {
    LoggerUtil.error('agent_drafts_failed', { message: error?.message });
    return fail(res, 500, 'INTERNAL_ERROR', 'Could not load the reply drafts.');
  }
}

export async function discardDraftHandler(req, res) {
  try {
    const { draftId } = req.params;
    if (!mongoose.isValidObjectId(draftId)) return fail(res, 404, 'DRAFT_NOT_FOUND', 'Draft not found.');
    const projectId = new mongoose.Types.ObjectId(String(req.projectId));
    const done = await ReviewReplyDraft.findOneAndUpdate(
      { _id: draftId, projectId, status: 'draft' },
      { $set: { status: 'discarded', discardedAt: new Date(), discardedBy: req.user?._id || null } },
      { returnDocument: 'after' },
    ).lean();
    if (done) return res.json({ success: true, data: { draft: toPublicDraft(done) } });
    const exists = await ReviewReplyDraft.findOne({ _id: draftId, projectId }).lean();
    if (!exists) return fail(res, 404, 'DRAFT_NOT_FOUND', 'Draft not found.');
    return fail(res, 409, 'DRAFT_NOT_OPEN', `This draft is already ${exists.status}.`);
  } catch (error) {
    LoggerUtil.error('agent_draft_discard_failed', { message: error?.message });
    return fail(res, 500, 'INTERNAL_ERROR', 'Could not discard the draft.');
  }
}

export default { getToolsHandler, getPoliciesHandler, putPoliciesHandler, listDraftsHandler, discardDraftHandler, toToolAvailability, toPublicDraft };
