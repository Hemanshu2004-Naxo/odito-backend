import mongoose from 'mongoose';

/**
 * What Odito read on the customer's website, one document per project: every value with its page, quote, confidence and origin. The
 * values that questions use are copied into the project (its canonical store) only where the customer has nothing; this document is the
 * evidence. `userFields` are fields the customer saved or cleared: they are never filled again.
 */
const factSchema = new mongoose.Schema({
  field: { type: String, required: true },
  value: { type: String, required: true },
  sourceUrl: { type: String, default: null },
  evidence: { type: String, default: null },
  confidence: { type: String, enum: ['high', 'medium'], default: 'medium' },
  origin: { type: String, enum: ['found', 'inferred'], required: true },
  checkedAt: { type: Date, default: Date.now },
}, { _id: false });

const schema = new mongoose.Schema({
  projectId: { type: mongoose.Schema.Types.ObjectId, ref: 'SeoProject', required: true, unique: true },
  userId: { type: mongoose.Schema.Types.ObjectId, default: null },
  status: { type: String, enum: ['reading', 'read', 'extracted', 'ready', 'needs_input', 'failed'], default: 'reading' },
  site: { type: mongoose.Schema.Types.Mixed, default: null }, // { status, code, pages: [url], spam: [url], rendered, ms, readAt }
  facts: { type: [factSchema], default: [] },
  dropped: { type: [mongoose.Schema.Types.Mixed], default: [] },
  applied: { type: [String], default: [] }, // project fields that were filled from facts
  userFields: { type: [String], default: [] },
  scope: { type: String, default: null }, // local | national | international | local_and_national, as the website says
  websiteCity: { type: String, default: null }, // where the business is; the city to be found in is SeoProject.target_city
  // Paid calls: counted and priced before they are sent, so a restart can neither repeat them endlessly nor lose their cost.
  sends: { type: Number, default: 0 },
  cost: { type: Number, default: 0 },
  costHeld: { type: Number, default: 0 },
  errorCode: { type: String, default: null },
  viewedAt: { type: Date, default: null }, // the customer last opened the AI Visibility page (monthly repeats are for active projects)
  createdAt: { type: Date, default: Date.now },
  updatedAt: { type: Date, default: Date.now },
}, { collection: 'ai_visibility_auto_profiles', timestamps: false });

export default mongoose.models.AiVisibilityAutoProfile || mongoose.model('AiVisibilityAutoProfile', schema);
