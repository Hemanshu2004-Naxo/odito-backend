/**
 * DEV-ONLY check of the central AI usage log: runs ONE real, read-only agent question (real Claude call, costs a few
 * cents) in this process with the same runner the API uses, then prints the llm_calls rows it created, the run's
 * counters, and whether the summed costUsd equals the run's costEstimate.usd.
 *
 * Usage (from odito_backend/): node --env-file=../devchecks.env scripts/aiUsageVerify.js ["question text"]
 * Needs AGENT_SMOKE_PROJECT_ID (a dev project) plus odito_backend/.env (MONGO_URI, ANTHROPIC_API_KEY).
 * Refuses NODE_ENV=production and any MONGO_URI on oditoai.com. Prints no key or credential.
 */
import dotenv from 'dotenv';
import mongoose from 'mongoose';

dotenv.config();
const env = process.env;
if (String(env.NODE_ENV || '').toLowerCase() === 'production' || /oditoai\.com/i.test(String(env.MONGO_URI || ''))) {
  console.error('REFUSED: production environment.'); process.exit(2);
}
const projectId = env.AGENT_SMOKE_PROJECT_ID;
if (!/^[a-f0-9]{24}$/i.test(String(projectId || ''))) { console.error('REFUSED: AGENT_SMOKE_PROJECT_ID is missing or invalid.'); process.exit(2); }
const question = process.argv[2] || 'Which of my pages have the most SEO issues right now? Just list the top 3, no changes.';

const { default: connectDB } = await import('../src/config/database.js');
await connectDB();
const { default: SeoProject } = await import('../src/modules/app_user/model/SeoProject.js');
const { default: AgentRun } = await import('../src/modules/agent/model/AgentRun.js');
const { getAgentRunner } = await import('../src/modules/agent/service/agentRunner.js');
const { ensureLlmUsageIndexes } = await import('../src/services/ai/llmUsageIndexes.js');

console.log('indexes:', JSON.stringify(await ensureLlmUsageIndexes()));
const project = await SeoProject.findById(projectId).select('user_id main_url').lean();
if (!project) { console.error('REFUSED: project not found.'); process.exit(2); }

const runner = await getAgentRunner();
const { runId } = await runner.startRun({ projectId, userId: String(project.user_id), planId: null, task: { kind: 'custom', text: question } });
console.log(`run ${runId} started on ${project.main_url}: "${question}"`);
await runner.waitFor(runId);

const run = await AgentRun.findById(runId).lean();
const rows = await mongoose.connection.db.collection('llm_calls').find({ runId: new mongoose.Types.ObjectId(runId) }).sort({ createdAt: 1 }).toArray();
console.log(`\nrun: status=${run.status} stopReason=${run.stopReason} model=${run.model} taskType=${run.taskType}`);
console.log('run.counters:', JSON.stringify(run.counters));
console.log('run.costEstimate:', JSON.stringify(run.costEstimate));
console.log(`\nllm_calls rows (${rows.length}):`);
for (const r of rows) {
  console.log(JSON.stringify({
    createdAt: r.createdAt, purpose: r.purpose, step: r.step, attempt: r.attempt, model: r.model, requestId: r.requestId,
    usage: r.usage, cacheTtl: r.cacheTtl, costUsd: r.costUsd, error: r.error,
    userId: String(r.userId), projectId: String(r.projectId),
  }));
}
const sum = (k) => rows.reduce((a, r) => a + (r.usage?.[k] || 0), 0);
const sumCost = rows.reduce((a, r) => a + (r.costUsd || 0), 0);
const c = run.counters || {};
const checks = [
  ['inputTokens', sum('input_tokens'), c.inputTokens],
  ['outputTokens', sum('output_tokens'), c.outputTokens],
  ['cacheReadTokens', sum('cache_read_input_tokens'), c.cacheReadTokens],
  ['cacheWriteTokens', sum('cache_creation_input_tokens'), c.cacheWriteTokens],
];
console.log('\nchecks:');
for (const [k, a, b] of checks) console.log(`  ${a === b ? 'OK  ' : 'FAIL'} ${k}: sum of rows ${a} = run ${b}`);
const costOk = Math.abs(sumCost - (run.costEstimate?.usd || 0)) < 1e-9;
console.log(`  ${costOk ? 'OK  ' : 'FAIL'} cost: sum of rows costUsd ${sumCost} = run costEstimate.usd ${run.costEstimate?.usd}`);
console.log(`  ${rows.length >= (c.steps || 0) ? 'OK  ' : 'FAIL'} rows ${rows.length} >= steps ${c.steps} (every attempt has its own row)`);
await mongoose.disconnect();
process.exit(checks.every(([, a, b]) => a === b) && costOk ? 0 : 1);
