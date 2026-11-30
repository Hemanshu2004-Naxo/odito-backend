import mongoose from 'mongoose';

/**
 * read_search_console cache: one Search Analytics result per project and request parameters (Search Console property,
 * dimension, page, days, row limit), kept AGENT_SEARCH_CONSOLE_CACHE_MINUTES (default 60; agent/tools/toolConfig.js).
 * `key` is a SHA-256 of those parameters. Expiry is per document (expiresAt + a TTL index with expireAfterSeconds 0), so
 * changing the minutes needs no index change. Only successful results are stored, never the raw API response.
 */
const agentSearchConsoleCacheSchema = new mongoose.Schema({
  projectId: { type: mongoose.Schema.Types.ObjectId, required: true },
  key: { type: String, required: true, maxlength: 64 },
  result: { type: mongoose.Schema.Types.Mixed, required: true },
  fetchedAt: { type: Date, required: true },
  expiresAt: { type: Date, required: true },
}, { collection: 'agent_search_console_cache', versionKey: false });

agentSearchConsoleCacheSchema.index({ projectId: 1, key: 1 }, { unique: true, name: 'project_key' });
agentSearchConsoleCacheSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0, name: 'retention' });

const AgentSearchConsoleCache = mongoose.models.AgentSearchConsoleCache || mongoose.model('AgentSearchConsoleCache', agentSearchConsoleCacheSchema);
export default AgentSearchConsoleCache;
