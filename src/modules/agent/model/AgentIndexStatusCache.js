import mongoose from 'mongoose';

/**
 * read_index_status cache: one Search Console URL Inspection summary per project and URL, kept 24 hours (TTL on
 * fetchedAt). Only successful inspections are stored. Because every document is one real Google call made in the
 * last 24 hours, counting a project's documents is also its rolling 24-hour inspection count (the agent quota).
 * Stores the summary fields only, never the raw API response.
 */
export const INDEX_STATUS_CACHE_HOURS = 24;

const agentIndexStatusCacheSchema = new mongoose.Schema({
  projectId: { type: mongoose.Schema.Types.ObjectId, required: true },
  url: { type: String, required: true, maxlength: 2048 },
  result: { type: mongoose.Schema.Types.Mixed, required: true },
  fetchedAt: { type: Date, required: true, default: Date.now },
}, { collection: 'agent_index_status_cache', versionKey: false });

agentIndexStatusCacheSchema.index({ projectId: 1, url: 1 }, { unique: true, name: 'project_url' });
agentIndexStatusCacheSchema.index({ fetchedAt: 1 }, { expireAfterSeconds: INDEX_STATUS_CACHE_HOURS * 60 * 60, name: 'retention' });
agentIndexStatusCacheSchema.index({ projectId: 1, fetchedAt: -1 });

const AgentIndexStatusCache = mongoose.models.AgentIndexStatusCache || mongoose.model('AgentIndexStatusCache', agentIndexStatusCacheSchema);
export default AgentIndexStatusCache;
