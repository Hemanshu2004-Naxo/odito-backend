/**
 * How many connected WordPress sites block Odito's signed requests (and would need the pull queue)?
 * Read-only: one aggregate over wordpress_signed_calls. Sites are counted once, by their latest call.
 *
 *   npm run report:wordpress-push            last 7 days
 *   npm run report:wordpress-push -- 30      last 30 days (calls are kept for 30)
 */
import { pathToFileURL } from 'node:url';
import mongoose from 'mongoose';
import { BLOCKING_REASONS } from '../src/modules/external_integration/signing/pushOutcome.js';

export async function summarizePushes(db, { days = 7, now = new Date() } = {}) {
  const since = new Date(now.getTime() - days * 86_400_000);
  const sites = await db.collection('wordpress_signed_calls').aggregate([
    { $match: { at: { $gte: since } } },
    { $sort: { at: 1 } },
    { $group: { _id: '$projectId', calls: { $sum: 1 }, failed: { $sum: { $cond: ['$ok', 0, 1] } }, blocked: { $sum: { $cond: [{ $in: ['$reason', [...BLOCKING_REASONS]] }, 1, 0] } }, latest: { $last: '$reason' }, httpStatus: { $last: '$httpStatus' }, at: { $last: '$at' } } },
    { $sort: { blocked: -1, _id: 1 } },
  ]).toArray();
  const byReason = {};
  for (const s of sites) byReason[s.latest] = (byReason[s.latest] || 0) + 1;
  return {
    days,
    sites: sites.length,
    needPull: sites.filter((s) => BLOCKING_REASONS.includes(s.latest)).length, // blocked right now
    sometimesBlocked: sites.filter((s) => s.blocked > 0 && !BLOCKING_REASONS.includes(s.latest)).length,
    byLatestResult: byReason,
    problemSites: sites.filter((s) => s.latest !== 'ok').map((s) => ({ projectId: String(s._id), latest: s.latest, httpStatus: s.httpStatus, blocked: s.blocked, calls: s.calls, at: s.at })),
  };
}

async function main() {
  await import('dotenv/config'); // only when run directly: a test that imports this file must never pick up the dev database
  const days = Math.min(30, Math.max(1, Number(process.argv[2]) || 7));
  await mongoose.connect(process.env.MONGO_URI, { serverSelectionTimeoutMS: 8000, autoIndex: false, autoCreate: false, ...(process.env.MONGO_DB_NAME ? { dbName: process.env.MONGO_DB_NAME } : {}) });
  try {
    const { problemSites, ...summary } = await summarizePushes(mongoose.connection.db, { days });
    console.log(summary);
    if (problemSites.length) console.table(problemSites);
  } finally {
    await mongoose.disconnect();
  }
}
if (import.meta.url === pathToFileURL(process.argv[1] || '').href) main().catch((e) => { console.error(e.message); process.exitCode = 1; });
