/**
 * One-off diagnosis of DataForSEO organic SERP failures (task 40101 "Internal SE Server Error").
 *
 *   node scripts/diagnose-serp.js
 *
 * Sends a small, fixed matrix of REAL (billed) requests and saves what came back to scripts/diagnose-output.json.
 * HARD LIMIT: MAX_CALLS DataForSEO HTTP requests in total (every request counts, including free task_get polls); the
 * script refuses to send request MAX_CALLS + 1. Credentials come from DATAFORSEO_LOGIN / DATAFORSEO_PASSWORD and are
 * never printed or written. Refuses to run when MONGO_URI points at production (it does not use MongoDB at all).
 */
import 'dotenv/config';
import axios from 'axios';
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const MAX_CALLS = 20;
const BASE = 'https://api.dataforseo.com/v3/serp/google/organic';
const KEYWORD = 'asg krishna eye center near me';
const CONTROL_KEYWORD = 'eye hospital mumbai';
const LOCATION_CODE = 1007785; // Mumbai
const COORDINATE = '19.0,72.84,2000'; // Parel; "latitude,longitude,radius"
const LANGUAGE = 'en';
const TARGET = 'krishnaeyecentre.com';
const DEVICES = { desktop: { device: 'desktop', os: 'windows' }, mobile: { device: 'mobile', os: 'android' } };

if (/oditoai\.com/i.test(process.env.MONGO_URI ?? '')) {
  console.error('Refusing to run: MONGO_URI points at production (oditoai.com).');
  process.exit(2);
}
if (!process.env.DATAFORSEO_LOGIN || !process.env.DATAFORSEO_PASSWORD) {
  console.error('DATAFORSEO_LOGIN / DATAFORSEO_PASSWORD are not set.');
  process.exit(2);
}

const auth = { Authorization: `Basic ${Buffer.from(`${process.env.DATAFORSEO_LOGIN}:${process.env.DATAFORSEO_PASSWORD}`).toString('base64')}`, 'Content-Type': 'application/json' };
let calls = 0;
const runs = [];
const raw = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function http(method, url, body) {
  if (calls >= MAX_CALLS) throw new Error(`call budget of ${MAX_CALLS} reached; not sending`);
  calls += 1;
  const n = calls;
  const started = Date.now();
  try {
    const res = method === 'post'
      ? await axios.post(url, body, { headers: auth, timeout: 150_000 })
      : await axios.get(url, { headers: auth, timeout: 60_000 });
    return { n, ms: Date.now() - started, httpStatus: res.status, data: res.data };
  } catch (err) {
    return { n, ms: Date.now() - started, httpStatus: err.response?.status ?? null, data: err.response?.data ?? null, transportError: err.code ?? err.message };
  }
}

function summarize(label, params, r) {
  const task = r.data?.tasks?.[0];
  const items = [];
  for (const page of Array.isArray(task?.result) ? task.result : []) for (const it of page?.items ?? []) items.push(it);
  const organic = items.filter((i) => i?.type === 'organic');
  const ranks = organic.map((i) => i.rank_group).filter(Number.isFinite);
  const hit = organic.find((i) => String(i.domain ?? '').toLowerCase().replace(/^www\./, '').endsWith(TARGET));
  const block = task?.result?.[0];
  const row = {
    call: r.n, label, params,
    httpStatus: r.httpStatus, transportError: r.transportError ?? null,
    envelopeStatus: r.data?.status_code ?? null,
    taskStatus: task?.status_code ?? null, taskMessage: task?.status_message ?? null, taskId: task?.id ?? null,
    timeMs: r.ms, envelopeTimeSec: r.data?.time ?? null, taskTimeSec: task?.time ?? null,
    cost: task?.cost ?? r.data?.cost ?? null,
    itemsReturned: items.length, organicReturned: organic.length, deepestOrganicRank: ranks.length ? Math.max(...ranks) : null,
    pagesCount: block?.pages_count ?? null, seResultsCount: block?.se_results_count ?? null,
    itemTypes: [...new Set(items.map((i) => i?.type))],
    targetRank: hit?.rank_group ?? null,
    organicWithoutDomain: organic.filter((i) => !i.domain).length,
  };
  runs.push(row);
  raw.push({ call: r.n, label, params, response: r.data });
  console.log(`#${row.call} ${label} | http=${row.httpStatus} task=${row.taskStatus} "${row.taskMessage}" | ${row.timeMs}ms | cost=${row.cost} | items=${row.itemsReturned} organic=${row.organicReturned} deepest=${row.deepestOrganicRank} | target=${row.targetRank}`);
  return row;
}

const body = (o) => [{ keyword: KEYWORD, language_code: LANGUAGE, location_code: LOCATION_CODE, ...DEVICES.desktop, ...o }];
const live = (label, b, kind = 'advanced') => http('post', `${BASE}/live/${kind}`, b).then((r) => summarize(label, b[0], r));

async function main() {
  // 1-5: live/advanced depth ladder, desktop, sequential.
  for (const depth of [10, 20, 30, 50]) await live(`live/advanced depth=${depth}`, body({ depth }));
  await live('live/advanced depth=100 (desktop, sequential A)', body({ depth: 100 }));
  // 6: mobile right after desktop (the sequential pair is #5 + #6).
  await live('live/advanced depth=100 (mobile, sequential B)', body({ depth: 100, ...DEVICES.mobile }));
  // 7-8: the parallel pair.
  await Promise.all([
    live('live/advanced depth=100 (desktop, parallel)', body({ depth: 100 })),
    live('live/advanced depth=100 (mobile, parallel)', body({ depth: 100, ...DEVICES.mobile })),
  ]);
  // 9: coordinates instead of location_code.
  const coord = body({ depth: 20 });
  delete coord[0].location_code;
  coord[0].location_coordinate = COORDINATE;
  await live('live/advanced depth=20 location_coordinate', coord);
  // 10: live/regular.
  await live('live/regular depth=20', body({ depth: 20 }), 'regular');
  // 11: control keyword.
  await live('CONTROL live/advanced depth=100', [{ ...body({ depth: 100 })[0], keyword: CONTROL_KEYWORD }]);

  // 12+: standard queue, depth 100: task_post then task_get/advanced polled for up to 3 minutes (remaining budget).
  const postBody = body({ depth: 100 });
  const posted = await http('post', `${BASE}/task_post`, postBody);
  const pt = posted.data?.tasks?.[0];
  runs.push({ call: posted.n, label: 'standard task_post depth=100', params: postBody[0], httpStatus: posted.httpStatus, taskStatus: pt?.status_code ?? null, taskMessage: pt?.status_message ?? null, taskId: pt?.id ?? null, timeMs: posted.ms, cost: pt?.cost ?? null });
  raw.push({ call: posted.n, label: 'standard task_post', params: postBody[0], response: posted.data });
  console.log(`#${posted.n} task_post | task=${pt?.status_code} "${pt?.status_message}" | id=${pt?.id} | cost=${pt?.cost}`);
  if (pt?.status_code === 20100 && pt.id) {
    const startedAt = Date.now();
    await sleep(45_000);
    while (Date.now() - startedAt < 180_000 && calls < MAX_CALLS) {
      const g = await http('get', `${BASE}/task_get/advanced/${encodeURIComponent(pt.id)}`);
      const t = g.data?.tasks?.[0];
      if (t?.status_code === 40601 || t?.status_code === 40602) {
        console.log(`#${g.n} task_get | still processing (${t.status_code}) after ${Math.round((Date.now() - startedAt) / 1000)}s`);
        runs.push({ call: g.n, label: 'standard task_get (pending)', httpStatus: g.httpStatus, taskStatus: t.status_code, taskId: pt.id, timeMs: g.ms, cost: 0 });
        await sleep(30_000);
        continue;
      }
      const row = summarize(`standard task_get/advanced depth=100 (ready after ${Math.round((Date.now() - startedAt) / 1000)}s)`, postBody[0], g);
      row.waitSec = Math.round((Date.now() - startedAt) / 1000);
      break;
    }
  }

  const out = path.join(path.dirname(fileURLToPath(import.meta.url)), 'diagnose-output.json');
  const totalCost = runs.reduce((s, r) => s + (Number.isFinite(r.cost) ? r.cost : 0), 0);
  writeFileSync(out, JSON.stringify({ ranAt: new Date().toISOString(), keyword: KEYWORD, locationCode: LOCATION_CODE, callsUsed: calls, totalCost, runs, raw }, null, 1));
  console.log(`\ncalls used: ${calls}/${MAX_CALLS} | total cost: $${totalCost.toFixed(4)} | saved ${out}`);
  console.table(runs.map(({ call, label, taskStatus, timeMs, cost, organicReturned, deepestOrganicRank, targetRank }) => ({ call, label, taskStatus, timeMs, cost, organicReturned, deepestOrganicRank, targetRank })));
}

main().catch((err) => { console.error('diagnosis aborted:', err.message); process.exit(1); });
