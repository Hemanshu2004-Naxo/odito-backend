/**
 * READ-ONLY report: open on-page issues per project from the rules affected by the JSON-LD crawler fix
 * (rules 2026-12-10.2): every rule in the Schema category, plus author_photo, author_name_bio,
 * faq_schema and schema_markup. Changes nothing: only find / aggregate / count, on a secondary when
 * one is available. Never prints the connection string.
 *
 * Run where the database is reachable (Atlas only accepts IPs on its access list):
 *   MONGO_URI="<connection string>" MONGO_DB_NAME="<db name>" node scripts/countJsonLdAffectedIssues.js
 * Without MONGO_DB_NAME the database named in MONGO_URI is used.
 */
import mongoose from 'mongoose';

const AFFECTED_RULES = ['author_photo', 'author_name_bio', 'faq_schema', 'schema_markup'];

export function affectedFilter() {
  return { status: 'open', $or: [{ category: 'Schema' }, { rule_id: { $in: AFFECTED_RULES } }] };
}

async function main() {
  const uri = process.env.MONGO_URI;
  if (!uri) { console.error('Set MONGO_URI (and MONGO_DB_NAME if the URI has no database).'); process.exit(2); }
  const conn = await mongoose.createConnection(uri, {
    serverSelectionTimeoutMS: 15000, readPreference: 'secondaryPreferred',
    ...(process.env.MONGO_DB_NAME ? { dbName: process.env.MONGO_DB_NAME } : {}),
  }).asPromise();
  try {
    const db = conn.db;
    console.log(`database: ${db.databaseName} (read-only report)`);
    const projects = new Map((await db.collection('seoprojects').find({}, { projection: { project_name: 1, main_url: 1, is_deleted: 1 } }).toArray())
      .map((p) => [String(p._id), p]));
    const rows = await db.collection('seo_page_issues').aggregate([
      { $match: affectedFilter() },
      { $group: { _id: { p: '$projectId', r: '$rule_id' }, n: { $sum: 1 } } },
    ], { readPreference: 'secondaryPreferred' }).toArray();

    const perProject = new Map();
    const perRule = new Map();
    for (const { _id, n } of rows) {
      const pid = String(_id.p);
      if (!perProject.has(pid)) perProject.set(pid, { total: 0, rules: {} });
      const e = perProject.get(pid); e.total += n; e.rules[_id.r] = n;
      perRule.set(_id.r, (perRule.get(_id.r) || 0) + n);
    }
    const sorted = [...perProject.entries()].sort((a, b) => b[1].total - a[1].total);
    let total = 0;
    for (const [pid, e] of sorted) {
      total += e.total;
      const p = projects.get(pid);
      const label = p ? `${p.project_name || '(no name)'} ${p.main_url || ''}${p.is_deleted ? ' [deleted]' : ''}` : '(project not found)';
      console.log(`${String(e.total).padStart(6)}  ${pid}  ${label}`);
      console.log(`        ${Object.entries(e.rules).sort((a, b) => b[1] - a[1]).map(([r, n]) => `${r} ${n}`).join(', ')}`);
    }
    console.log(`\nby rule: ${[...perRule.entries()].sort((a, b) => b[1] - a[1]).map(([r, n]) => `${r} ${n}`).join(', ')}`);
    console.log(`total open: ${total} in ${perProject.size} projects`);
  } finally {
    await conn.close();
  }
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/').split('/').pop())) {
  main().catch((e) => { console.error(`failed: ${e.name}: ${String(e.message).replace(/mongodb(\+srv)?:\/\/\S+/g, '<uri>')}`); process.exit(1); });
}
