import mongoose from 'mongoose';

/**
 * Daily spending of AI Visibility (UTC days), kept so that the account and system limits hold when runs start together.
 *
 *   ai_visibility_spend_days          one counter per account per day and one for the whole system (_id "user:<id>:<day>" / "system:<day>").
 *                                     `amount` = settled money + money still reserved by running work.
 *   ai_visibility_spend_reservations  one document per run (or retry round, or profile/question job): what it reserved and what it cost.
 */
const daySchema = new mongoose.Schema({
  _id: { type: String },
  day: { type: String, required: true },
  amount: { type: Number, default: 0 },
  alertedAt: { type: Date, default: null },
  purgeAt: { type: Date, default: null },
}, { collection: 'ai_visibility_spend_days', timestamps: true });
daySchema.index({ purgeAt: 1 }, { expireAfterSeconds: 0, name: 'ai_visibility_spend_day_ttl' });

const reservationSchema = new mongoose.Schema({
  _id: { type: String },
  kind: { type: String, default: 'run' },
  userId: { type: String, required: true },
  projectId: { type: mongoose.Schema.Types.ObjectId, default: null },
  day: { type: String, required: true },
  reserved: { type: Number, required: true },
  // Money the run had already spent before this reservation (a retry round): not charged a second time.
  base: { type: Number, default: 0 },
  actual: { type: Number, default: null },
  status: { type: String, enum: ['open', 'settled'], default: 'open' },
}, { collection: 'ai_visibility_spend_reservations', timestamps: true });
reservationSchema.index({ status: 1, createdAt: 1 });
reservationSchema.index({ projectId: 1, createdAt: -1 });

export const SpendDay = mongoose.models.AiVisibilitySpendDay || mongoose.model('AiVisibilitySpendDay', daySchema);
export const SpendReservation = mongoose.models.AiVisibilitySpendReservation || mongoose.model('AiVisibilitySpendReservation', reservationSchema);
