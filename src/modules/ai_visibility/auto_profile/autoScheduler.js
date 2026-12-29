import { schedule } from 'node-cron';
import { LoggerUtil } from '../../../utils/LoggerUtil.js';
import { getAutoConfig } from './config.js';
import { sweep, enqueueRepeats } from './autoRunService.js';

/** Continues automatic AI Visibility jobs every minute (also after a restart) and queues the monthly repeats. Off with the setting. */
const SERVICE = 'AiVisibilityAuto';
let task = null;

export function startAutoVisibilityScheduler() {
  if (!getAutoConfig().enabled) { LoggerUtil.service(SERVICE, 'init', 'disabled'); return null; }
  if (task) return task;
  const guard = (what, fn) => fn().catch((e) => LoggerUtil.error(`${SERVICE}: ${what} failed`, { message: e?.message?.slice(0, 200) }));
  task = schedule('* * * * *', async () => { await guard('repeats', enqueueRepeats); await guard('sweep', sweep); }, { noOverlap: true });
  LoggerUtil.service(SERVICE, 'init', 'scheduled');
  return task;
}

export default { startAutoVisibilityScheduler };
