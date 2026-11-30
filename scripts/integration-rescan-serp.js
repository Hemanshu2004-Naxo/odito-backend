/**
 * Integration check: ONE real keyword Rescan (or, with --add, Add keyword) through the actual app code path (rescanKeyword() /
 * addKeywordController() in seoOnboardingController.js), with the real DataForSEO API and the database in MONGO_URI.
 *
 *   node scripts/integration-rescan-serp.js <projectId> "<keyword>" [--add]
 *
 * Standard-first flow: each device posts a high-priority Standard task and sends ONE Live request. A device left "pending" is answered by
 * the Standard worker, which this script starts and waits for (up to ~11 min), printing per-device time to result, attempts and cost.
 * Makes real, billed provider calls and WRITES the result to that project's ranking document, exactly like the buttons.
 * Refuses to run when MONGO_URI points at production (oditoai.com). Credentials are never printed.
 */
import 'dotenv/config';
import mongoose from 'mongoose';

const args = process.argv.slice(2);
const add = args.includes('--add');
const [projectId, keyword] = args.filter((a) => a !== '--add');
if (!projectId || !keyword) { console.error('usage: node scripts/integration-rescan-serp.js <projectId> "<keyword>" [--add]'); process.exit(2); }
if (!process.env.MONGO_URI || /oditoai\.com/i.test(process.env.MONGO_URI)) { console.error('Refusing to run: MONGO_URI is missing or points at production (oditoai.com).'); process.exit(2); }

const { rescanKeyword, addKeywordController } = await import('../src/modules/app_user/controller/seoOnboardingController.js');
const { default: SeoRankingCurrent } = await import('../src/modules/app_user/model/SeoRankingCurrent.js');
const { default: SerpStandardTask } = await import('../src/modules/ranking/standard/SerpStandardTask.js');
const { startStandardSerpWorker } = await import('../src/modules/ranking/standard/serpStandardWorker.js');

await mongoose.connect(process.env.MONGO_URI);
console.log(`[INTEGRATION] db=${mongoose.connection.db.databaseName} | projectId=${projectId} | keyword="${keyword}" | mode=${add ? 'add_keyword' : 'rescan'}`);
const canonical = await SeoRankingCurrent.findOne({ project_id: projectId }).lean();
if (!canonical) { console.error('no ranking document for that project'); process.exit(2); }
const user = await mongoose.connection.db.collection('users').findOne({ _id: canonical.user_id }, { projection: { subscription: 1 } });

const startedAt = Date.now();
let status = null, body = null;
const res = { status(s) { status = s; return this; }, json(b) { body = b; return this; } };
const req = { params: { projectId }, body: { keyword }, user: { _id: canonical.user_id, subscription: user?.subscription ?? { status: 'active' } } };
await (add ? addKeywordController : rescanKeyword)(req, res);
const httpMs = Date.now() - startedAt;
console.log(`[INTEGRATION] http=${status} | success=${body?.success} | httpMs=${httpMs}${body?.success === false ? ` | message=${body?.message}` : ''}`);

const norm = (s) => String(s).toLowerCase().trim();
const readKw = async () => (await SeoRankingCurrent.findOne({ project_id: projectId }).lean())?.keywords?.find((k) => norm(k.keyword) === norm(keyword));
const pick = (s) => s && ({ status: s.status, current_rank: s.current_rank, rank_stale: s.rank_stale, requested_depth: s.requested_depth, depth_reached: s.depth_reached,
  returned_results: s.returned_results, error: s.error, scan_params: s.scan_params, pending_task_id: s.pending_task_id });
const isPending = (kw, d) => (d === 'desktop' ? kw?.desktop_scan : kw?.mobile?.scan)?.status === 'pending';

let kw = await readKw();
const doneAt = { desktop: isPending(kw, 'desktop') ? null : httpMs, mobile: isPending(kw, 'mobile') ? null : httpMs };
if (doneAt.desktop === null || doneAt.mobile === null) {
  console.log(`[INTEGRATION] pending after the request: desktop=${doneAt.desktop === null} mobile=${doneAt.mobile === null} | starting the Standard worker and waiting`);
  const worker = startStandardSerpWorker();
  const deadline = Date.now() + 11 * 60_000;
  while ((doneAt.desktop === null || doneAt.mobile === null) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 2_000));
    kw = await readKw();
    for (const d of ['desktop', 'mobile']) if (doneAt[d] === null && !isPending(kw, d)) { doneAt[d] = Date.now() - startedAt; console.log(`[INTEGRATION] ${d} delivered after ${doneAt[d]}ms`); }
  }
  await worker?.stop();
}

kw = await readKw();
console.log(`[INTEGRATION] desktop current_rank=${kw?.current_rank ?? null} | timeToResultMs=${doneAt.desktop ?? 'not delivered'} | desktop_scan=${JSON.stringify(pick(kw?.desktop_scan))}`);
console.log(`[INTEGRATION] mobile  current_rank=${kw?.mobile?.current_rank ?? null} | timeToResultMs=${doneAt.mobile ?? 'not delivered'} | mobile.scan=${JSON.stringify(pick(kw?.mobile?.scan))}`);
console.log(`[INTEGRATION] maps_rank=${kw?.maps_rank ?? null} | maps_scan.status=${kw?.maps_scan?.status ?? null}`);
const tasks = await SerpStandardTask.find({ keyword, createdAt: { $gte: new Date(startedAt - 5_000) } }).lean();
for (const t of tasks) {
  console.log(`[INTEGRATION] standardTask device=${t.device} | status=${t.status} | priority=${t.priority} | depth=${t.depth} stepDepth=${t.stepDepth} | submissions=${t.attempts} | ` +
    `cost=${t.cost} | submittedAt=${t.submittedAt?.toISOString?.() ?? null} | completedAt=${t.completedAt?.toISOString?.() ?? null} | ` +
    `queueSec=${t.submittedAt && t.completedAt ? Math.round((new Date(t.completedAt) - new Date(t.submittedAt)) / 1000) : null} | subscribers=${t.subscribers?.length ?? 0} | dfsTaskIds=${(t.dfsTaskIds ?? []).join(',')} | lastError=${t.lastError?.code ?? null}`);
}
await mongoose.disconnect();
process.exit(0);
