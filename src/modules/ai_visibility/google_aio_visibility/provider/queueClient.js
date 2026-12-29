import axios from 'axios';
import { logDataForSeoCall } from '../../../../services/ai/llm.js';

/**
 * The DataForSEO QUEUE calls behind a Google AI Overview run (Google organic, Standard method). One HTTP request each, no retries here:
 * the queue step owns that policy.
 *
 *   postTasks   POST task_post             the ONLY paid call
 *   getTask     GET  task_get/advanced/id  free, and may be repeated: results are kept for 30 days
 *   findByTag   POST serp/id_list          free; finds a task whose post we could not confirm (a crash or a lost answer)
 *
 * Checked against docs.dataforseo.com and with real tasks on 2026-12-29 (research/ai-visibility/REPORT.md, queue test).
 */

const BASE = 'https://api.dataforseo.com/v3/serp';
const ORGANIC = `${BASE}/google/organic`;

const headers = () => ({
  Authorization: `Basic ${Buffer.from(`${process.env.DATAFORSEO_LOGIN || ''}:${process.env.DATAFORSEO_PASSWORD || ''}`).toString('base64')}`,
  'Content-Type': 'application/json',
});

/** The envelope must be OK; a refused envelope means the provider accepted nothing. */
function open(data) {
  if (data?.status_code !== 20000) {
    throw Object.assign(new Error('DataForSEO refused the request'), {
      isApiError: true, apiStatusCode: data?.status_code ?? null, apiStatusMessage: typeof data?.status_message === 'string' ? data.status_message.slice(0, 300) : null,
    });
  }
  return data;
}

const stamp = (d) => `${new Date(d).toISOString().slice(0, 19).replace('T', ' ')} +00:00`;

/** A test that forgot to script the provider must fail, never post paid tasks. */
const refuseInTests = () => { throw Object.assign(new Error('Real DataForSEO queue calls are refused in tests: pass a queueClient'), { isApiError: true, apiStatusCode: 40100 }); };
const defaultHttp = () => (process.env.NODE_TEST_CONTEXT ? { post: async () => refuseInTests(), get: async () => refuseInTests() } : axios);

export function createQueueClient({ http = defaultHttp(), timeoutMs = 60_000 } = {}) {
  return {
    /** @returns {Promise<object[]>} one task object per body, in the same order */
    async postTasks(bodies) {
      const url = `${ORGANIC}/task_post`;
      const res = await http.post(url, bodies, { headers: headers(), timeout: timeoutMs }).catch((error) => { logDataForSeoCall({ url, error }); throw error; });
      logDataForSeoCall({ url, data: res?.data });
      const data = open(res.data);
      return Array.isArray(data.tasks) ? data.tasks : [];
    },

    /** @returns {Promise<object>} the whole response, in the shape of a Live answer (tasks[0].status_code says how the task is doing) */
    async getTask(id) {
      const res = await http.get(`${ORGANIC}/task_get/advanced/${encodeURIComponent(id)}`, { headers: headers(), timeout: timeoutMs });
      return open(res.data);
    },

    /** @returns {Promise<Map<string, {id:string, cost:number|null}>>} tag -> task, for the tasks posted since `from` */
    async findByTag(tags, { from }) {
      // The end must be in the past, or DataForSEO refuses the request (40501).
      const body = [{ datetime_from: stamp(from), datetime_to: stamp(Date.now() - 1_000), limit: 1000, sort: 'desc', include_metadata: true }];
      const res = await http.post(`${BASE}/id_list`, body, { headers: headers(), timeout: timeoutMs });
      const data = open(res.data);
      const task = data.tasks?.[0];
      if (task?.status_code !== 20000) throw Object.assign(new Error('id_list failed'), { isApiError: true, isTaskError: true, taskStatusCode: task?.status_code ?? null });
      const wanted = new Set(tags);
      const found = new Map();
      for (const r of task.result ?? []) {
        const tag = r?.metadata?.tag;
        if (typeof r?.id === 'string' && wanted.has(tag)) found.set(tag, { id: r.id, cost: Number.isFinite(r.cost) ? r.cost : null });
      }
      return found;
    },
  };
}

export default { createQueueClient };
