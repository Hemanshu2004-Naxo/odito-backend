import { LoggerUtil } from '../../../../utils/LoggerUtil.js';
import { serpFor, buildGoogleAioRequest } from '../provider/requestBuilder.js';
import { parseGoogleAioResponse } from '../provider/responseParser.js';
import { GOOGLE_AIO_ERROR, classifyProviderError } from '../provider/providerErrors.js';
import * as qe from '../services/queueEvidence.js';

/**
 * The Google part of a run through the DataForSEO queue: post the questions, save each task id at once, collect the answers when they are
 * ready. Collecting is free and repeatable, so a restart (at any line) collects the existing tasks and never pays twice.
 *
 *   priority 1 (normal)  automatic runs: cheapest, usually 3 minutes
 *   priority 2 (high)    a user pressed Run
 *
 * "No overview" from the normal queue is checked ONCE more at high priority: in the queue test both such answers did have an overview.
 * A task that failed at DataForSEO is posted again about a minute later, at most `maxReposts` times. When DataForSEO cannot be reached
 * nothing is failed: the step reports an outage and the run waits.
 */

const SERVICE = 'GoogleAioQueueStep';
const STILL_WORKING = new Set([20100, 40601, 40602]);
const NOT_FOUND = new Set([40400, 40401]);
/** Transport errors after which the provider certainly received nothing. */
const NEVER_SENT = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'ENETUNREACH']);
const round6 = (n) => Math.round(n * 1e6) / 1e6;

export function createQueueStep({ run, d, state, budget, blocked, buildSuccessPatch, onSettled }) {
  const { config } = d;
  const q = config.queue;
  const client = d.queueClient;
  const runId = String(run._id);
  const ev = d.EvidenceModel ? { Model: d.EvidenceModel } : {};
  const at = (ms) => new Date(d.now().getTime() + ms);
  const high = (p) => p === 2;
  const graceOf = (doc) => (high(doc.task?.priority) ? q.confirmGraceMs.high : q.confirmGraceMs.normal);
  const step = { outage: false, costStop: false };

  const attemptLogOf = (doc, last) => [...(doc.task.history || []), last].map((h, i) => ({ attempt: i + 1, outcome: h.outcome ?? h.code, httpStatus: 200, providerCode: h.code, cost: h.cost ?? null, durationMs: null }));

  async function save(doc, patch, from) {
    const hold = doc.task?.hold ?? 0;
    const done = await qe.finish({ doc, patch, from, ...ev });
    if (!done) return; // another worker finished it
    budget.settle(hold, round6((patch.cost ?? 0) - (doc.task?.paid ?? 0)));
    await onSettled({ questionId: doc.questionId, patch });
  }

  function failurePatch(doc, { code, error = null, cost }) {
    return {
      status: 'failed', attempts: doc.task?.round ?? 1, errorCode: code, errorClass: error?.fatal ? 'fatal' : (error ? (error.retryable ? 'retryable' : 'non_retryable') : 'retryable'), retryable: error ? Boolean(error.retryable) : true,
      diagnostics: { httpStatus: error?.httpStatus ?? 200, providerCode: error?.providerCode ?? null, providerMessage: error?.providerMessage ?? null, taskIdReturned: Boolean(doc.task?.id), attemptLog: attemptLogOf(doc, { code: error?.providerCode ?? null, outcome: code, cost }), durationMs: null },
      cost: round6((doc.task?.paid ?? 0) + (cost ?? 0)), costStatus: cost == null ? 'unknown' : 'reported', costUnit: config.costUnit,
      providerRequestId: doc.task?.id ?? null, completedAt: d.now(), durationMs: Math.max(0, d.now() - new Date(doc.startedAt ?? d.now())),
    };
  }

  /** A failed task: post again (bounded), keep the first "no overview" if that was only a recheck, or record the failure. */
  async function taskFailed(doc, error, cost) {
    const partial = error.code === GOOGLE_AIO_ERROR.PARTIAL_RESULTS;
    const before = (doc.task.history || []).filter((h) => h.code !== 20000);
    const again = error.retryable && (partial ? !before.some((h) => h.code === 40106) : true) && before.length < q.maxReposts;
    if (again) {
      if (await qe.scheduleRepost({ doc, cost, code: error.providerCode, priority: doc.task.priority, reason: partial ? 'partial' : 'provider_error', postAt: at(q.repostDelayMs), ...ev })) budget.settle(doc.task.hold ?? 0, cost ?? doc.task.hold ?? 0);
      return;
    }
    if (doc.task.fallback) await save(doc, { ...doc.task.fallback, cost: round6(doc.task.paid + (cost ?? 0)) }, 'waiting');
    else await save(doc, failurePatch(doc, { code: error.code, error, cost }), 'waiting');
  }

  async function collect(doc) {
    let data;
    try {
      data = await client.getTask(doc.task.id);
    } catch (raw) {
      // Reading is free: a failed read says nothing about the task.
      const error = classifyProviderError(raw);
      step.outage = true;
      LoggerUtil.warn(`${SERVICE}: could not read a task`, { runId, code: error.code, httpStatus: error.httpStatus });
      await qe.postponePoll({ doc, nextPollAt: at(q.pollMs.normal), ...ev });
      return;
    }
    const task = data.tasks?.[0];
    const code = task?.status_code ?? null;
    const age = d.now() - new Date(doc.task.waitFrom ?? doc.task.postedAt);
    if (STILL_WORKING.has(code) || (NOT_FOUND.has(code) && age < q.notFoundGraceMs)) {
      if (age > (high(doc.task.priority) ? q.maxWaitMs.high : q.maxWaitMs.normal)) {
        if (doc.task.fallback) await save(doc, { ...doc.task.fallback, cost: round6(doc.task.paid + (doc.task.cost ?? 0)) }, 'waiting');
        else await save(doc, failurePatch(doc, { code: 'GOOGLE_AIO_TASK_TIMEOUT', cost: doc.task.cost }), 'waiting');
        return;
      }
      await qe.postponePoll({ doc, nextPollAt: at(high(doc.task.priority) ? q.pollMs.high : q.pollMs.normal), ...ev });
      return;
    }
    const cost = Number.isFinite(task?.cost) ? task.cost : doc.task.cost;
    let parsed;
    try {
      if (code !== 20000 && code !== 40106) throw Object.assign(new Error('task failed'), { isApiError: true, isTaskError: true, taskStatusCode: code, taskStatusMessage: task?.status_message, taskId: doc.task.id, taskCost: cost });
      parsed = parseGoogleAioResponse(data);
    } catch (raw) {
      await taskFailed(doc, classifyProviderError(raw), cost);
      return;
    }

    const total = round6((doc.task.paid ?? 0) + (cost ?? 0));
    const body = buildGoogleAioRequest({ question: doc.questionText, serp: serpFor(run, doc), tag: doc.task.tag });
    const patch = buildSuccessPatch({
      result: { ...parsed, cost: cost == null ? null : total, requestId: doc.task.id, request: { ...body, priority: doc.task.priority }, attempts: doc.task.round, attemptLog: attemptLogOf(doc, { code, outcome: 'ok', cost }), durationMs: Math.max(0, d.now() - new Date(doc.startedAt)) },
      serp: run.serp, target: run.target, config, now: d.now(),
    });
    const shown = Boolean(parsed.aiOverview);
    if (!shown && !high(doc.task.priority) && !state.cancel && !state.fatal) {
      if (await qe.scheduleRepost({ doc, cost, code, priority: 2, reason: 'recheck_no_overview', postAt: null, fallback: patch, ...ev })) budget.settle(doc.task.hold ?? 0, cost ?? doc.task.hold ?? 0);
      return;
    }
    await save(doc, patch, 'waiting');
  }

  const inLanes = async (items, size, fn) => {
    const left = [...items];
    await Promise.all(Array.from({ length: Math.min(size, left.length) }, async () => { while (left.length && !state.lost) await fn(left.shift()); }));
  };

  /** Posts whose answer never arrived (a crash, a timeout): look them up by their tag; only a task that does not exist is posted again. */
  async function confirmPosts() {
    const docs = await qe.listUnconfirmed({ runId, ...ev });
    if (!docs.length) return;
    let found;
    try {
      found = await client.findByTag(docs.map((x) => x.task.tag), { from: new Date(Math.min(...docs.map((x) => new Date(x.task.postAttemptedAt).getTime())) - 5 * 60_000) });
    } catch (raw) {
      step.outage = true;
      LoggerUtil.warn(`${SERVICE}: could not look up posted tasks`, { runId, code: classifyProviderError(raw).code });
      return;
    }
    for (const doc of docs) {
      const hit = found.get(doc.task.tag);
      if (hit) await qe.markPosted({ runId, questionId: doc.questionId, tag: doc.task.tag, id: hit.id, cost: hit.cost, postedAt: new Date(doc.task.postAttemptedAt), nextPollAt: d.now(), ...ev });
      else if (d.now() - new Date(doc.task.postAttemptedAt) > graceOf(doc) && await qe.unpost({ doc, ...ev })) budget.settle(doc.task.hold ?? 0, 0);
    }
  }

  /** A recheck that will not be sent any more: the first, valid answer stands. */
  async function keepFirstAnswers() {
    for (const doc of (await qe.listOpen({ runId, ...ev })).filter((x) => x.status === 'pending' && x.task?.fallback)) await save(doc, { ...doc.task.fallback, cost: doc.task.paid }, 'pending');
  }

  async function postDue() {
    if (state.lost) return;
    if (state.cancel || state.fatal) { await keepFirstAnswers(); return; }
    const due = (await qe.listToPost({ runId, now: d.now(), ...ev })).filter((x) => !blocked.has(x.questionId));
    const reserve = config.callReserve;
    const batch = [];
    for (const doc of due) {
      if (!budget.tryReserve(reserve)) {
        if (doc.task?.fallback) await save(doc, { ...doc.task.fallback, cost: doc.task.paid }, 'pending');
        else step.costStop = true;
        continue;
      }
      const priority = doc.task?.priority ?? run.policy?.priority ?? 1;
      const tag = `odito-gaio:${runId}:${doc.questionId}:${(doc.task?.posts ?? 0) + 1}`.slice(0, 255);
      const claimed = await qe.claimForPost({ runId, questionId: doc.questionId, workerId: d.workerId, tag, priority, hold: reserve, now: d.now(), ...ev });
      if (!claimed) { budget.settle(reserve, 0); continue; }
      batch.push({ doc: claimed, body: { ...buildGoogleAioRequest({ question: claimed.questionText, serp: serpFor(run, claimed), tag }), priority } });
    }
    if (!batch.length) return;

    const giveBack = async ({ doc }, postAt = null) => { if (await qe.unpost({ doc, postAt, ...ev })) budget.settle(doc.task.hold, 0); };
    let tasks;
    try {
      tasks = await client.postTasks(batch.map((b) => b.body));
    } catch (raw) {
      const error = classifyProviderError(raw);
      const refused = raw?.isApiError || (error.httpStatus >= 400 && error.httpStatus < 500) || NEVER_SENT.has(raw?.code);
      LoggerUtil.warn(`${SERVICE}: posting failed`, { runId, code: error.code, httpStatus: error.httpStatus, providerCode: error.providerCode, refused: Boolean(refused) });
      if (error.fatal) state.fatal = error.code;
      else step.outage = true;
      if (refused) for (const b of batch) await giveBack(b); // otherwise DataForSEO may have them: confirmPosts finds out
      return;
    }
    for (let i = 0; i < batch.length; i += 1) {
      const { doc } = batch[i];
      const task = tasks[i];
      if (task?.status_code === 20100 && typeof task.id === 'string') {
        await qe.markPosted({ runId, questionId: doc.questionId, tag: doc.task.tag, id: task.id, cost: Number.isFinite(task.cost) ? task.cost : null, postedAt: d.now(), nextPollAt: at(high(doc.task.priority) ? q.firstPollMs.high : q.firstPollMs.normal), ...ev });
      } else if (task) {
        const error = classifyProviderError(Object.assign(new Error('rejected'), { isApiError: true, isTaskError: true, taskStatusCode: task.status_code, taskStatusMessage: task.status_message, taskCost: task.cost }));
        if (error.fatal) { state.fatal = error.code; await giveBack(batch[i]); } else if (error.retryable) { step.outage = true; await giveBack(batch[i], at(q.repostDelayMs)); } else await save(doc, failurePatch(doc, { code: error.code, error, cost: task.cost ?? 0 }), 'running');
      }
    }
  }

  return {
    state: step,
    /** One round: confirm lost posts, collect what is ready, post what is due (including rechecks the collection just asked for). */
    async tick() {
      step.outage = false;
      step.costStop = false; // answers that came in cheaper than reserved may have made room
      await confirmPosts();
      await inLanes(await qe.listWaiting({ runId, dueBy: d.now(), ...ev }), q.getConcurrency, collect);
      await postDue();
      state.costStop = step.costStop; // the worker records why the rest was not sent
    },
    /** Questions that still need something from Google; pending ones that will never be sent (no money, account problem) do not count. */
    async open() {
      const docs = await qe.listOpen({ runId, ...ev });
      return docs.filter((x) => x.status !== 'pending' || !(state.fatal || (step.costStop && !x.task?.fallback)));
    },
    nextDueMs(docs) {
      const due = (x) => {
        if (x.status === 'waiting') return x.task.nextPollAt;
        if (x.status === 'pending') return x.task?.postAt;
        return at(15_000); // an unconfirmed post: look it up again soon, but not every second
      };
      return Math.max(0, Math.min(...docs.map((x) => new Date(due(x) ?? d.now()).getTime())) - d.now().getTime());
    },
    /** The user cancelled: tasks already paid for are recorded with their price; their answers are not used. */
    async cancelWaiting() {
      await keepFirstAnswers();
      for (const doc of await qe.listWaiting({ runId, ...ev })) {
        await save(doc, { status: 'cancelled', errorCode: 'RUN_CANCELLED', errorClass: 'cancelled', cost: round6((doc.task.paid ?? 0) + (doc.task.cost ?? 0)), costUnit: config.costUnit, costStatus: 'reported', completedAt: d.now() }, 'waiting');
      }
    },
    /** DataForSEO was unreachable for too long: what was never answered fails, and can be retried by the user. */
    async giveUp() {
      for (const doc of await qe.listOpen({ runId, ...ev })) {
        if (doc.task?.fallback) await save(doc, { ...doc.task.fallback, cost: round6((doc.task.paid ?? 0) + (doc.task.cost ?? 0)) }, doc.status);
        else await save(doc, failurePatch(doc, { code: doc.task?.id ? 'GOOGLE_AIO_TASK_TIMEOUT' : GOOGLE_AIO_ERROR.UNAVAILABLE, cost: doc.task?.id ? doc.task.cost : (doc.task?.hold ?? 0) }), doc.status);
      }
    },
  };
}

export default { createQueueStep };
