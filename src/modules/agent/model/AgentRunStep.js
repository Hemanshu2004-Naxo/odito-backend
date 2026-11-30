import mongoose from 'mongoose';
import { RUN_RETENTION_DAYS } from './AgentRun.js';

/**
 * One step of an agent run's transcript: a piece of model text, a tool_use, a tool_result or an error. Separate from
 * agent_runs so a long run never approaches the 16 MB document limit.
 *
 * Nothing here is a raw document: toolInput is the summarized input (strings cut, secret-like keys redacted, the same
 * summarizer as the Phase 3 call log), contentPreview is trimmed text. No credentials, no full prompts, no system text.
 * Kept 30 days, like the run (expiresAt + TTL index).
 */
export const STEP_TYPES = Object.freeze(['model_text', 'tool_use', 'tool_result', 'error']);
export const PREVIEW_CHARS = 1000;

const agentRunStepSchema = new mongoose.Schema({
  runId: { type: mongoose.Schema.Types.ObjectId, ref: 'AgentRun', required: true },
  projectId: { type: mongoose.Schema.Types.ObjectId, required: true },
  index: { type: Number, required: true },               // order within the run
  turn: { type: Number, default: null },                 // which model call it belongs to (1-based)
  role: { type: String, enum: ['assistant', 'user', 'system'], required: true },
  type: { type: String, enum: STEP_TYPES, required: true },
  toolUseId: { type: String, default: null, maxlength: 100 },
  toolName: { type: String, default: null, maxlength: 64 },
  toolInput: { type: mongoose.Schema.Types.Mixed, default: null },
  resultCode: { type: String, default: null, maxlength: 64 },
  isError: { type: Boolean, default: false },
  contentPreview: { type: String, default: null, maxlength: PREVIEW_CHARS + 50 },
  tokens: {
    input: { type: Number, default: null },
    output: { type: Number, default: null },
    cacheRead: { type: Number, default: null },
    cacheWrite: { type: Number, default: null },
  },
  durationMs: { type: Number, default: null },
  createdAt: { type: Date, default: Date.now },
  expiresAt: { type: Date, required: true, default: () => new Date(Date.now() + RUN_RETENTION_DAYS * 24 * 60 * 60 * 1000) },
}, { collection: 'agent_run_steps', versionKey: false });

agentRunStepSchema.index({ runId: 1, index: 1 }, { unique: true, name: 'run_index' });
agentRunStepSchema.index({ projectId: 1, createdAt: -1 });
agentRunStepSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0, name: 'retention' });

const AgentRunStep = mongoose.models.AgentRunStep || mongoose.model('AgentRunStep', agentRunStepSchema);
export default AgentRunStep;
