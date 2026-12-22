import { validationResult } from 'express-validator';
import { ResponseUtil } from '../../../utils/ResponseUtil.js';
import wordPressPluginService, { SITE_URL_MISMATCH, PluginSigningError } from '../service/wordPressPluginService.js';
import { signedPushEnabled } from '../signing/signingKeys.js';
import wordPressFormService from '../service/wordPressFormService.js';
import { resolveSeoBridgeDownload } from '../service/seoBridgePackage.js';
import { resolveLeadCaptureDownload } from '../service/leadCapturePackage.js';
import pluginFixService, { PluginFixError } from '../service/pluginFixService.js';
import pluginIssuesService, { PluginIssuesError } from '../service/pluginIssuesService.js';

/** Same error-shape convention as leadController.js/wordPressController.js. */
function handleError(res, error, fallbackMessage) {
  if (error.code === SITE_URL_MISMATCH) {
    // A stable top-level code (like RATE_LIMITED / UNAUTHORIZED_PLUGIN) so the plugin can branch without parsing text.
    return res.status(400).json({ success: false, message: error.message, code: SITE_URL_MISMATCH });
  }
  if (error instanceof PluginSigningError) {
    return res.status(error.statusCode).json({ success: false, message: error.message, code: error.code });
  }
  if (error.type === 'NOT_FOUND') {
    return res.status(404).json(ResponseUtil.notFound(error.message));
  }
  if (error.type === 'ACCESS_DENIED') {
    return res.status(403).json(ResponseUtil.accessDenied(error.message));
  }
  if (error.type === 'VALIDATION_ERROR') {
    return res.status(400).json(ResponseUtil.validationError(error.details, error.message));
  }
  console.error(`[WORDPRESS_PLUGIN] ${fallbackMessage}:`, error.message, error.stack);
  return res.status(error.statusCode || 500).json(
    ResponseUtil.error(error.message || fallbackMessage, error.statusCode || 500)
  );
}

function firstValidationError(req, res) {
  const errors = validationResult(req);
  if (errors.isEmpty()) return null;
  return res.status(400).json(ResponseUtil.validationError(errors.array(), errors.array()[0].msg));
}

// ── Odito-dashboard-authenticated (JWT) ──────────────────────────────────

// POST /api/wordpress/plugin/pairing-token
export async function generatePairingToken(req, res) {
  try {
    if (firstValidationError(req, res)) return;

    const result = await wordPressPluginService.generatePairingToken({
      projectId: req.body.projectId,
      userId: req.user._id,
    });

    return res.status(201).json(ResponseUtil.created(result, 'Pairing token generated'));
  } catch (error) {
    return handleError(res, error, 'Failed to generate pairing token');
  }
}

// GET /api/wordpress/plugin/status?projectId=
export async function getPluginStatus(req, res) {
  try {
    if (firstValidationError(req, res)) return;

    const status = await wordPressPluginService.getPluginStatus(req.query.projectId);
    return res.status(200).json(ResponseUtil.success(status, 'Plugin status retrieved'));
  } catch (error) {
    return handleError(res, error, 'Failed to fetch plugin status');
  }
}

// POST /api/wordpress/plugin/rotate-key { projectId }
export async function rotateSigningKey(req, res) {
  try {
    if (firstValidationError(req, res)) return;
    const result = await wordPressPluginService.requestSigningKeyRotation(req.projectId);
    return res.status(202).json(ResponseUtil.success(result, 'The plugin will fetch a new key at its next check-in'));
  } catch (error) {
    return handleError(res, error, 'Failed to request a new key');
  }
}

// DELETE /api/wordpress/plugin/connection?projectId=
export async function disconnectPlugin(req, res) {
  try {
    if (firstValidationError(req, res)) return;
    const result = await wordPressPluginService.revokePluginForProject(req.projectId);
    return res.status(200).json(ResponseUtil.success(result, 'Plugin disconnected'));
  } catch (error) {
    return handleError(res, error, 'Failed to disconnect the plugin');
  }
}

// GET /api/wordpress/plugin/forms?projectId=
export async function listForms(req, res) {
  try {
    if (firstValidationError(req, res)) return;

    const forms = await wordPressFormService.getForms(req.query.projectId);
    return res.status(200).json(ResponseUtil.success(forms, 'Detected forms retrieved'));
  } catch (error) {
    return handleError(res, error, 'Failed to fetch detected forms');
  }
}

// GET /api/wordpress/plugin/download
// Login-gated only (no project-specific data in the file itself). Built from odito-wordpress-plugin/ on every request, like
// the SEO Bridge below, so a download is never older than the source; the packaged .zip is only the fallback.
export async function downloadPlugin(req, res) {
  try {
    const download = await resolveLeadCaptureDownload();
    if (!download) {
      return res.status(404).json(ResponseUtil.notFound('Plugin package is not currently available'));
    }
    if (download.kind === 'prebuilt') {
      console.warn(`[WORDPRESS_PLUGIN] Serving the pre-built Odito Lead Capture artifact (${download.version}): the plugin source was not found next to the backend.`);
    }
    res.set({
      'Content-Type': 'application/zip',
      'Content-Disposition': `attachment; filename="${download.fileName}"`,
      'Content-Length': String(download.buffer.length),
      'Cache-Control': 'no-store, no-cache, must-revalidate',
      'X-Odito-Plugin-Version': download.version,
      'Access-Control-Expose-Headers': 'Content-Disposition, X-Odito-Plugin-Version',
    });
    return res.status(200).send(download.buffer);
  } catch (error) {
    return handleError(res, error, 'Failed to download plugin package');
  }
}

// GET /api/wordpress/plugin/seo-bridge/download
// A separate, unrelated plugin from the Lead Capture one above (the Odito SEO
// Bridge, see odito-seo-bridge/ for source). Unlike the Lead Capture download,
// this does NOT stream a pre-built file: the ZIP is built from the plugin's
// current source on every request (seoBridgePackage.js), so what a user
// downloads can never lag behind the source. The pre-built artifact is only
// the fallback when this backend is deployed without the plugin source.
export async function downloadSeoBridgePlugin(req, res) {
  try {
    const download = await resolveSeoBridgeDownload();
    if (!download) {
      return res.status(404).json(ResponseUtil.notFound('Plugin package is not currently available'));
    }

    if (download.kind === 'prebuilt') {
      console.warn(
        `[WORDPRESS_PLUGIN] Serving the pre-built Odito SEO Bridge artifact (${download.version}) — ` +
        'the plugin source directory was not found next to the backend, so it cannot be rebuilt on demand.'
      );
    }

    // Never cacheable: a browser, proxy or CDN holding an older response is
    // exactly the "download is stuck on an old version" failure this prevents.
    res.set({
      'Content-Type': 'application/zip',
      'Content-Disposition': `attachment; filename="${download.fileName}"`,
      'Content-Length': String(download.buffer.length),
      'Cache-Control': 'no-store, no-cache, must-revalidate',
      Pragma: 'no-cache',
      'X-Odito-Bridge-Version': download.version,
      'X-Odito-Bridge-Package': download.kind,
      'Access-Control-Expose-Headers': 'Content-Disposition, X-Odito-Bridge-Version, X-Odito-Bridge-Package',
    });
    return res.status(200).send(download.buffer);
  } catch (error) {
    return handleError(res, error, 'Failed to download plugin package');
  }
}

// ── Plugin-authenticated (no JWT — see pluginAuth.middleware.js) ───────

// POST /api/wordpress/plugin/pair
export async function pairPlugin(req, res) {
  try {
    if (firstValidationError(req, res)) return;

    const { token, siteUrl, wordpressVersion, pluginVersion, wpUserId } = req.body;
    const result = await wordPressPluginService.pairPlugin({ token, siteUrl, wordpressVersion, pluginVersion, wpUserId });

    res.set('Cache-Control', 'no-store');
    return res.status(201).json(ResponseUtil.created(result, 'Plugin paired successfully'));
  } catch (error) {
    return handleError(res, error, 'Failed to pair plugin');
  }
}

// POST /api/wordpress/plugin/heartbeat
export async function heartbeat(req, res) {
  try {
    if (firstValidationError(req, res)) return;

    await wordPressPluginService.recordHeartbeat(req.pluginInstallation, req.body);
    // Tells the plugin to fetch a new signing key (POST /signing-key). Older plugins ignore the answer's data.
    const rotate = signedPushEnabled() && !!req.pluginInstallation.signing_rotate_requested_at;
    return res.status(200).json(ResponseUtil.success(rotate ? { rotateSigningKey: true } : null, 'Heartbeat recorded'));
  } catch (error) {
    return handleError(res, error, 'Failed to record heartbeat');
  }
}

// POST /api/wordpress/plugin/signing-key { siteUrl, wpUserId? } -> { keyId, key }, the key exactly once
export async function issueSigningKey(req, res) {
  try {
    if (firstValidationError(req, res)) return;
    const result = await wordPressPluginService.issueSigningKey(req.pluginInstallation, { siteUrl: req.body.siteUrl, wpUserId: req.body.wpUserId ?? null });
    res.set('Cache-Control', 'no-store');
    return res.status(201).json(ResponseUtil.created(result, 'Signing key issued'));
  } catch (error) {
    return handleError(res, error, 'Failed to issue a signing key');
  }
}

// GET /api/wordpress/plugin/issues[?url=&severity=]
// Response shape (stable, read by the PHP plugin): { ok, project, last_audit_at, [page], counts, issues }.
// Errors: { ok: false, success: false, code, message } — a stable `code` the plugin can branch on.
export async function getIssues(req, res) {
  const fail = (status, code, message) => res.status(status).json({ ok: false, success: false, code, message });
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) return fail(400, 'INVALID_QUERY', errors.array()[0].msg);

    const result = await pluginIssuesService.getIssuesForInstallation(req.pluginInstallation, {
      url: req.query.url || undefined,
      severity: req.query.severity || undefined,
    });

    // Counts as "seen" (same last_seen_at as a heartbeat). Never fails the read.
    try {
      await wordPressPluginService.recordHeartbeat(req.pluginInstallation);
    } catch (error) {
      console.error('[WORDPRESS_PLUGIN] Failed to record last_seen_at on issues read:', error.message);
    }

    res.set('Cache-Control', 'no-store');
    return res.status(200).json(result);
  } catch (error) {
    if (error instanceof PluginIssuesError) return fail(error.statusCode, error.code, error.message);
    console.error('[WORDPRESS_PLUGIN] Failed to load issues:', error.message, error.stack);
    return fail(500, 'INTERNAL_ERROR', 'Failed to load issues. Please try again later.');
  }
}

// Errors of the fix routes: { ok: false, success: false, code, message }, like GET /issues.
function fixError(res, error) {
  const fail = (status, code, message) => res.status(status).json({ ok: false, success: false, code, message });
  if (error instanceof PluginFixError) return res.status(error.statusCode).json({ ok: false, success: false, code: error.code, message: error.message, ...(error.extra || {}) });
  console.error('[WORDPRESS_PLUGIN] Fix request failed:', error.message, error.stack);
  return fail(500, 'INTERNAL_ERROR', 'Something went wrong. Please try again later.');
}

// POST /api/wordpress/plugin/fix { issue_code, title?, url?, wp_user? } -> { ok, run_id, status, review_url }
// 202 when a fix was started, 200 when the same fix is already going and is returned instead.
export async function startFix(req, res) {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) return res.status(400).json({ ok: false, success: false, code: 'INVALID_INPUT', message: errors.array()[0].msg });
    const { existing, ...result } = await pluginFixService.startFix(req.pluginInstallation, {
      issueCode: req.body.issue_code,
      title: req.body.title ?? null,
      url: req.body.url ?? null,
      wpUser: req.body.wp_user ? { id: req.body.wp_user.id ?? null, name: req.body.wp_user.name ?? null } : null,
    });
    res.set('Cache-Control', 'no-store');
    return res.status(existing ? 200 : 202).json(result);
  } catch (error) {
    return fixError(res, error);
  }
}

// POST /api/wordpress/plugin/fix/:runId/decision { item, version, decision: apply|reject, wp_user? } -> 202, like GET /fix/:runId
export async function decideFix(req, res) {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) return res.status(400).json({ ok: false, success: false, code: 'INVALID_INPUT', message: errors.array()[0].msg });
    const { item, version, decision, wp_user: wpUser } = req.body;
    res.set('Cache-Control', 'no-store');
    return res.status(202).json(await pluginFixService.decideFix(req.pluginInstallation, req.params.runId, {
      item, version, decision, wpUser: wpUser ? { id: wpUser.id ?? null, name: wpUser.name ?? null } : null,
    }));
  } catch (error) {
    return fixError(res, error);
  }
}

// GET /api/wordpress/plugin/fix/:runId
export async function getFix(req, res) {
  try {
    if (!validationResult(req).isEmpty()) return fixError(res, new PluginFixError(404, 'FIX_NOT_FOUND', 'This fix was not found.'));
    res.set('Cache-Control', 'no-store');
    return res.status(200).json(await pluginFixService.getFix(req.pluginInstallation, req.params.runId));
  } catch (error) {
    return fixError(res, error);
  }
}

// POST /api/wordpress/plugin/forms/sync
export async function syncForms(req, res) {
  try {
    if (firstValidationError(req, res)) return;

    const result = await wordPressFormService.syncForms(req.pluginInstallation, req.body.forms);
    return res.status(200).json(ResponseUtil.success(result, 'Forms synced successfully'));
  } catch (error) {
    return handleError(res, error, 'Failed to sync forms');
  }
}
