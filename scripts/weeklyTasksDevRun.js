#!/usr/bin/env node
/**
 * Weekly Tasks — dev-only real run on LOCAL dev data (Step 1 check). Never for production.
 *
 *   node scripts/weeklyTasksDevRun.js --project <id> [--project <id> ...]       dry run (reads only, writes nothing)
 *   node scripts/weeklyTasksDevRun.js --project <id> --generate                  creates this week's plan in the local DB
 *   ... --crawl-max-age-days 60 --gbp-max-age-days 7                             override freshness limits (stale dev data)
 *   ... --llm                                                                     let --generate call Claude for explanations (off by default)
 *
 * Refuses to run unless MONGO_URI points at localhost and NODE_ENV is not production. It only reads Mongo and (with
 * --generate) writes weekly_plans / weekly_tasks / task_events. It never calls WordPress, Google or DataForSEO and
 * never previews, approves or applies anything. Prints ids, counts, URLs and titles only (no credentials).
 */
import 'dotenv/config';
import mongoose from 'mongoose';
import { createGenerator } from '../src/modules/weekly_tasks/service/generator.js';
import { weeklyConfig } from '../src/modules/weekly_tasks/config.js';

const args = process.argv.slice(2);
const projects = args.flatMap((a, i) => (a === '--project' ? [args[i + 1]] : [])).filter(Boolean);
const generate = args.includes('--generate');
const useLlm = args.includes('--llm'); // real Claude calls only when asked for
const crawlIdx = args.indexOf('--crawl-max-age-days');
const crawlDays = crawlIdx >= 0 ? Number(args[crawlIdx + 1]) : null;
const gbpIdx = args.indexOf('--gbp-max-age-days');
const gbpDays = gbpIdx >= 0 ? Number(args[gbpIdx + 1]) : null;

if (process.env.NODE_ENV === 'production') { console.error('Refusing: NODE_ENV=production'); process.exit(1); }
if (!/^mongodb:\/\/(localhost|127\.0\.0\.1)(:\d+)?\//.test(process.env.MONGO_URI || '')) { console.error('Refusing: MONGO_URI is not a local database'); process.exit(1); }
if (!projects.length || projects.some((p) => !mongoose.isValidObjectId(p))) { console.error('Usage: --project <ObjectId> [--generate] [--crawl-max-age-days N]'); process.exit(1); }

const base = weeklyConfig();
const config = Object.freeze({ ...base, llm: Object.freeze({ ...base.llm, enabled: useLlm && base.llm.enabled }), freshness: Object.freeze({ ...base.freshness, ...(Number.isFinite(crawlDays) ? { crawlDays } : {}), ...(Number.isFinite(gbpDays) ? { gbpDays } : {}) }) });

const short = (s, n = 90) => (typeof s === 'string' && s.length > n ? `${s.slice(0, n - 1)}…` : s);

async function main() {
  await mongoose.connect(process.env.MONGO_URI);
  console.log(`db=${mongoose.connection.name} mode=${generate ? 'generate' : 'dry-run'} llm=${config.llm.enabled} crawlMaxAgeDays=${config.freshness.crawlDays} gbpMaxAgeDays=${config.freshness.gbpDays}`);
  const gen = createGenerator({ config });
  for (const projectId of projects) {
    console.log(`\n=== project ${projectId}`);
    const dry = await gen.generatePlan({ projectId, dryRun: true });
    console.log(`week ${dry.weekKey} (${dry.timezone}) · crawl age ${dry.freshness.crawl.ageDays ?? '—'} d used=${dry.freshness.crawl.used} · gbp posts age ${dry.freshness.gbpPosts.ageDays ?? '—'} d used=${dry.freshness.gbpPosts.used}`);
    console.log(`candidates ${dry.candidates.length} · selected ${dry.selected.length}`);
    for (const n of dry.notes) console.log(`  note ${n.code}: ${n.text}`);
    for (const c of dry.selected) {
      console.log(`  [${c.type}] ${c.catalogId} score=${c.score.total} (impact ${c.score.impact}, effort ${c.score.effort}, fresh ${c.score.freshness})${c.manualFallback ? ' manual-fallback' : ''}`);
      for (const t of c.targets) {
        const s = c.suggestions?.[t.url];
        if (t.url) console.log(`     ${t.url}\n       suggestion: ${s ? `"${short(s.value)}" (${s.source})` : 'none — owner types it'}`);
        else console.log(`     ${t.kind} ${t.refId ?? ''} ${JSON.stringify(c.evidence?.values)}`);
      }
    }
    if (generate) {
      const out = await gen.generatePlan({ projectId, trigger: 'test' });
      console.log(`generated: created=${out.created} plan=${out.plan?._id} status=${out.plan?.status} tasks=${out.plan?.counts?.total} notes=${out.plan?.notes?.length} llmCalls=${out.plan?.llm?.calls ?? 0} llmFallbacks=${out.plan?.llm?.fallbacks ?? 0}`);
      for (const t of out.tasks || []) console.log(`  [${t.explanation?.source}] ${t.explanation?.title}
     ${t.explanation?.why}`);
    }
  }
  await mongoose.disconnect();
}

main().catch(async (e) => { console.error('failed:', e?.code || e?.name, e?.message); await mongoose.disconnect().catch(() => {}); process.exit(1); });
