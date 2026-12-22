/**
 * One status for a "Fix with AI" started from WordPress, computed on read from the real records:
 *   the chat's runs (AgentRun), its suggestions (AgentSuggestion), its changes (AgentChange) and, for author & schema
 *   issues, the fix plan of each page (AuthorSchemaFixPlan.pageStatus). Nothing here is stored.
 *
 *   queued | running | awaiting_approval | needs_input | applied | failed | rejected | cancelled
 *
 * Pure: no database access, so every state is unit-tested. Output fields are whitelisted and plain text.
 */
import crypto from 'node:crypto';
import { plainText } from './pluginIssuesService.js';
import { previewOfChange, previewOfPlan } from './pluginFixPreview.js';
import { SITE_ACCESS_CODES } from '../signing/pushErrors.js';

export const FIX_STATUSES = Object.freeze(['queued', 'running', 'awaiting_approval', 'needs_input', 'applied', 'failed', 'rejected', 'cancelled']);
/** A fix in one of these is still going: a second click returns it instead of starting another run. */
export const OPEN_FIX_STATUSES = Object.freeze(['queued', 'running', 'awaiting_approval']);
/** An open suggestion has no expiry of its own; after this it no longer counts as waiting (same as AGENT_PROPOSAL_TTL_HOURS). */
export const SUGGESTION_WAIT_MS = 7 * 24 * 60 * 60 * 1000;

const CHANGE_STATUS = Object.freeze({
  proposed: 'awaiting_approval',
  approved: 'running', executing: 'running', rolling_back: 'running',
  executed: 'applied', verified: 'applied',
  apply_uncertain: 'needs_input', rollback_conflict: 'needs_input',
  failed: 'failed', rejected: 'rejected', expired: 'cancelled', rolled_back: 'cancelled',
});

const PAGE_STATUS = Object.freeze({
  checking: 'running', applying: 'running', ready: 'awaiting_approval', applied_verified: 'applied',
  needs_input: 'needs_input', manual: 'needs_input', needs_review: 'needs_input', no_changes: 'cancelled',
  rolled_back: 'cancelled', failed: 'failed',
});

/** Error codes the plugin branches on; anything else is FIX_FAILED. */
const RUN_ERROR_CODE = Object.freeze({
  WORDPRESS_NOT_CONNECTED: 'NEEDS_WP_CONNECTION', BRIDGE_NOT_INSTALLED: 'NEEDS_BRIDGE', BRIDGE_TOO_OLD: 'NEEDS_BRIDGE',
});
const MESSAGE = Object.freeze({
  NEEDS_WP_CONNECTION: 'Odito is not allowed to apply fixes on this site yet. An administrator can allow it in WordPress under Settings → Odito.',
  NEEDS_BRIDGE: 'The Odito plugin on this site is out of date. Install the latest version, then try again.',
  BUDGET_EXCEEDED: 'Odito\'s AI reached its usage limit for today, so this fix stopped. Try again tomorrow.',
  FIX_FAILED: 'Odito could not finish this fix. Try again, or open it in Odito for details.',
  needs_input: 'Odito needs your answer before it can continue.',
});

const text = (v) => (typeof v === 'string' ? plainText(v) : null); // schema objects are not shown in WordPress
const ACTIVE = ['queued', 'running'];
/** Changes with every new text or plan, so "Apply" can only approve exactly what was on the administrator's screen. */
const versionOf = (...parts) => crypto.createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 32);
const fullText = (raw, shown) => typeof raw === 'string' && !!shown && !shown.endsWith('…');

/**
 * An item that waits for approval carries `decision`: what approving it from WordPress needs (pluginFixDecision.js). It is
 * null when the change cannot be shown there in full; that one is approved in Odito.
 * @returns {{ status, changes: object[], items: object[], pagesDone: number, errorCode: string|null, errorMessage: string|null }}
 */
export function deriveFixStatus({ root, runs = [], changes = [], suggestions = [], authorPlans = [], now = new Date(), deciding = null }) {
  const items = [];
  const changeIds = new Set(changes.map((c) => String(c._id)));
  const pageOfChange = new Map(suggestions.filter((s) => s.changeId).map((s) => [String(s.changeId), s.pageUrl]));

  for (const s of suggestions) {
    if (s.changeId && changeIds.has(String(s.changeId))) continue; // its change says where it stands
    let status = 'awaiting_approval';
    if (['accepted', 'accepted_manual'].includes(s.status)) status = 'needs_input';
    else if (now.getTime() - new Date(s.createdAt).getTime() > SUGGESTION_WAIT_MS) status = 'cancelled';
    const index = s.chosenIndex ?? (s.candidates.length - 1);
    const picked = s.candidates?.[index];
    const after = text(picked?.value);
    const decision = status === 'awaiting_approval' && fullText(picked?.value, after)
      ? { kind: 'suggestion', id: String(s._id), index, version: versionOf(s.field, s.pageUrl, s.imageUrl ?? null, s.currentValue ?? null, index, picked.value), canReject: true } : null;
    items.push({ at: s.updatedAt || s.createdAt, field: s.field, page_url: s.pageUrl, image_url: s.imageUrl ?? null, before: text(s.currentValue), after, status, decision });
  }
  for (const c of changes) {
    // An image change targets the image file: show the page it was suggested for.
    const page = c.target?.type === 'attachment' ? (pageOfChange.get(String(c._id)) || root.origin?.pageUrl || null) : c.target?.url;
    const status = CHANGE_STATUS[c.status] || 'needs_input';
    const after = text(c.after);
    const preview = status === 'awaiting_approval' && after === null ? previewOfChange(c) : null;
    const decision = status === 'awaiting_approval' && (fullText(c.after, after) || preview)
      ? { kind: 'change', id: String(c._id), version: versionOf(c.fingerprint), canReject: true } : null;
    items.push({
      at: c.updatedAt || c.createdAt, field: c.target?.field ?? c.tool, page_url: page ?? null, image_url: c.target?.type === 'attachment' ? c.target.url ?? null : null,
      before: text(c.before), after, status, site: c.target?.type === 'site', preview, note: c.review?.humanRequired ? plainText(c.review.note) || 'A person must read this before it is applied.' : null, decision,
    });
  }
  for (const p of authorPlans) {
    const status = PAGE_STATUS[p.pageStatus];
    if (!status) continue;
    const preview = status === 'awaiting_approval' ? previewOfPlan(p.plan) : null;
    const decision = preview && p.id && p.plan.fingerprint
      ? { kind: 'plan', id: p.id, fingerprint: p.plan.fingerprint, planStatus: p.plan.status, version: versionOf(p.id, p.plan.fingerprint), canReject: false } : null;
    items.push({ at: p.updatedAt || p.createdAt, field: root.origin?.issueCode ?? 'author_schema', page_url: p.pageUrl ?? null, before: null, after: null, status, preview, decision });
  }
  items.sort((a, b) => new Date(a.at || 0) - new Date(b.at || 0));

  const active = runs.filter((r) => ACTIVE.includes(r.status));
  const last = runs[runs.length - 1] || root;
  const has = (s) => items.some((i) => i.status === s);
  let status; let errorCode = null; let errorMessage = null;
  if (deciding?.busy) status = 'running'; // Apply or Reject was pressed in WordPress and is being carried out
  else if (active.length) status = active.some((r) => r.status === 'running') ? 'running' : 'queued';
  else if (has('awaiting_approval')) status = 'awaiting_approval';
  else if (has('running')) status = 'running';
  else if (has('needs_input')) status = 'needs_input';
  else if (has('applied')) status = 'applied';
  else if (items.length) status = items[items.length - 1].status; // failed, rejected or cancelled: the newest one
  else if (last.status === 'cancelled') status = 'cancelled';
  // Finished without proposing anything: the agent asked a question or explained why nothing changes. The answer is in Odito.
  else if (last.status === 'completed') status = 'needs_input';
  else status = 'failed';

  if (status === 'failed') {
    errorCode = last.stopReason === 'daily_token_cap' ? 'BUDGET_EXCEEDED' : (RUN_ERROR_CODE[last.error?.code] || 'FIX_FAILED');
    // Odito could not use the site (blocked, wrong clock...): that text is written for the site's owner, so it is passed on.
    const failedChange = changes.filter((c) => c.status === 'failed').sort((a, b) => new Date(b.updatedAt || 0) - new Date(a.updatedAt || 0))[0];
    const problem = [failedChange?.error, last.error].find((e) => SITE_ACCESS_CODES.includes(e?.code) || e?.code === 'LIVE_VALUE_CHANGED');
    if (problem) { errorCode = problem.code; errorMessage = plainText(problem.message, 400)?.replace(/^I can't make these changes yet\. /, '') ?? MESSAGE.FIX_FAILED; }
  }
  // The last Apply or Reject from WordPress was refused; the change still waits, so the reason is shown next to it.
  if (status === 'awaiting_approval' && deciding?.error) { errorCode = 'DECISION_FAILED'; errorMessage = plainText(deciding.error.message, 400); }
  const applied = items.filter((i) => i.status === 'applied');
  const total = root.origin?.totalPages || 1;
  return {
    status,
    changes: items.map(({ field, page_url, before, after, status: s, image_url: image, preview, note, decision }) => ({
      field: String(field), page_url, before, after, status: s,
      ...(image ? { image_url: image } : {}),
      ...(preview ? { preview } : {}),
      ...(note ? { note } : {}),
      ...(decision && status === 'awaiting_approval' ? { decision: { item: `${decision.kind}-${decision.id}`, version: decision.version, can_reject: decision.canReject } } : {}),
    })),
    items,
    pagesDone: applied.some((i) => i.site) ? total : Math.min(total, new Set(applied.map((i) => i.page_url)).size),
    errorCode,
    errorMessage: errorMessage ?? (errorCode ? MESSAGE[errorCode] : (status === 'needs_input' ? MESSAGE.needs_input : null)),
  };
}

export default { deriveFixStatus, FIX_STATUSES, OPEN_FIX_STATUSES };
