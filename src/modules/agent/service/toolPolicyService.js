import mongoose from 'mongoose';
import AgentToolPolicy, { TOOL_POLICY_MODES, DEFAULT_TOOL_POLICY } from '../model/AgentToolPolicy.js';

export class ToolPolicyError extends Error {
  constructor(code, message) { super(message); this.name = 'ToolPolicyError'; this.code = code; }
}

/**
 * Reads and sets per-project tool policies. No HTTP route uses this yet (later phase); it is the only writer of
 * agent_tool_policies. 'auto' is refused here as well as by the model's enum.
 */
export function createToolPolicyStore({ Model = AgentToolPolicy } = {}) {
  return {
    /** @returns {Promise<Map<string, 'ask'|'never'>>} the project's explicit settings (absent = DEFAULT_TOOL_POLICY) */
    async getPolicies(projectId) {
      if (!mongoose.isValidObjectId(projectId)) return new Map();
      const rows = await Model.find({ projectId }, { tool: 1, mode: 1 }).lean();
      return new Map(rows.map((r) => [r.tool, r.mode]));
    },
    async setPolicy({ projectId, tool, mode, userId = null }) {
      if (!TOOL_POLICY_MODES.includes(mode)) {
        throw new ToolPolicyError('INVALID_POLICY', mode === 'auto' ? 'Automatic execution is not available in this version.' : `mode must be one of ${TOOL_POLICY_MODES.join(', ')}`);
      }
      if (!mongoose.isValidObjectId(projectId) || typeof tool !== 'string' || !tool) throw new ToolPolicyError('INVALID_POLICY', 'project and tool are required');
      return Model.findOneAndUpdate({ projectId, tool }, { $set: { mode, updatedBy: userId } }, { upsert: true, returnDocument: 'after', runValidators: true });
    },
  };
}

export const policyFor = (policies, toolName) => policies?.get?.(toolName) || DEFAULT_TOOL_POLICY;

let defaultStore = null;
export const getToolPolicyStore = () => (defaultStore ||= createToolPolicyStore());

export default { createToolPolicyStore, getToolPolicyStore, policyFor, ToolPolicyError };
