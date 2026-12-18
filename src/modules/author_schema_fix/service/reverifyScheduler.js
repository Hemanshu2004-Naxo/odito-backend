/**
 * Author & Schema Auto-Fix: automatic re-checks. A check that could not decide (the crawl failed, timed out or saw an
 * older copy of the page) schedules a retry on its plan (verification.nextRetryAt, backoff 2 / 10 / 30 min, 3 retries;
 * see fixPlanService). This scheduler runs the due ones once a minute. Nothing here writes to a site on its own: a
 * re-check reads the page; it rolls back only what the check itself would (a fix that was never verified and whose
 * audit rule still fails on a fresh crawl of the page as it is now).
 *
 * AUTHOR_FIX_REVERIFY_SCHEDULER=off turns it off (on by default).
 */
import wordPressService from '../../external_integration/service/wordPressService.js';
import { reverifyDuePlans } from './fixPlanService.js';

const INTERVAL_MS = 60_000;
let timer = null;
let running = false;

/** The plan's WordPress connection, only while it is still the connection the fix was written through. */
export async function connectionForPlan(plan, deps = {}) {
  const service = deps.wordPressService || wordPressService;
  const connection = await service.getHydratedConnectionOrThrow(plan.projectId);
  const id = connection?._id || connection?.id || null;
  if (id && plan.connectionId && String(id) !== String(plan.connectionId)) {
    throw new Error('the project is now connected to another WordPress site');
  }
  return connection;
}

export async function runDueChecksOnce(deps = {}) {
  if (running) return [];
  running = true;
  try {
    return await reverifyDuePlans({ resolveConnection: (plan) => connectionForPlan(plan, deps) }, deps);
  } catch (error) {
    console.error(`[AUTHOR-FIX] scheduled re-checks failed: ${String(error?.message || error).slice(0, 300)}`);
    return [];
  } finally {
    running = false;
  }
}

export function startAuthorFixReverifyScheduler({ intervalMs = INTERVAL_MS, env = process.env } = {}) {
  if (String(env.AUTHOR_FIX_REVERIFY_SCHEDULER || 'on').toLowerCase() === 'off') {
    console.log('[AUTHOR-FIX] automatic re-check scheduler is off (AUTHOR_FIX_REVERIFY_SCHEDULER=off)');
    return null;
  }
  if (timer) return timer;
  timer = setInterval(() => { runDueChecksOnce(); }, intervalMs);
  timer.unref?.();
  return timer;
}

export function stopAuthorFixReverifyScheduler() {
  if (timer) clearInterval(timer);
  timer = null;
}

export default { startAuthorFixReverifyScheduler, stopAuthorFixReverifyScheduler, runDueChecksOnce, connectionForPlan };
