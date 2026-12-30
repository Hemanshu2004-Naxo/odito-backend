import { schedule } from 'node-cron';
import { LoggerUtil } from '../../../utils/LoggerUtil.js';
import { getAutoConfig, autoOnAtAll } from './config.js';
import { sweep, enqueueRepeats, enqueueListed } from './autoRunService.js';

/** Continues automatic AI Visibility jobs every minute (also after a restart) and queues the monthly repeats. Off with the settings. */
const SERVICE = 'AiVisibilityAuto';
let task = null;

export function startAutoVisibilityScheduler() {
  const config = getAutoConfig();
  if (!autoOnAtAll(config)) { LoggerUtil.service(SERVICE, 'init', 'disabled'); return null; }
  if (task) return task;
  const guard = (what, fn) => fn().catch((e) => LoggerUtil.error(`${SERVICE}: ${what} failed`, { message: e?.message?.slice(0, 200) }));
  task = schedule('* * * * *', async () => { await guard('launch list', enqueueListed); await guard('repeats', enqueueRepeats); await guard('sweep', sweep); }, { noOverlap: true });
  LoggerUtil.service(SERVICE, 'init', config.enabled ? `scheduled for all new projects and ${config.projects.length} listed one(s)` : `scheduled for ${config.projects.length} listed project(s) only`);
  return task;
}

export default { startAutoVisibilityScheduler };
