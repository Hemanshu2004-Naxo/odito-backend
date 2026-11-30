import mongoose from 'mongoose';

/**
 * Per project, per tool: may the agent use this tool?
 *   'ask'   (default) the tool is available; propose/draft tools only ever create something a person must approve or post
 *   'never' the tool is hidden from the agent and refused (TOOL_DISABLED)
 * 'auto' (act without a person) is deliberately NOT a stored value in this version: the enum below cannot hold it,
 * so it cannot be set by any code path or database write through this model.
 */
export const TOOL_POLICY_MODES = Object.freeze(['ask', 'never']);
export const DEFAULT_TOOL_POLICY = 'ask';

const agentToolPolicySchema = new mongoose.Schema({
  projectId: { type: mongoose.Schema.Types.ObjectId, ref: 'SeoProject', required: true },
  tool: { type: String, required: true, maxlength: 64 },
  mode: { type: String, enum: TOOL_POLICY_MODES, required: true },
  updatedBy: { type: mongoose.Schema.Types.ObjectId, default: null },
}, { timestamps: true, collection: 'agent_tool_policies' });

agentToolPolicySchema.index({ projectId: 1, tool: 1 }, { unique: true });

const AgentToolPolicy = mongoose.models.AgentToolPolicy || mongoose.model('AgentToolPolicy', agentToolPolicySchema);
export default AgentToolPolicy;
