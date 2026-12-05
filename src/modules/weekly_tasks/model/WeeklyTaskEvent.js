import mongoose from 'mongoose';

/**
 * Append-only audit log of weekly tasks (collection task_events). Small payloads only: ids, URLs, codes and counts —
 * never credentials, prompts or page text beyond what the task itself shows. Retention 400 days (TTL on `at`).
 *
 * The per-site write limits (design §9 change 4) are counted from these events: `applied` (one per applied task) and
 * `field_written` (one per field write), filtered by connectionId and time.
 */
export const TASK_EVENT_TYPES = Object.freeze([
  'created', 'carried_over', 'explanation_generated', 'preview_created', 'approved', 'apply_started', 'applied',
  'field_written', 'apply_failed', 'undo_requested', 'rolled_back', 'started', 'marked_done', 'unmarked',
  'skipped', 'snoozed', 'verified', 'not_fixed', 'verification_pending', 'notification_sent', 'status_synced',
]);
const RETENTION_SECONDS = 400 * 24 * 60 * 60;

const weeklyTaskEventSchema = new mongoose.Schema({
  taskId: { type: mongoose.Schema.Types.ObjectId, default: null },
  planId: { type: mongoose.Schema.Types.ObjectId, default: null },
  projectId: { type: mongoose.Schema.Types.ObjectId, required: true },
  connectionId: { type: mongoose.Schema.Types.ObjectId, default: null },
  at: { type: Date, required: true },
  actor: {
    kind: { type: String, enum: ['user', 'scheduler', 'system', 'llm'], required: true },
    userId: { type: mongoose.Schema.Types.ObjectId, default: null },
  },
  type: { type: String, enum: TASK_EVENT_TYPES, required: true },
  from: { type: String, default: null },
  to: { type: String, default: null },
  code: { type: String, default: null },
  data: { type: mongoose.Schema.Types.Mixed, default: null },
}, { collection: 'task_events', versionKey: false });

weeklyTaskEventSchema.index({ taskId: 1, at: 1 });
weeklyTaskEventSchema.index({ projectId: 1, at: -1 });
weeklyTaskEventSchema.index({ connectionId: 1, type: 1, at: -1 });
weeklyTaskEventSchema.index({ at: 1 }, { expireAfterSeconds: RETENTION_SECONDS, name: 'retention_400d' });

const WeeklyTaskEvent = mongoose.models.WeeklyTaskEvent || mongoose.model('WeeklyTaskEvent', weeklyTaskEventSchema);
export default WeeklyTaskEvent;
