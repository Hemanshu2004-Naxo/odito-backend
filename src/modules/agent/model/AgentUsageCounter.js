import mongoose from 'mongoose';

/**
 * Agent usage counters: the source of truth for every agent quota (daily token cap, plan allowances), instead of
 * counting the 30-day call log (LAUNCH-CHECKLIST: "plan allowance must count from a counter, not from logs").
 *
 *   scope 'project_month'  key = projectId, period = 'YYYY-MM'   (UTC)
 *   scope 'user_month'     key = userId,    period = 'YYYY-MM'
 *   scope 'user_day'       key = userId,    period = 'YYYY-MM-DD'
 *
 * Updated with atomic $inc upserts. Kept 13 months after the period starts (expiresAt + TTL index). Project counters
 * carry projectId and are removed with the project; user counters are not project data and stay.
 */
export const COUNTER_SCOPES = Object.freeze(['project_month', 'user_month', 'user_day']);
export const COUNTER_RETENTION_MONTHS = 13;

export const monthPeriod = (d = new Date()) => d.toISOString().slice(0, 7);
export const dayPeriod = (d = new Date()) => d.toISOString().slice(0, 10);
export function counterExpiry(period) {
  const [y, m] = period.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1 + COUNTER_RETENTION_MONTHS, 1));
}

const agentUsageCounterSchema = new mongoose.Schema({
  scope: { type: String, enum: COUNTER_SCOPES, required: true },
  key: { type: String, required: true, maxlength: 24 },
  period: { type: String, required: true, maxlength: 10 },
  projectId: { type: mongoose.Schema.Types.ObjectId, default: null },
  runs: { type: Number, default: 0 },
  toolCalls: { type: Number, default: 0 },
  inputTokens: { type: Number, default: 0 },
  outputTokens: { type: Number, default: 0 },
  cacheReadTokens: { type: Number, default: 0 },
  cacheWriteTokens: { type: Number, default: 0 },
  expiresAt: { type: Date, required: true },
}, { collection: 'agent_usage_counters', timestamps: true, versionKey: false });

agentUsageCounterSchema.index({ scope: 1, key: 1, period: 1 }, { unique: true, name: 'scope_key_period' });
agentUsageCounterSchema.index({ projectId: 1 });
agentUsageCounterSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0, name: 'retention' });

const AgentUsageCounter = mongoose.models.AgentUsageCounter || mongoose.model('AgentUsageCounter', agentUsageCounterSchema);
export default AgentUsageCounter;
