/**
 * "Schema type doesn't match page", all pages at once (AI Agent card). Mounted in agent/routes/agentRunRoutes.js under
 * /api/projects/:projectId/agent/schema-type-checks: `auth` + validateProjectAccess() on every route, and the check is
 * always loaded with that project id.
 *
 *   GET  /:checkId            the card (?refresh=1 reads the plugin state again)
 *   POST /:checkId/restart    "Try again": reads the pages that could not be checked once more -> the card
 *   POST /:checkId/preview    { urls?, types?, services?, edits?, existing? }  -> before/after for these pages
 *   POST /:checkId/apply      { pages: [{ url, planId, fingerprint }] } the versions the owner approved
 */
import service, { MAX_CHECK_PAGES } from '../service/schemaTypeCheck.js';

const fail = (res, status, code, message) => res.status(status).json({ success: false, code, message });
const isUrl = (u) => typeof u === 'string' && u.length <= 2048;
const userOf = (req) => req.user?._id || req.user?.id || null;

function background(run, what) {
  Promise.resolve().then(run).catch((e) => console.error(`[SCHEMA-TYPE] ${what} crashed: ${e?.message}`));
}

const handler = (name, fn) => async (req, res) => {
  try { return await fn(req, res); } catch (error) {
    if (['FixPlanError', 'WordPressConnectionError'].includes(error?.name) && error.code) return fail(res, error.statusCode || error.status || 409, error.code, error.message);
    console.error(`[SCHEMA-TYPE] ${name} failed | projectId=${req.projectId}: ${error?.message}`);
    return fail(res, 500, 'INTERNAL', 'Something went wrong on our side. Try again.');
  }
};
const idsOf = (req) => ({ checkId: req.params.checkId, projectId: req.projectId });
const view = async (req, opts) => service.describeCheck(await service.loadCheck(idsOf(req)), opts);

export const getSchemaTypeCheckHandler = handler('get', async (req, res) => (
  res.status(200).json({ success: true, data: await view(req, { refreshSite: req.query?.refresh === '1' }) })
));

export const restartSchemaTypeCheckHandler = handler('restart', async (req, res) => {
  const { run } = await service.retryCheck(idsOf(req));
  background(run, 'check');
  return res.status(202).json({ success: true, data: await view(req) });
});

export const previewSchemaTypesHandler = handler('preview', async (req, res) => {
  const { urls = null, types = {}, services = {}, edits = {}, existing = {} } = req.body || {};
  if (urls !== null && !(Array.isArray(urls) && urls.length && urls.length <= MAX_CHECK_PAGES && urls.every(isUrl))) return fail(res, 400, 'INVALID_INPUT', 'urls must list the pages to prepare.');
  if (!types || typeof types !== 'object' || Array.isArray(types)) return fail(res, 400, 'INVALID_INPUT', 'types must map a page to its page type.');
  if (!services || typeof services !== 'object' || Array.isArray(services)) return fail(res, 400, 'INVALID_INPUT', 'services must map a page to the name of its service.');
  if (!edits || typeof edits !== 'object' || Array.isArray(edits)) return fail(res, 400, 'INVALID_INPUT', 'edits must map a page to its edited service.');
  if (!existing || typeof existing !== 'object' || Array.isArray(existing)) return fail(res, 400, 'INVALID_INPUT', 'existing must map a page to your choice.');
  const { run } = await service.startPreviews({ ...idsOf(req), userId: userOf(req), urls, types, services, edits, existing });
  background(run, 'preview');
  return res.status(202).json({ success: true, data: await view(req) });
});

export const applySchemaTypesHandler = handler('apply', async (req, res) => {
  const pages = req.body?.pages;
  const ok = Array.isArray(pages) && pages.length > 0 && pages.length <= MAX_CHECK_PAGES
    && pages.every((p) => p && isUrl(p.url) && /^[a-f0-9]{24}$/i.test(String(p.planId)) && typeof p.fingerprint === 'string' && /^[a-f0-9]{64}$/.test(p.fingerprint));
  if (!ok) return fail(res, 400, 'INVALID_INPUT', 'pages must list the approved pages with the plan and version you reviewed.');
  const { run } = await service.startApply({ ...idsOf(req), userId: userOf(req), pages: pages.map(({ url, planId, fingerprint }) => ({ url, planId: String(planId), fingerprint })) });
  background(run, 'apply');
  return res.status(202).json({ success: true, data: await view(req) });
});
