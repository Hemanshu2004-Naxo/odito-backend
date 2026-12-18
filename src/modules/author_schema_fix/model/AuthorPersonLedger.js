import mongoose from 'mongoose';

/**
 * AuthorPersonLedger: Odito's per-author record of the Person fields it published through the Bridge
 * (user meta `_odito_person_overrides`). Person fields are site-wide for an author, so several page fixes
 * can rely on the same field. Each field keeps the fix records that rely on it (`refs`): a field is written
 * once (later fixes that need the same value only add a reference) and removed from WordPress only when
 * its LAST reference is rolled back.
 *
 * One document per (connection, WordPress user). Holds field names and the small values Odito wrote
 * (name, job title, links), never credentials or page content.
 */
const fieldSchema = new mongoose.Schema({
  value: { type: mongoose.Schema.Types.Mixed, default: null },
  // the Bridge's hash of the stored value (what a later unset must expect)
  bridgeHash: { type: String, default: '' },
  refs: { type: [mongoose.Schema.Types.ObjectId], default: [] },
  updatedAt: { type: Date, default: null },
}, { _id: false });

const ledgerSchema = new mongoose.Schema({
  projectId: { type: mongoose.Schema.Types.ObjectId, required: true, index: true },
  connectionId: { type: mongoose.Schema.Types.ObjectId, required: true },
  wpUserId: { type: Number, required: true },
  nodeId: { type: String, default: null },
  fields: { type: Map, of: fieldSchema, default: () => new Map() },
}, { timestamps: true, collection: 'author_person_ledger' });

ledgerSchema.index({ connectionId: 1, wpUserId: 1 }, { unique: true });

const AuthorPersonLedger = mongoose.models.AuthorPersonLedger || mongoose.model('AuthorPersonLedger', ledgerSchema);
export default AuthorPersonLedger;
