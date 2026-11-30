/**
 * Crash/restart recovery for agent runs (same pattern as the investigation and agent-change schedulers). Runs once at
 * startup and then every AGENT_RUN_RECOVERY_INTERVAL_MS (default 60 s): a running run whose lease expired, or a queued
 * run that never started, becomes "interrupted". It never resumes a run and never calls the model or a tool.
 * Safe on several instances (each change is one conditional update). Opt-out: AGENT_RUN_RECOVERY_ENABLED=false.
 */
import { agentRunConfig } from '../config.js';
import { getAgentRunner } from './agentRunner.js';

export async function runAgentRunRecoveryOnce(runner = null) {
  try {
    const r = runner || await getAgentRunner();
    const count = await r.recoverInterrupted();
    if (count) console.warn(`[AGENT_RUNS] marked ${count} interrupted run(s)`);
    return count;
  } catch (error) {
    console.error('[AGENT_RUNS] recovery failed:', error.message);
    return 0;
  }
}

export function startAgentRunRecoveryScheduler(config = agentRunConfig()) {
  if (!config.recoveryEnabled) return null;
  runAgentRunRecoveryOnce();
  const timer = setInterval(() => { runAgentRunRecoveryOnce(); }, config.recoveryIntervalMs);
  timer.unref?.();
  return timer;
}

export default { startAgentRunRecoveryScheduler, runAgentRunRecoveryOnce };
