/**
 * Audit log (task_events) + Socket.IO notifications for weekly tasks. Neither ever throws: a logging or socket problem
 * must not change the outcome of a user action.
 *
 * Socket payloads carry ids, statuses and counts only (room `project-{id}`, same convention as agent/seo-scan events).
 *   weekly_plan:ready    { projectId, planId, weekKey, tasks }
 *   weekly_task:updated  { projectId, planId, taskId, status }
 */
import WeeklyTaskEvent from '../model/WeeklyTaskEvent.js';
import { LoggerUtil } from '../../../utils/LoggerUtil.js';

export const WEEKLY_EVENTS = Object.freeze({ planReady: 'weekly_plan:ready', taskUpdated: 'weekly_task:updated' });

const id = (v) => (v == null ? null : String(v));

export async function recordEvent({ task = null, planId = null, projectId, connectionId = null, type, actor, from = null, to = null, code = null, data = null, at = new Date() }, { Model = WeeklyTaskEvent } = {}) {
  try {
    await Model.create({
      taskId: task?._id ?? null,
      planId: planId ?? task?.planId ?? null,
      projectId: projectId ?? task?.projectId,
      connectionId: connectionId ?? task?.fix?.connectionId ?? null,
      at, actor, type, from, to, code, data,
    });
    return true;
  } catch (error) {
    LoggerUtil.warn?.('weekly_task_event_failed', { type, name: error?.name, code: error?.code });
    return false;
  }
}

export function emitWeekly(kind, payload) {
  try {
    const io = global.io;
    const event = WEEKLY_EVENTS[kind];
    if (!io || !event || !payload?.projectId) return false;
    const safe = kind === 'planReady'
      ? { projectId: id(payload.projectId), planId: id(payload.planId), weekKey: String(payload.weekKey || '').slice(0, 10), tasks: Number(payload.tasks) || 0 }
      : { projectId: id(payload.projectId), planId: id(payload.planId), taskId: id(payload.taskId), status: String(payload.status || '').slice(0, 20) };
    io.to(`project-${safe.projectId}`).emit(event, { ...safe, timestamp: new Date().toISOString() });
    return true;
  } catch {
    return false;
  }
}

export default { recordEvent, emitWeekly, WEEKLY_EVENTS };
