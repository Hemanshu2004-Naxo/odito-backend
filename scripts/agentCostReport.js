/**
 * Agent cost report (admin, READ ONLY): estimated Claude spend of AI Agent runs from agent_runs.costEstimate.
 *
 *   node scripts/agentCostReport.js            last 7 days
 *   node scripts/agentCostReport.js --days 30
 *   node scripts/agentCostReport.js --runs 20  also list the 20 newest runs
 *
 * Prints: today's total (UTC) against DAILY_CLAUDE_BUDGET_USD, the average and total cost per task type and model,
 * and (with --runs) one line per run. Costs are ESTIMATES from MODEL_PRICES in src/modules/agent/config.js.
 * Never writes anything. Prints no project names, user ids or request text.
 */
import 'dotenv/config';
import mongoose from 'mongoose';
import AgentRun from '../src/modules/agent/model/AgentRun.js';
import { costControlsConfig, utcDayStart } from '../src/modules/agent/costControls.js';

const arg = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`);
  const n = i >= 0 ? Number.parseInt(process.argv[i + 1], 10) : NaN;
  return Number.isInteger(n) && n > 0 ? n : fallback;
};
const days = arg('days', 7);
const listRuns = arg('runs', 0);
const usd = (n) => `$${(Number(n) || 0).toFixed(4)}`;

async function main() {
  await mongoose.connect(process.env.MONGO_URI);
  const today = utcDayStart(new Date());
  const since = new Date(today.getTime() - (days - 1) * 24 * 60 * 60 * 1000);
  const budget = costControlsConfig(process.env).dailyBudgetUsd;

  const [todayRow] = await AgentRun.aggregate([
    { $match: { createdAt: { $gte: today } } },
    { $group: { _id: null, usd: { $sum: '$costEstimate.usd' }, runs: { $sum: 1 } } },
  ]);
  console.log(`Today (UTC ${today.toISOString().slice(0, 10)}): ${usd(todayRow?.usd)} over ${todayRow?.runs || 0} runs · daily budget ${budget > 0 ? usd(budget) : 'off'}`);

  const byType = await AgentRun.aggregate([
    { $match: { createdAt: { $gte: since } } },
    { $group: {
      _id: { taskType: { $ifNull: ['$taskType', '(before cost controls)'] }, model: '$model' },
      runs: { $sum: 1 }, usd: { $sum: '$costEstimate.usd' }, avgUsd: { $avg: '$costEstimate.usd' },
      avgSteps: { $avg: '$counters.steps' }, avgInput: { $avg: '$counters.inputTokens' }, avgOutput: { $avg: '$counters.outputTokens' },
      avgCacheRead: { $avg: '$counters.cacheReadTokens' }, unpriced: { $sum: { $cond: [{ $eq: ['$costEstimate.pricingKnown', false] }, 1, 0] } },
    } },
    { $sort: { '_id.taskType': 1, usd: -1 } },
  ]);
  console.log(`\nLast ${days} day(s), per task type and model:`);
  console.table(byType.map((r) => ({
    taskType: r._id.taskType, model: r._id.model, runs: r.runs, total: usd(r.usd), avgPerRun: usd(r.avgUsd),
    avgSteps: Math.round((r.avgSteps || 0) * 10) / 10, avgInputTok: Math.round(r.avgInput || 0), avgOutputTok: Math.round(r.avgOutput || 0),
    avgCacheReadTok: Math.round(r.avgCacheRead || 0), unpriced: r.unpriced,
  })));

  // Social-media AI (social_ai_calls: one record per Claude call, since 2026-12-01).
  const SocialAICall = (await import('../src/modules/social_meta/model/SocialAICall.js')).default;
  const [socialToday] = await SocialAICall.aggregate([
    { $match: { createdAt: { $gte: today } } },
    { $group: { _id: null, usd: { $sum: '$costEstimate.usd' }, calls: { $sum: 1 } } },
  ]);
  const social = await SocialAICall.aggregate([
    { $match: { createdAt: { $gte: since } } },
    { $group: {
      _id: { purpose: '$purpose', model: '$model' }, calls: { $sum: 1 }, failed: { $sum: { $cond: ['$ok', 0, 1] } },
      usd: { $sum: '$costEstimate.usd' }, avgUsd: { $avg: '$costEstimate.usd' },
      avgInput: { $avg: '$inputTokens' }, avgOutput: { $avg: '$outputTokens' },
    } },
    { $sort: { usd: -1 } },
  ]);
  console.log(`\nSocial-media AI, last ${days} day(s), per purpose and model:`);
  if (social.length) {
    console.table(social.map((r) => ({
      purpose: r._id.purpose, model: r._id.model, calls: r.calls, failed: r.failed, total: usd(r.usd), avgPerCall: usd(r.avgUsd),
      avgInputTok: Math.round(r.avgInput || 0), avgOutputTok: Math.round(r.avgOutput || 0),
    })));
  } else console.log('  (no calls recorded yet)');
  console.log(`\nAll of Odito today (agent + social AI): ${usd((todayRow?.usd || 0) + (socialToday?.usd || 0))} · agent ${usd(todayRow?.usd)} · social ${usd(socialToday?.usd)} over ${socialToday?.calls || 0} calls`);
  console.log('Not yet recorded per call: recommendations, campaigns, weekly tasks text, investigations, Google AI Overview add-on.');

  if (listRuns) {
    const runs = await AgentRun.find({}, { taskType: 1, model: 1, status: 1, stopReason: 1, counters: 1, costEstimate: 1, createdAt: 1, 'costPlan.focus': 1 })
      .sort({ createdAt: -1 }).limit(listRuns).lean();
    console.log(`\nNewest ${runs.length} run(s):`);
    console.table(runs.map((r) => ({
      run: String(r._id), at: r.createdAt?.toISOString().slice(0, 16), taskType: r.taskType || '-', focus: r.costPlan?.focus || '-', model: r.model,
      status: r.status, stop: r.stopReason, steps: r.counters?.steps || 0, inTok: r.counters?.inputTokens || 0, outTok: r.counters?.outputTokens || 0,
      cacheRead: r.counters?.cacheReadTokens || 0, cacheWrite: r.counters?.cacheWriteTokens || 0, cost: usd(r.costEstimate?.usd),
    })));
  }
}

main().catch((e) => { console.error(e?.message || e); process.exitCode = 1; }).finally(() => mongoose.disconnect());
