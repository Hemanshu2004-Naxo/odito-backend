import { aioItem, organic } from './fixtures.js';

/**
 * A scripted DataForSEO queue. It keeps every posted task, so a test can count what was PAID (posts), not only what was asked.
 *   plan(task, nthForQuestion) -> { code = 20000, overview = true, polls = 0, cost } decides how a posted task ends
 *   onPost(bodies)             -> 'lost'    the tasks exist, but the answer never arrives (timeout)
 *                                 'hang'    the tasks exist, the call never returns (the process dies here)
 *                                 'down'    nothing arrives at DataForSEO
 */
export const PRICE = { 1: 0.0018, 2: 0.0036 };
export function fakeQueue({ plan = () => ({}), onPost = () => null, down = () => false } = {}) {
  const tasks = new Map();
  const calls = { post: 0, get: 0, find: 0 };
  const refused = () => Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED', isAxiosError: true });
  const client = {
    async postTasks(bodies) {
      calls.post += 1;
      const how = down() ? 'down' : onPost(bodies, calls.post);
      if (how === 'down') throw refused();
      const out = bodies.map((body) => {
        const n = [...tasks.values()].filter((t) => t.keyword === body.keyword).length + 1;
        const t = { id: `t${tasks.size + 1}`, tag: body.tag, keyword: body.keyword, priority: body.priority, body, polls: 0, gets: 0 };
        t.end = { code: 20000, overview: true, polls: 0, ...plan(t, n) };
        t.cost = t.end.cost ?? (t.end.code === 20000 || t.end.code === 40106 ? PRICE[t.priority] : 0);
        tasks.set(t.id, t);
        return { id: t.id, status_code: 20100, status_message: 'Task Created.', cost: PRICE[t.priority] };
      });
      if (how === 'lost') throw Object.assign(new Error('timeout of 60000ms exceeded'), { code: 'ECONNABORTED', isAxiosError: true });
      if (how === 'hang') return new Promise(() => {});
      return out;
    },
    async getTask(id) {
      calls.get += 1;
      if (down()) throw refused();
      const t = tasks.get(id);
      t.gets += 1;
      if (t.polls < t.end.polls) { t.polls += 1; return { status_code: 20000, tasks: [{ id, status_code: 40602, status_message: 'Task In Queue.', cost: 0, result: null }] }; }
      const result = [20000, 40106].includes(t.end.code) ? [{ datetime: '2026-12-29 08:27:06 +00:00', check_url: 'https://www.google.com/search?q=x', items_count: 1, items: t.end.overview ? [organic, aioItem()] : [organic] }] : null;
      return { status_code: 20000, tasks: [{ id, status_code: t.end.code, status_message: 'x', cost: t.cost, result }] };
    },
    async findByTag(tags) {
      calls.find += 1;
      if (down()) throw refused();
      return new Map([...tasks.values()].filter((t) => tags.includes(t.tag)).map((t) => [t.tag, { id: t.id, cost: t.cost }]));
    },
  };
  return { client, tasks, calls, paid: () => tasks.size, billed: () => Math.round([...tasks.values()].reduce((a, t) => a + t.cost, 0) * 1e6) / 1e6 };
}
