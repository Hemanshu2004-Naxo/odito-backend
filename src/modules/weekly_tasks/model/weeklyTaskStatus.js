/**
 * Weekly task status machine (design §3). Pure: no database access.
 *
 *   auto:    suggested ─► approved ─► applied ─► verified ─► done
 *   diy/dev: suggested ─► in_progress ─────────► verified ─► done
 *   open ─► skipped | snoozed            (snoozed ─► suggested when the snooze ends)
 *   approved | applied ─► failed         (definite: nothing written)   failed ─► approved (retry) | suggested
 *   applied | verified ─► rolled_back    (undo)                        rolled_back ─► suggested (propose again)
 *   applied ─► approved                  (a change re-approved after a definite failure of another change in the task)
 *   in_progress ─► suggested             (owner un-marks)
 *   verified | in_progress | applied ─► done
 *   verified ─► in_progress | applied    (a later check found it no longer holds)
 */
export const TASK_TYPES = Object.freeze(['auto', 'diy', 'dev']);

export const WEEKLY_TASK_STATUSES = Object.freeze([
  'suggested', 'approved', 'applied', 'in_progress', 'verified', 'done',
  'skipped', 'snoozed', 'failed', 'rolled_back',
]);

/** Statuses that still need the owner's attention this week. */
export const OPEN_STATUSES = Object.freeze(['suggested', 'approved', 'applied', 'in_progress', 'failed']);
export const CLOSED_STATUSES = Object.freeze(['verified', 'done', 'skipped', 'rolled_back']);

const T = {
  suggested: ['approved', 'in_progress', 'skipped', 'snoozed'],
  approved: ['applied', 'failed', 'suggested', 'skipped'],
  applied: ['verified', 'failed', 'rolled_back', 'done', 'approved'],
  in_progress: ['verified', 'done', 'suggested', 'skipped'],
  verified: ['done', 'rolled_back', 'in_progress', 'applied'],
  done: [],
  skipped: [],
  snoozed: ['suggested'],
  failed: ['approved', 'suggested', 'skipped'],
  rolled_back: ['suggested'],
};
export const WEEKLY_TASK_TRANSITIONS = Object.freeze(Object.fromEntries(Object.entries(T).map(([k, v]) => [k, Object.freeze(v)])));

/** Statuses a task of this type can ever be in. auto tasks are never in_progress; diy/dev tasks are never approved/applied. */
const ALLOWED_BY_TYPE = {
  auto: new Set(['suggested', 'approved', 'applied', 'verified', 'done', 'skipped', 'snoozed', 'failed', 'rolled_back']),
  diy: new Set(['suggested', 'in_progress', 'verified', 'done', 'skipped', 'snoozed']),
  dev: new Set(['suggested', 'in_progress', 'verified', 'done', 'skipped', 'snoozed']),
};

export class WeeklyTaskError extends Error {
  constructor(code, statusCode, message, details = {}) {
    super(message);
    this.name = 'WeeklyTaskError';
    this.code = code;
    this.statusCode = statusCode;
    this.details = details;
  }
}

export function canTransition(type, from, to) {
  if (!TASK_TYPES.includes(type)) return false;
  if (!ALLOWED_BY_TYPE[type].has(from) || !ALLOWED_BY_TYPE[type].has(to)) return false;
  return (WEEKLY_TASK_TRANSITIONS[from] || []).includes(to);
}

/** Throws INVALID_TRANSITION (409) unless the move is allowed for this task type. */
export function assertTransition(type, from, to) {
  if (!canTransition(type, from, to)) {
    throw new WeeklyTaskError('INVALID_TRANSITION', 409, `A ${type} task cannot go from ${from} to ${to}.`, { type, from, to });
  }
}

/**
 * The status an auto task should show, derived from the statuses of its AgentChanges (the write ledger is the source
 * of truth for what happened on the site; the weekly task only mirrors it). Returns null when the changes say nothing
 * new (no changes yet, all still proposed/expired/rejected).
 *
 * Rules (design §3 "Mapping from AgentChange"):
 *   any executing | executed | verified | apply_uncertain | rolling_back | rollback_conflict -> applied
 *     (unless every written change was rolled back -> rolled_back)
 *   else any approved -> approved
 *   else any failed -> failed
 */
export function statusFromChanges(changes = []) {
  const list = changes.filter(Boolean);
  if (!list.length) return null;
  const s = (c) => c.status;
  const written = list.filter((c) => ['executing', 'executed', 'verified', 'apply_uncertain', 'rolling_back', 'rollback_conflict', 'rolled_back'].includes(s(c)));
  if (written.length) {
    if (written.every((c) => s(c) === 'rolled_back')) return 'rolled_back';
    return 'applied';
  }
  if (list.some((c) => s(c) === 'approved')) return 'approved';
  if (list.some((c) => s(c) === 'failed')) return 'failed';
  return null;
}

export default { WEEKLY_TASK_STATUSES, OPEN_STATUSES, CLOSED_STATUSES, canTransition, assertTransition, statusFromChanges, WeeklyTaskError };
