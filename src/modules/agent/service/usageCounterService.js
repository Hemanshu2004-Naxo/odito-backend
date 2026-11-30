/**
 * Agent usage counters (agent_usage_counters): atomic $inc upserts for the project's month, the user's month and the
 * user's UTC day. Every agent quota reads these, never the call log.
 */
import mongoose from 'mongoose';
import AgentUsageCounter, { monthPeriod, dayPeriod, counterExpiry } from '../model/AgentUsageCounter.js';

const FIELDS = ['runs', 'toolCalls', 'inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens'];

/** Total tokens of a counter (or usage object): input + cache read + cache write + output. */
export const totalTokens = (c) => (c?.inputTokens || 0) + (c?.cacheReadTokens || 0) + (c?.cacheWriteTokens || 0) + (c?.outputTokens || 0);

export function createUsageCounterService({ Model = AgentUsageCounter } = {}) {
  function scopes(projectId, userId, at) {
    const month = monthPeriod(at); const day = dayPeriod(at);
    return [
      { scope: 'project_month', key: String(projectId), period: month, projectId: new mongoose.Types.ObjectId(String(projectId)) },
      { scope: 'user_month', key: String(userId), period: month, projectId: null },
      { scope: 'user_day', key: String(userId), period: day, projectId: null },
    ];
  }

  return Object.freeze({
    /** Adds `delta` (any of runs, toolCalls, inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens) to all three. */
    async record({ projectId, userId, delta, at = new Date() }) {
      const inc = {};
      for (const f of FIELDS) if (Number.isFinite(delta?.[f]) && delta[f] !== 0) inc[f] = delta[f];
      if (!Object.keys(inc).length) return;
      await Promise.all(scopes(projectId, userId, at).map((s) => Model.updateOne(
        { scope: s.scope, key: s.key, period: s.period },
        { $inc: inc, $setOnInsert: { projectId: s.projectId, expiresAt: counterExpiry(s.period) } },
        { upsert: true },
      )));
    },
    async get(scope, key, at = new Date()) {
      const period = scope === 'user_day' ? dayPeriod(at) : monthPeriod(at);
      return Model.findOne({ scope, key: String(key), period }).lean();
    },
  });
}

let defaultService = null;
export const getUsageCounterService = () => (defaultService ||= createUsageCounterService());

export default { createUsageCounterService, getUsageCounterService, totalTokens };
