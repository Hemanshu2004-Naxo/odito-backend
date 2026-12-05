import mongoose from 'mongoose';

/**
 * AgentSuggestion: one value the agent suggested for one page field (meta title, meta description, image alt text),
 * BEFORE anything goes to the change log. The owner reviews it in the chat:
 *
 *   open ──(Like)──────────────────────────► accepted          (an AgentChange "proposed" was created: changeId)
 *     │                                   └► accepted_manual   (no WordPress / Bridge: the owner copies it by hand)
 *     └─(Don't like, < 3 candidates)──► open (a new candidate is generated and saved; every candidate is kept)
 *     └─(Don't like, 3 candidates)────► choosing ──(pick one)──► accepted | accepted_manual
 *
 * At most MAX_CANDIDATES candidates: the agent's first one plus two regenerations. Every status change is one atomic
 * findOneAndUpdate filtered on the expected status (and candidate count), so two clicks can never both act.
 */
export const MAX_CANDIDATES = 3;
export const SUGGESTION_STATUSES = Object.freeze(['open', 'choosing', 'accepted', 'accepted_manual']);
export const SUGGESTION_FIELDS = Object.freeze(['meta_title', 'meta_description', 'image_alt', 'canonical']);

const candidateSchema = new mongoose.Schema({
  value: { type: String, required: true, maxlength: 500 },
  reason: { type: String, default: null, maxlength: 300 },
  source: { type: String, enum: ['agent', 'regenerate'], required: true },
  at: { type: Date, required: true },
}, { _id: false });

const historySchema = new mongoose.Schema({
  action: { type: String, enum: ['suggested', 'disliked', 'regenerated', 'chose', 'accepted', 'accepted_manual'], required: true },
  index: { type: Number, default: null },
  at: { type: Date, required: true },
  by: { type: mongoose.Schema.Types.ObjectId, default: null },
}, { _id: false });

const agentSuggestionSchema = new mongoose.Schema({
  projectId: { type: mongoose.Schema.Types.ObjectId, required: true, index: true },
  runId: { type: mongoose.Schema.Types.ObjectId, default: null, index: true },
  field: { type: String, enum: SUGGESTION_FIELDS, required: true },
  pageUrl: { type: String, required: true },
  imageUrl: { type: String, default: null },
  currentValue: { type: String, default: null },
  candidates: { type: [candidateSchema], default: [] },
  status: { type: String, enum: SUGGESTION_STATUSES, default: 'open', required: true },
  chosenIndex: { type: Number, default: null },
  changeId: { type: mongoose.Schema.Types.ObjectId, default: null },
  // Short lock while a regeneration or a proposal is in flight, so a double click cannot act twice.
  busyUntil: { type: Date, default: null },
  lastError: { code: { type: String, default: null }, message: { type: String, default: null } },
  history: { type: [historySchema], default: [] },
}, { timestamps: true, collection: 'agent_suggestions', minimize: false });

agentSuggestionSchema.index({ projectId: 1, runId: 1, createdAt: 1 });

const AgentSuggestion = mongoose.models.AgentSuggestion || mongoose.model('AgentSuggestion', agentSuggestionSchema);
export default AgentSuggestion;
