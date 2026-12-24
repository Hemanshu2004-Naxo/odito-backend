import mongoose from 'mongoose';

/**
 * SchemaTypeCheck: one "Schema type doesn't match page" session over ALL affected pages of a project (AI Agent card).
 *
 * It stores what the live check found per page and which fix task belongs to each page. It never stores approvals or
 * results: the plan (AuthorSchemaFixPlan) stays the one place for those, joined by taskId on read.
 */
export const CHECK_JOBS = Object.freeze(['check', 'preview', 'apply']);
/** One page takes up to ~2 minutes; a job without progress for this long died with its process. */
export const CHECK_JOB_STALE_MS = 10 * 60 * 1000;

const err = { code: { type: String, default: null }, message: { type: String, default: null } };

const pageSchema = new mongoose.Schema({
  url: { type: String, required: true, maxlength: 2048 },
  state: { type: String, enum: ['pending', 'checking', 'checked', 'failed'], default: 'pending' },
  error: { type: new mongoose.Schema(err, { _id: false }), default: null },
  // what the live page is and needs (planSchemaType + python page_schema_type); fixed wording only, never page text
  check: { type: mongoose.Schema.Types.Mixed, default: null },
  // the recommended schema as a ready script block, and the steps to add it by hand (rules/pasteSchema.js)
  jsonLd: { type: String, default: null },
  pasteSteps: { type: [String], default: [] },
  taskId: { type: mongoose.Schema.Types.ObjectId, default: null },
  chosenType: { type: String, default: null },
  // service pages whose service is unclear: what the page's heading says (shown next to the question) and the owner's answer
  serviceHint: { type: String, default: null },
  serviceName: { type: String, default: null },
  // the owner's edited service (cleanServiceEdits), and the owner's choice about a Service item from another source
  serviceEdits: { type: mongoose.Schema.Types.Mixed, default: null },
  existingService: { type: String, enum: [null, 'complete', 'keep'], default: null },
  // before/after made while the plugin cannot apply it (no fix plan exists): { at, nodes, code, steps, sideEffect, service }
  draft: { type: mongoose.Schema.Types.Mixed, default: null },
  // the owner chose to prepare a page marked "needs review"
  confirmed: { type: Boolean, default: false },
  fixState: { type: String, enum: [null, 'queued', 'previewing', 'applying'], default: null },
  fixError: { type: new mongoose.Schema(err, { _id: false }), default: null },
  recheck: { type: String, default: null }, // started | skipped (pluginFixRecheck)
}, { _id: false });

const checkSchema = new mongoose.Schema({
  projectId: { type: mongoose.Schema.Types.ObjectId, required: true },
  userId: { type: mongoose.Schema.Types.ObjectId, default: null },
  pages: { type: [pageSchema], default: [] },
  job: {
    kind: { type: String, enum: [null, ...CHECK_JOBS], default: null },
    state: { type: String, enum: [null, 'running', 'done'], default: null },
    total: { type: Number, default: 0 },
    done: { type: Number, default: 0 },
    beatAt: { type: Date, default: null },
  },
}, { timestamps: true, collection: 'schema_type_checks' });

checkSchema.index({ projectId: 1, createdAt: -1 });

export default mongoose.models.SchemaTypeCheck || mongoose.model('SchemaTypeCheck', checkSchema);
