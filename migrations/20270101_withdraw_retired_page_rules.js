/**
 * Migration 2027-01-01: withdraw the saved findings of two removed page rules ("Broken Links" and "URL(s) longer than 115
 * characters"), so they disappear from projects that have not been audited again yet.
 *
 *   npm run migrate:retired-page-rules -- status    counts the open findings (writes nothing)
 *   npm run migrate:retired-page-rules -- up        open -> excluded (idempotent; no document is deleted)
 *   npm run migrate:retired-page-rules -- down      puts back exactly the findings withdrawn for this reason
 *
 * "excluded" is the existing status for a finding that does not apply: neither outstanding nor counted as fixed. A new audit
 * does the same for its own project (python_workers/.../page_analysis/rules/retired_rules.py; keep the codes in sync).
 *
 * Database: MONGO_URI (+ MONGO_DB_NAME), the same settings the server uses. Pass --db <name> to target another database.
 */
import { pathToFileURL } from 'node:url';

export const RETIRED_RULE_IDS = Object.freeze(['broken_links', 'long_urls']);
const EXCLUDED_BY = 'retired_rule';
const codes = { $in: [...RETIRED_RULE_IDS] };
const issues = (db) => db.collection('seo_page_issues');

export async function status(db) {
  const rows = await issues(db).aggregate([
    { $match: { issue_code: codes, status: 'open' } },
    { $group: { _id: '$issue_code', findings: { $sum: 1 }, projects: { $addToSet: '$projectId' } } },
    { $sort: { _id: 1 } },
  ]).toArray();
  return rows.map((r) => ({ code: r._id, openFindings: r.findings, projects: r.projects.length }));
}

export async function up(db, { at = new Date() } = {}) {
  const r = await issues(db).updateMany(
    { issue_code: codes, status: 'open' },
    { $set: { status: 'excluded', excluded_at: at, excluded_reason: 'rule_removed', excluded_by: EXCLUDED_BY } },
  );
  return { withdrawn: r.modifiedCount };
}

export async function down(db) {
  const r = await issues(db).updateMany(
    { issue_code: codes, status: 'excluded', excluded_by: EXCLUDED_BY },
    { $set: { status: 'open' }, $unset: { excluded_at: '', excluded_reason: '', excluded_by: '' } },
  );
  return { restored: r.modifiedCount };
}

async function main() {
  const [cmd = 'status', ...rest] = process.argv.slice(2);
  if (!['status', 'up', 'down'].includes(cmd)) { console.error('usage: migrate:retired-page-rules -- status|up|down [--db <name>]'); process.exit(2); }
  const dbFlag = rest.indexOf('--db');
  await import('dotenv/config');
  const { MongoClient } = await import('mongodb');
  const client = new MongoClient(process.env.MONGO_URI, { serverSelectionTimeoutMS: 8000 });
  await client.connect();
  try {
    const db = client.db(dbFlag >= 0 ? rest[dbFlag + 1] : (process.env.MONGO_DB_NAME || undefined));
    console.log(`[retired-page-rules] ${cmd} on database "${db.databaseName}"`);
    console.log(JSON.stringify(await { status, up, down }[cmd](db), null, 2));
  } finally { await client.close(); }
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  main().catch((e) => { console.error(e); process.exit(1); });
}
