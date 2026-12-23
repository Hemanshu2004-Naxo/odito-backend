/**
 * Startup check: can the Python worker tell what type a page is? Without it "Schema type doesn't match page" cannot be
 * checked or fixed, while crawling keeps working, so nothing else shows the problem.
 * Asks GET /api/page-type-status (reads no page). Logs one line; never throws and never prints the shared secret.
 */
import axios from 'axios';
import { workerAuthHeaders } from '../../../middleware/workerAuth.js';

const TIMEOUT_MS = 5_000;
const RETRY_DELAYS_MS = [10_000, 20_000]; // the worker is often started just after the backend

const ADVICE = Object.freeze({
  NOT_CONFIGURED: 'PYTHON_WORKER_URL is not set',
  UNREACHABLE: 'the Python worker is not running at this address, or the port is wrong',
  TIMEOUT: `the Python worker did not answer within ${TIMEOUT_MS / 1000} seconds`,
  AUTH_FAILED: 'WORKER_SHARED_SECRET is missing or differs between odito_backend and python_workers',
  OUTDATED: 'the Python worker runs an older version than the backend: deploy and restart python_workers',
  BAD_RESPONSE: 'the Python worker answered with an error: see its log',
});

/** -> { ok, code, status } */
export async function checkPageTypeService({ get = axios.get, workerUrl = process.env.PYTHON_WORKER_URL } = {}) {
  if (!workerUrl) return { ok: false, code: 'NOT_CONFIGURED', status: null };
  try {
    const res = await get(`${workerUrl}/api/page-type-status`, { timeout: TIMEOUT_MS, headers: workerAuthHeaders(), validateStatus: () => true });
    if (res.status === 200 && res.data?.page_types === true) return { ok: true, code: null, status: 200 };
    const code = [401, 403, 503].includes(res.status) ? 'AUTH_FAILED' : res.status === 404 ? 'OUTDATED' : 'BAD_RESPONSE';
    return { ok: false, code, status: res.status };
  } catch (error) {
    return { ok: false, code: ['ECONNABORTED', 'ETIMEDOUT'].includes(error?.code) ? 'TIMEOUT' : 'UNREACHABLE', status: null };
  }
}

export async function runPageTypeStartupCheck({ check = checkPageTypeService, log = console, delays = RETRY_DELAYS_MS, workerUrl = process.env.PYTHON_WORKER_URL } = {}) {
  let result = await check({ workerUrl });
  for (const ms of delays) {
    if (result.ok) break;
    await new Promise((r) => { setTimeout(r, ms).unref?.(); }); // eslint-disable-line no-await-in-loop
    result = await check({ workerUrl }); // eslint-disable-line no-await-in-loop
  }
  if (result.ok) log.log('[PAGE-TYPE] the page-type service answers');
  else log.error(`[PAGE-TYPE] PAGE TYPES CANNOT BE CHECKED | code=${result.code} | status=${result.status ?? 'none'} | url=${workerUrl || 'not set'} | ${ADVICE[result.code]}`);
  return result;
}
