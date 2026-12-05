import mongoose from 'mongoose';

/**
 * At most one weekly-task apply/undo in flight per WordPress site (collection weekly_site_locks). The unique `key`
 * (`site:<connectionId>`) is the lock; `expiresAt` makes a lock left by a crashed process harmless (it is treated as
 * free once past, and the TTL index removes it). No project data lives here.
 */
const weeklySiteLockSchema = new mongoose.Schema({
  key: { type: String, required: true, unique: true },
  holder: { type: String, required: true },
  taskId: { type: mongoose.Schema.Types.ObjectId, default: null },
  expiresAt: { type: Date, required: true },
}, { collection: 'weekly_site_locks', versionKey: false });

weeklySiteLockSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

const WeeklySiteLock = mongoose.models.WeeklySiteLock || mongoose.model('WeeklySiteLock', weeklySiteLockSchema);
export default WeeklySiteLock;
