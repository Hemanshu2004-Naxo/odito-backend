import mongoose from 'mongoose';

/**
 * One record per agent tool call, allowed or refused: who (project, user, run), which tool, the outcome code, how long it
 * took and how large the result was. `input` is a trimmed summary (strings cut to 200 characters, small depth and
 * array caps); tool inputs can never carry credentials (forbidden-field check), and no result or document is stored.
 * Also the counter behind the per-run, per-project and per-plan limits. Kept 30 days (TTL; the Phase 0 retention
 * decision for transcripts and site content). Note: a monthly plan cap counts from the 1st of the month, so in a
 * 31-day month the first day's calls have expired by the 31st; revisit when plans get real agentToolCalls numbers.
 */
export const TOOL_CALL_RETENTION_DAYS = 30;

const agentToolCallSchema = new mongoose.Schema({
  projectId: { type: mongoose.Schema.Types.ObjectId, required: true },
  userId: { type: mongoose.Schema.Types.ObjectId, default: null },
  runId: { type: String, default: null, maxlength: 64 },
  tool: { type: String, default: null, maxlength: 64 },
  kind: { type: String, enum: ['read', 'propose', 'draft', null], default: null },
  code: { type: String, required: true, maxlength: 64 },
  durationMs: { type: Number, default: 0 },
  resultChars: { type: Number, default: 0 },
  input: { type: mongoose.Schema.Types.Mixed, default: null },
  createdAt: { type: Date, default: Date.now },
}, { collection: 'agent_tool_calls', versionKey: false });

agentToolCallSchema.index({ createdAt: 1 }, { expireAfterSeconds: TOOL_CALL_RETENTION_DAYS * 24 * 60 * 60, name: 'retention' });
agentToolCallSchema.index({ runId: 1, createdAt: -1 });
agentToolCallSchema.index({ projectId: 1, kind: 1, code: 1, createdAt: -1 });
agentToolCallSchema.index({ userId: 1, createdAt: -1 });

const AgentToolCall = mongoose.models.AgentToolCall || mongoose.model('AgentToolCall', agentToolCallSchema);
export default AgentToolCall;
