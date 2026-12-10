// READ-ONLY search; writes nothing
import 'dotenv/config';
import mongoose from 'mongoose';
await mongoose.connect(process.env.MONGO_URI, { serverSelectionTimeoutMS: 3000 });
const db = mongoose.connection.db;
const re = /search results change/i;
for (const c of (await db.listCollections().toArray()).map((x) => x.name).filter((n) => /social|calendar|approval|month/i.test(n))) {
  const docs = await db.collection(c).find({}).project({ _id: 1 }).limit(1).toArray();
  if (!docs.length) continue;
  const n = await db.collection(c).countDocuments({ $where: undefined }).catch(() => 0);
  // scan small collections as JSON text
  if (n > 20000) continue;
  const all = await db.collection(c).find({}).toArray();
  const hits = all.filter((d) => re.test(JSON.stringify(d)));
  if (hits.length) console.log(c, n, hits.slice(0, 3).map((h) => `${h._id} topic=${h.topic || ''} fmt=${h.format || h.inputs?.format || ''}`).join(' ; '));
}
await mongoose.disconnect();
