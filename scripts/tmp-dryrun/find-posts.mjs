// READ-ONLY: finds calendar items in odito_dev; writes nothing
import 'dotenv/config';
import mongoose from 'mongoose';
await mongoose.connect(process.env.MONGO_URI, { serverSelectionTimeoutMS: 3000 });
const db = mongoose.connection.db;
console.log('db:', db.databaseName);
const items = db.collection('socialcontentcalendaritems');
const hit = await items.find({ $or: [{ topic: /search results change/i }, { onCreativeText: /search results change/i }, { hook: /search results change/i }] }).project({ topic: 1, format: 1, project_id: 1, calendar_id: 1, approvalId: 1, status: 1, onCreativeText: 1, contentDate: 1 }).limit(5).toArray();
console.log(JSON.stringify(hit, null, 0));
if (hit[0]) {
  const others = await items.find({ calendar_id: hit[0].calendar_id, status: { $ne: 'cancelled' }, format: { $ne: 'text_post' } }).project({ topic: 1, format: 1, approvalId: 1, status: 1, onCreativeText: 1, creativeDirection: 1, contentDate: 1 }).sort({ contentDate: 1 }).limit(12).toArray();
  for (const o of others) console.log(String(o._id), o.contentDate?.toISOString?.().slice(0, 10), o.format, o.approvalId ? 'APPROVED' : o.status, '|', o.topic, '|', (o.onCreativeText || '').slice(0, 60), '|', (o.creativeDirection || '').slice(0, 70));
}
await mongoose.disconnect();
