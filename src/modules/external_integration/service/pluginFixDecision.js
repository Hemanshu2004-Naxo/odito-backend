/**
 * "Apply" / "Reject" pressed by an administrator in WordPress: takes ONE waiting change of a fix through the SAME services
 * the owner's click in Odito uses. Nothing here writes to the site itself.
 *
 *   suggestion   suggestionService.choose (-> a proposed AgentChange), then as below
 *   change       changeService.approve + execute, or reject
 *   plan         fixPlanService.approvePlan + applyPlan (author & schema fixes; they have no "reject")
 *
 * Approving in Odito keeps working. The services' own atomic steps decide who was first: the later click changes nothing.
 *
 * Runs in the background: applying makes Odito call the same WordPress site that is still waiting for our answer, which a
 * host with few PHP workers cannot serve at once. Progress and the last refusal are kept in this process's memory only
 * (ONE BACKEND PROCESS, like the lock in pluginFixService.js); after a restart the stored records still say where it stands.
 */
import { plainText } from './pluginIssuesService.js';
import { recheckAfterChange, recheckAfterAuthorFix } from './pluginFixRecheck.js';
import { LoggerUtil } from '../../../utils/LoggerUtil.js';

const KEEP_ERROR_MS = 60 * 60 * 1000;
/** Someone else decided first (usually in Odito): the fix's own status says what happened, so this is not an error. */
const DECIDED_ELSEWHERE = new Set(['NOT_APPROVABLE', 'NOT_REJECTABLE', 'NOT_EXECUTABLE', 'APPROVAL_NOT_USABLE', 'APPROVAL_USED', 'ALREADY_CHOSEN', 'PROPOSAL_EXPIRED', 'PLAN_NOT_APPROVABLE', 'PLAN_NOT_APPLICABLE', 'PLAN_CHANGED_CONCURRENTLY']);

export const decisionDeps = {
  suggestions: async () => (await import('../../agent/service/suggestionService.js')).getSuggestionService(),
  changes: async () => (await import('../../agent/service/changeService.js')).getChangeService(),
  plans: async () => (await import('../../author_schema_fix/service/fixPlanService.js')).default,
  planTask: async (projectId, planId) => {
    const [{ default: Plan }, { default: Task }] = await Promise.all([import('../../author_schema_fix/model/AuthorSchemaFixPlan.js'), import('../../tasks/model/Task.js')]);
    const plan = await Plan.findOne({ _id: planId, projectId }, { taskId: 1 }).lean();
    return plan ? Task.findOne({ _id: plan.taskId, projectId, isDeleted: { $ne: true } }) : null;
  },
  planConnection: async (task) => (await import('../../author_schema_fix/service/fixTasks.js')).resolveTarget(task),
  recheckAfterChange,
  recheckAfterAuthorFix,
};

const states = new Map(); // run id -> { busy } | { error: { code, message }, at }

/** @returns {{ busy: boolean, error: { code, message }|null }} */
export function decisionState(runId) {
  const s = states.get(String(runId));
  if (s?.error && Date.now() - s.at > KEEP_ERROR_MS) { states.delete(String(runId)); return { busy: false, error: null }; }
  return { busy: s?.busy === true, error: s?.error ?? null };
}

async function decide({ projectId, project, owner, item, decision, wpUser }) {
  const userId = owner._id;
  const via = { source: 'wordpress', wpUser };
  if (item.kind === 'plan') {
    const task = await decisionDeps.planTask(projectId, item.id);
    if (!task) return;
    const plans = await decisionDeps.plans();
    const ids = { planId: item.id, projectId, taskId: task._id };
    const connection = await decisionDeps.planConnection(task);
    if (item.planStatus !== 'approved') await plans.approvePlan({ ...ids, userId, fingerprint: item.fingerprint });
    const result = await plans.applyPlan({ ...ids, connection, userId });
    if (result.code === 'PLAN_CHANGED') throw Object.assign(new Error('The page changed since this fix was prepared, so nothing was applied. Read the updated change and apply it again.'), { code: 'PLAN_CHANGED' });
    decisionDeps.recheckAfterAuthorFix({ projectId, taskId: task._id, pageUrl: task.pageUrl, pageStatus: result.plan?.pageStatus });
    return;
  }

  let changeId = item.id;
  if (item.kind === 'suggestion') {
    // By index: a different text written meanwhile (in Odito) is refused, never applied in place of the one that was read.
    const chosen = await (await decisionDeps.suggestions()).choose({ projectId, suggestionId: item.id, index: item.index, project, user: owner });
    if (!chosen?.changeId) return; // copy-and-paste only: the status explains it
    changeId = String(chosen.changeId);
  }
  const changes = await decisionDeps.changes();
  const args = { projectId, changeId, userId, via };
  if (decision === 'reject') { await changes.reject(args); return; }
  await changes.approve(args);
  decisionDeps.recheckAfterChange(await changes.execute(args));
}

/**
 * Starts one decision. @returns {Promise<void>|null} null when one is already running for this fix.
 * The promise never rejects; the caller does not wait for it.
 */
export function startDecision(runId, input) {
  const key = String(runId);
  if (states.get(key)?.busy) return null;
  states.set(key, { busy: true });
  const log = { runId: key, projectId: String(input.projectId), item: `${input.item.kind}-${input.item.id}`, decision: input.decision, wpUserId: input.wpUser?.id ?? null };
  LoggerUtil.info('plugin_fix_decision', log);
  return Promise.resolve().then(() => decide(input)).then(
    () => { states.delete(key); },
    (error) => {
      LoggerUtil.warn('plugin_fix_decision_failed', { ...log, code: error?.code, message: error?.message });
      if (DECIDED_ELSEWHERE.has(error?.code)) { states.delete(key); return; }
      // Errors with a code are written for the site's owner; anything else stays internal.
      const message = (error?.code && Number(error?.statusCode ?? error?.status ?? 422) < 500 ? plainText(error.message, 400) : null) || 'Odito could not finish this just now. Nothing was approved; try again.';
      states.set(key, { error: { code: error?.code ?? 'DECISION_FAILED', message }, at: Date.now() });
    },
  );
}

export default { startDecision, decisionState };
