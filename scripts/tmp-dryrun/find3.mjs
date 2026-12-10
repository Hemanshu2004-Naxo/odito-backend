// READ-ONLY; writes nothing
import 'dotenv/config';
import mongoose from 'mongoose';
await mongoose.connect(process.env.MONGO_URI, { serverSelectionTimeoutMS: 3000 });
const items = mongoose.connection.db.collection('social_content_calendar_items');
const a = await items.findOne({ _id: new mongoose.Types.ObjectId('6b17f6b5e638f998bd44b9ec') });
console.log('TARGET', String(a._id), a.format, a.approvalId ? 'APPROVED' : a.status, '| topic:', a.topic, '| onCreativeText:', a.onCreativeText, '| hook:', a.hook, '| dir:', a.creativeDirection, '| designPlan:', !!a.designPlan, '| calendar:', String(a.calendar_id), '| project:', String(a.project_id));
const others = await items.find({ calendar_id: a.calendar_id, status: { $ne: 'cancelled' }, format: { $ne: 'text_post' }, _id: { $ne: a._id } }).sort({ contentDate: 1 }).limit(10).toArray();
for (const o of others) console.log(String(o._id), o.contentDate?.toISOString?.().slice(0, 10), o.format, o.approvalId ? 'APPROVED' : o.status, '|', o.topic, '|', (o.onCreativeText || '').slice(0, 60), '|', (o.creativeDirection || '').slice(0, 80));
await mongoose.disconnect();
