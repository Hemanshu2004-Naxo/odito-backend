import { ResponseUtil } from '../../../utils/ResponseUtil.js';
import wixService, { WixServiceError } from '../wix/wixService.js';
import { toPublicChange } from '../../agent/controller/agentChangeController.js';
import { getChangeService, ChangeError } from '../../agent/service/changeService.js';

/**
 * HTTP layer for the Wix connection. Every handler runs after `auth` + validateProjectAccess() and uses ONLY
 * req.projectId. The API key is read from the body of POST /connect and nowhere else; no response ever contains it
 * (status shapes carry apiKeyLast4 only) and errors are built from typed codes, never from a raw Wix response.
 * Approve / reject / undo of a Wix change go through the shared agent change routes (/api/projects/:id/agent/changes).
 */
function sendError(res, error, where) {
  if (error instanceof WixServiceError || error instanceof ChangeError) {
    const conflicts = error.details?.conflicts;
    return res.status(error.statusCode || 400).json({
      success: false, code: error.code, message: error.message,
      ...(Array.isArray(conflicts) ? { details: { conflicts } } : {}),
    });
  }
  if (error?.type === 'ACCESS_DENIED') return res.status(403).json(ResponseUtil.accessDenied(error.message));
  if (error?.type === 'NOT_FOUND') return res.status(404).json(ResponseUtil.notFound(error.message));
  console.error(`[WIX] ${where} failed (${error?.name || 'Error'}${error?.code ? `: ${error.code}` : ''})`);
  return res.status(500).json({ success: false, code: 'INTERNAL_ERROR', message: 'Something went wrong. Please try again.' });
}

const userIdOf = (req) => req.user?._id || req.user?.id || null;

// POST /api/wix/connect { projectId, siteId, apiKey }
export async function connectWix(req, res) {
  try {
    const status = await wixService.connect({ projectId: req.projectId, userId: userIdOf(req), siteId: req.body?.siteId, apiKey: req.body?.apiKey });
    return res.status(201).json(ResponseUtil.created(status, 'Wix connection saved'));
  } catch (error) {
    return sendError(res, error, 'connect');
  }
}

// GET /api/wix/status?projectId=
export async function getWixStatus(req, res) {
  try {
    return res.status(200).json(ResponseUtil.success(await wixService.getStatus(req.projectId), 'Wix connection status retrieved'));
  } catch (error) {
    return sendError(res, error, 'status');
  }
}

// POST /api/wix/test { projectId }
export async function testWixConnection(req, res) {
  try {
    return res.status(200).json(ResponseUtil.success(await wixService.testConnection(req.projectId), 'Wix connection tested'));
  } catch (error) {
    return sendError(res, error, 'test');
  }
}

// DELETE /api/wix/disconnect?projectId=
export async function disconnectWix(req, res) {
  try {
    await wixService.disconnect(req.projectId);
    return res.status(200).json(ResponseUtil.deleted('Wix disconnected'));
  } catch (error) {
    return sendError(res, error, 'disconnect');
  }
}

// GET /api/wix/homepage-seo?projectId=
export async function getHomepageSeo(req, res) {
  try {
    return res.status(200).json(ResponseUtil.success(await wixService.readHomepageSeo(req.projectId), 'Wix homepage SEO retrieved'));
  } catch (error) {
    return sendError(res, error, 'homepage-seo');
  }
}

// POST /api/wix/homepage-seo/propose
//   { projectId, title?, description?, canonical?: { mode: 'custom', url } | { mode: 'default' }, noindex?: bool, nofollow?: bool }
// A field that is left out is not changed.
export async function proposeHomepageSeo(req, res) {
  try {
    const body = req.body || {};
    const title = typeof body.title === 'string' ? body.title : null;
    const description = typeof body.description === 'string' ? body.description : null;
    let canonical = null;
    if (body.canonical && typeof body.canonical === 'object') {
      if (body.canonical.mode === 'default') canonical = { mode: 'default' };
      else if (body.canonical.mode === 'custom') canonical = { mode: 'custom', url: typeof body.canonical.url === 'string' ? body.canonical.url : '' };
      else canonical = { mode: String(body.canonical.mode ?? '') }; // refused by the writer with a clear message
    }
    const noindex = typeof body.noindex === 'boolean' ? body.noindex : null;
    const nofollow = typeof body.nofollow === 'boolean' ? body.nofollow : null;
    const { change, created } = await wixService.proposeHomepageSeo({ projectId: req.projectId, title, description, canonical, noindex, nofollow });
    return res.status(created ? 201 : 200).json({ success: true, data: toPublicChange(change), created });
  } catch (error) {
    return sendError(res, error, 'propose');
  }
}

// POST /api/wix/changes/:changeId/recheck { projectId } — looks at the public homepage again; never writes.
export async function recheckWixChange(req, res) {
  try {
    const change = await getChangeService().recheckLive({ projectId: req.projectId, changeId: req.params.changeId, userId: userIdOf(req) });
    return res.status(200).json({ success: true, data: toPublicChange(change) });
  } catch (error) {
    return sendError(res, error, 'recheck');
  }
}
