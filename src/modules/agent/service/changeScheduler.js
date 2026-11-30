import { getChangeService } from './changeService.js';
import { agentConfig } from '../config.js';

/**
 * Periodic sweep for agent changes. Runs once at startup and then every AGENT_CHANGE_SWEEP_INTERVAL_MS (default 60 s):
 *   - expires proposals and unused approvals past their time (the lazy check does the same whenever a change is touched);
 *   - decides changes left executing / rolling_back past their lease, and apply_uncertain changes, by READING the live
 *     value only. It never writes to a site.
 * Safe on several instances: every decision is one conditional update on the change's current status.
 * Opt-out: AGENT_CHANGE_SCHEDULER_ENABLED=false. Same pattern as ai-investigation/service/recoveryScheduler.js.
 */
export async function runAgentChangeSweepOnce(service = getChangeService()) {
  const summary = { expired: 0, recovered: 0 };
  try {
    summary.expired = await service.expireStale();
  } catch (error) {
    console.error('[AGENT_CHANGE] expiry sweep failed:', error.code || error.name);
  }
  try {
    const results = await service.recoverStale();
    summary.recovered = results.filter((r) => !String(r.outcome).startsWith('skipped') && r.outcome !== 'inconclusive').length;
  } catch (error) {
    console.error('[AGENT_CHANGE] recovery sweep failed:', error.code || error.name);
  }
  if (summary.expired || summary.recovered) console.warn(`[AGENT_CHANGE] expired ${summary.expired}, recovered ${summary.recovered}`);
  return summary;
}

export function startAgentChangeScheduler(config = agentConfig()) {
  if (!config.schedulerEnabled) return null;
  runAgentChangeSweepOnce();
  const timer = setInterval(() => { runAgentChangeSweepOnce(); }, config.sweepIntervalMs);
  timer.unref?.();
  return timer;
}

export default { startAgentChangeScheduler, runAgentChangeSweepOnce };
