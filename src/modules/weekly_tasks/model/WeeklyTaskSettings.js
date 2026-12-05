import mongoose from 'mongoose';

/**
 * Per-project Weekly Tasks settings (collection weekly_task_settings). A project with no document uses DEFAULT_SETTINGS
 * (user decisions 2026-11-30: 7 tasks, developer tasks off, skip cooldown 4 weeks). `timezone` null = owner's
 * User.timezone -> env -> UTC. Day/time/email fields arrive with the scheduler (Step 2B).
 */
export const DEFAULT_SETTINGS = Object.freeze({
  enabled: true, includeDev: false, maxTasks: 7, skipCooldownWeeks: 4, timezone: null,
  dayOfWeek: 1, localTime: '07:00', emailEnabled: true, rankRescanMax: 50,
});

const weeklyTaskSettingsSchema = new mongoose.Schema({
  projectId: { type: mongoose.Schema.Types.ObjectId, ref: 'SeoProject', required: true, unique: true },
  enabled: { type: Boolean, default: DEFAULT_SETTINGS.enabled },
  includeDev: { type: Boolean, default: DEFAULT_SETTINGS.includeDev },
  maxTasks: { type: Number, min: 5, max: 8, default: DEFAULT_SETTINGS.maxTasks },
  skipCooldownWeeks: { type: Number, min: 1, max: 12, default: DEFAULT_SETTINGS.skipCooldownWeeks },
  timezone: { type: String, default: null },
  dayOfWeek: { type: Number, min: 1, max: 7, default: DEFAULT_SETTINGS.dayOfWeek }, // ISO: 1 = Monday
  localTime: { type: String, match: /^([01]\d|2[0-3]):[0-5]\d$/, default: DEFAULT_SETTINGS.localTime },
  emailEnabled: { type: Boolean, default: DEFAULT_SETTINGS.emailEnabled }, // on by default; unsubscribe link turns it off
  emailUnsubscribedAt: { type: Date, default: null },
  rankRescanMax: { type: Number, min: 0, max: 50, default: DEFAULT_SETTINGS.rankRescanMax }, // 0 = no weekly rescan
  // The pre-plan refresh of the current week (one per weekKey; the conditional update on weekKey is its lock).
  refresh: {
    weekKey: { type: String, default: null },
    startedAt: { type: Date, default: null },
    recheck: { code: { type: String, default: null }, at: { type: Date, default: null } },
    gbp: { code: { type: String, default: null } },
    searchConsole: { code: { type: String, default: null } },
    rescan: {
      code: { type: String, default: null }, keywords: { type: Number, default: 0 },
      taskIds: { type: [mongoose.Schema.Types.ObjectId], default: [] },
    },
  },
  lastEmail: { weekKey: { type: String, default: null }, at: { type: Date, default: null }, sent: { type: Boolean, default: null } },
  updatedBy: { type: mongoose.Schema.Types.ObjectId, default: null },
}, { collection: 'weekly_task_settings', timestamps: true });

const WeeklyTaskSettings = mongoose.models.WeeklyTaskSettings || mongoose.model('WeeklyTaskSettings', weeklyTaskSettingsSchema);

/** Settings with defaults filled in (lean, never null). */
export async function settingsFor(projectId, { Model = WeeklyTaskSettings } = {}) {
  const doc = await Model.findOne({ projectId }).lean();
  return { ...DEFAULT_SETTINGS, ...(doc || {}), projectId };
}

export default WeeklyTaskSettings;
