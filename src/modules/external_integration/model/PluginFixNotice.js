import mongoose from 'mongoose';

/**
 * The "fixes waiting for your approval" email of one project (_id = the project). pendingRunIds: fixes started from
 * WordPress not yet in an email; lastEmailAt: when the last one was sent. service/pluginFixNotices.js claims both in one
 * atomic update, so a project never gets more than one email per hour.
 */
const pluginFixNoticeSchema = new mongoose.Schema({
  _id: { type: mongoose.Schema.Types.ObjectId, required: true },
  pendingRunIds: { type: [mongoose.Schema.Types.ObjectId], default: [] },
  lastEmailAt: { type: Date, default: null },
}, { collection: 'plugin_fix_notices', timestamps: true, versionKey: false });

const PluginFixNotice = mongoose.models.PluginFixNotice || mongoose.model('PluginFixNotice', pluginFixNoticeSchema);
export default PluginFixNotice;
