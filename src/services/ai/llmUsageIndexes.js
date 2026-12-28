/**
 * Indexes for the AI usage log (src/services/ai/llm.js) and the System Admin "AI Usage" page.
 * Run at server startup (not awaited, failures are logged) and by `npm run migrate:llm-usage-indexes`.
 * createIndex is idempotent: an index that already exists with the same keys is left alone.
 */
import mongoose from 'mongoose';

export const LLM_USAGE_INDEXES = Object.freeze([
  { collection: 'llm_calls', key: { createdAt: -1 }, name: 'createdAt_-1' },
  { collection: 'llm_calls', key: { userId: 1, createdAt: -1 }, name: 'userId_1_createdAt_-1' },
  { collection: 'llm_calls', key: { runId: 1 }, name: 'runId_1' },
  { collection: 'llm_calls', key: { model: 1, createdAt: -1 }, name: 'model_1_createdAt_-1' },
  { collection: 'agent_runs', key: { userId: 1, createdAt: -1 }, name: 'userId_1_createdAt_-1' },
]);

/** @returns {Promise<{ created: string[], failed: { name: string, message: string }[] }>} */
export async function ensureLlmUsageIndexes(db = mongoose.connection.db) {
  const created = []; const failed = [];
  for (const ix of LLM_USAGE_INDEXES) {
    try {
      await db.collection(ix.collection).createIndex(ix.key, { name: ix.name });
      created.push(`${ix.collection}.${ix.name}`);
    } catch (e) {
      // 85 / 86: the same keys are already indexed under another name or options (e.g. a mongoose schema index): fine.
      if (e?.code === 85 || e?.code === 86) { created.push(`${ix.collection}.${ix.name} (already present)`); continue; }
      failed.push({ name: `${ix.collection}.${ix.name}`, message: e?.message });
    }
  }
  if (failed.length) console.error(`[LLM_USAGE] index creation failed: ${JSON.stringify(failed)}`);
  return { created, failed };
}

export default ensureLlmUsageIndexes;
