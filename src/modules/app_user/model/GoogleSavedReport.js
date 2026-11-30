import mongoose from 'mongoose';

/**
 * The last successful copy of one Google report for a project (GA4 trends / breakdowns / events / property facts, Business Profile daily
 * metrics, Search Console sitemaps). Written by the user's Sync; pages only read it, whatever its age. `resource_id` is the GA4 property /
 * location / site it belongs to, so choosing another one never shows the previous one's figures. One document per report and range.
 */
const googleSavedReportSchema = new mongoose.Schema({
  project_id: { type: mongoose.Schema.Types.ObjectId, ref: 'SeoProject', required: true },
  service: { type: String, enum: ['analytics', 'business_profile', 'search_console'], required: true },
  resource_id: { type: String, required: true, maxlength: 300 },
  report: { type: String, required: true, maxlength: 40 },
  range: { type: String, default: '', maxlength: 10 },
  payload: { type: mongoose.Schema.Types.Mixed, required: true },
  fetched_at: { type: Date, required: true },
}, { collection: 'google_saved_reports', minimize: false });

googleSavedReportSchema.index({ project_id: 1, service: 1, resource_id: 1, report: 1, range: 1 }, { unique: true, name: 'google_saved_reports_identity' });

export default mongoose.models.GoogleSavedReport || mongoose.model('GoogleSavedReport', googleSavedReportSchema);
