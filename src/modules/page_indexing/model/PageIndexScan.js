import mongoose from 'mongoose';

/** The state of a project's scan: one document per project, reused by every scan. */
export const SCAN_STATUS = Object.freeze({
  IDLE: 'idle',
  COLLECTING: 'collecting', // gathering URLs (also the queued state)
  RUNNING: 'running',
  WAITING_QUOTA: 'waiting_quota', // continues by itself at resume_at
  RETRY_LATER: 'retry_later', // Google is failing; continues by itself at resume_at
  RECONNECT: 'reconnect_google',
  BLOCKED: 'blocked', // Google refuses this property; see pause_message
  COMPLETED: 'completed',
});
const schema = new mongoose.Schema({
  project_id: { type: mongoose.Schema.Types.ObjectId, ref: 'SeoProject', required: true, unique: true },
  user_id: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  site_url: { type: String, required: true },
  status: { type: String, enum: Object.values(SCAN_STATUS), default: SCAN_STATUS.IDLE },
  started_at: { type: Date, default: null },
  /** URLs are gathered once per scan; a restart after this continues with the inspections. */
  collected_at: { type: Date, default: null },
  /** started_at set and finished_at empty = the scan is open, whatever `status` says about why it waits. */
  finished_at: { type: Date, default: null },
  resume_at: { type: Date, default: null },
  pause_message: { type: String, default: null },
  sources: { type: [new mongoose.Schema({ source: String, status: String, found: Number, kept: Number, message: String }, { _id: false })], default: [] },
  recheck_pending: { type: Boolean, default: false },
  last_worked_at: { type: Date, default: null },
  last_snapshot_day: { type: String, default: null },
}, { timestamps: { createdAt: 'created_at', updatedAt: 'updated_at' }, collection: 'page_index_scans' });

schema.index({ finished_at: 1, last_worked_at: 1 });
schema.index({ recheck_pending: 1 }, { partialFilterExpression: { recheck_pending: true } });

export default mongoose.models.PageIndexScan || mongoose.model('PageIndexScan', schema);
