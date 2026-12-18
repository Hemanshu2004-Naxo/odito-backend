/**
 * Weekly plan after an audit — when a project's full audit finishes, this week's plan is made automatically, so the
 * owner never has to press "Generate now".
 *
 * Called once per finished audit by the jobs chaining engine (only the call that won the crawl_status 'completed'
 * transition, AFTER the audit_runs snapshot the plan reads is captured). Never throws and never blocks the pipeline.
 *
 * One plan per week still holds: generatePlan's (projectId, weekKey) claim returns the existing plan unchanged when
 * this week already has one (a failed plan is retried). Kill switch: WEEKLY_TASKS_AUTO_ON_AUDIT=false.
 */
import mongoose from 'mongoose';
import { LoggerUtil } from '../../../utils/LoggerUtil.js';
import { weeklyConfig } from '../config.js';
import { getGenerator } from './generator.js';

export const autoOnAuditEnabled = (env = process.env) => env.WEEKLY_TASKS_AUTO_ON_AUDIT !== 'false';

/**
 * @returns {Promise<{ status: 'created'|'exists'|'off'|'skipped'|'failed', planId?: string, code?: string }>}
 */
export async function generateAfterAudit(projectId, { generator = null, config = weeklyConfig(), env = process.env, log = LoggerUtil } = {}) {
  if (!config.enabled || !autoOnAuditEnabled(env)) return { status: 'off' };
  if (!projectId || !mongoose.isValidObjectId(String(projectId))) return { status: 'skipped', code: 'INVALID_PROJECT' };
  try {
    const out = await (generator || getGenerator()).generatePlan({ projectId: String(projectId), trigger: 'audit', userId: null });
    const planId = out?.plan?._id ? String(out.plan._id) : undefined;
    log.info?.('weekly_plan_after_audit', { projectId: String(projectId), planId, created: !!out?.created, tasks: out?.tasks?.length ?? null });
    return { status: out?.created ? 'created' : 'exists', planId };
  } catch (error) {
    // GENERATION_IN_PROGRESS: someone else is making this week's plan right now — nothing to do.
    const code = error?.code || 'GENERATION_FAILED';
    if (code === 'NOT_FOUND') return { status: 'skipped', code }; // project deleted meanwhile
    if (code !== 'GENERATION_IN_PROGRESS') log.warn?.('weekly_plan_after_audit_failed', { projectId: String(projectId), code });
    return { status: code === 'GENERATION_IN_PROGRESS' ? 'exists' : 'failed', code };
  }
}

export default { generateAfterAudit, autoOnAuditEnabled };
