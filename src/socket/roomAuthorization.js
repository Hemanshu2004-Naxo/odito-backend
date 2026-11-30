/**
 * Socket.IO room authorization.
 *
 * Project-scoped emitters (agent events, SEO scan events, Google AIO events, audit
 * progress) broadcast to `project-{id}` / `audit-{jobId}`. A socket may join one of
 * those rooms ONLY when:
 *   1. its handshake carried a JWT that verifies (same rules as the HTTP `auth`
 *      middleware: access type / issuer / audience when present),
 *   2. that user still exists, is active, and the token's version is current
 *      (a token revoked by a password change cannot keep listening), and
 *   3. the user owns the project (for an audit room: the job's project).
 *
 * Anything else — no token, bad token, malformed id, unknown project/job, wrong
 * owner, or a DB error — is a refusal. There is no "allow on error" fallback.
 *
 * Connections themselves stay allowed without a token (the client may connect a
 * moment before it has one, and no other server event exposes data); only room
 * joins are gated. Lookups are injected so the rules are unit-testable without Mongo.
 */
import {
  verifyAuthToken,
  resolveTokenVersion,
  resolveUserTokenVersion,
  ACCESS_TOKEN_TYPE,
  TOKEN_ISSUER,
  TOKEN_AUDIENCE_MOBILE,
} from '../modules/user/service/tokenService.js';

/** Refusal reasons: fixed codes only, safe to log (no ids, no tokens). */
export const REFUSAL = Object.freeze({
  UNAUTHENTICATED: 'unauthenticated',
  INVALID_ID: 'invalid_id',
  USER_INVALID: 'user_invalid',
  NOT_FOUND: 'not_found',
  NOT_OWNER: 'not_owner',
  LOOKUP_ERROR: 'lookup_error',
});

const isValidId = (id) => typeof id === 'string' && /^[a-f0-9]{24}$/i.test(id);

/**
 * Turn a handshake token into the socket's identity, or null.
 * Never throws; never returns token contents beyond the user id and token version.
 * @returns {{ userId: string, tokenVersion: number } | null}
 */
export function resolveSocketIdentity(token, { verify = verifyAuthToken } = {}) {
  if (!token || typeof token !== 'string') return null;
  let decoded;
  try {
    decoded = verify(token);
  } catch {
    return null;
  }
  if (!decoded || typeof decoded !== 'object') return null;
  if (decoded.type != null && decoded.type !== ACCESS_TOKEN_TYPE) return null;
  if (decoded.iss != null && decoded.iss !== TOKEN_ISSUER) return null;
  if (decoded.aud != null) {
    const audOk = Array.isArray(decoded.aud)
      ? decoded.aud.includes(TOKEN_AUDIENCE_MOBILE)
      : decoded.aud === TOKEN_AUDIENCE_MOBILE;
    if (!audOk) return null;
  }
  const userId = decoded.id || decoded.sub || decoded._id || decoded.userId;
  if (!userId) return null;
  return { userId: String(userId), tokenVersion: resolveTokenVersion(decoded) };
}

async function checkUser(identity, findUser) {
  const user = await findUser(identity.userId);
  if (!user || user.isActive === false) return false;
  return resolveUserTokenVersion(user) === identity.tokenVersion;
}

const owns = (project, userId) => !!project && project.user_id != null && String(project.user_id) === userId;

/**
 * @param {{ userId: string, tokenVersion: number } | null} identity
 * @param {unknown} projectId
 * @param {{ findUser: Function, findProject: Function }} lookups
 * @returns {Promise<{ ok: true } | { ok: false, reason: string }>}
 */
export async function authorizeProjectRoom(identity, projectId, { findUser, findProject }) {
  if (!identity?.userId) return { ok: false, reason: REFUSAL.UNAUTHENTICATED };
  if (!isValidId(projectId)) return { ok: false, reason: REFUSAL.INVALID_ID };
  try {
    if (!(await checkUser(identity, findUser))) return { ok: false, reason: REFUSAL.USER_INVALID };
    const project = await findProject(projectId);
    if (!project) return { ok: false, reason: REFUSAL.NOT_FOUND };
    if (!owns(project, identity.userId)) return { ok: false, reason: REFUSAL.NOT_OWNER };
    return { ok: true };
  } catch {
    return { ok: false, reason: REFUSAL.LOOKUP_ERROR };
  }
}

/**
 * @param {{ userId: string, tokenVersion: number } | null} identity
 * @param {unknown} jobId
 * @param {{ findUser: Function, findJob: Function, findProject: Function }} lookups
 * @returns {Promise<{ ok: true } | { ok: false, reason: string }>}
 */
export async function authorizeAuditRoom(identity, jobId, { findUser, findJob, findProject }) {
  if (!identity?.userId) return { ok: false, reason: REFUSAL.UNAUTHENTICATED };
  if (!isValidId(jobId)) return { ok: false, reason: REFUSAL.INVALID_ID };
  try {
    if (!(await checkUser(identity, findUser))) return { ok: false, reason: REFUSAL.USER_INVALID };
    const job = await findJob(jobId);
    if (!job || job.project_id == null) return { ok: false, reason: REFUSAL.NOT_FOUND };
    const project = await findProject(String(job.project_id));
    if (!project) return { ok: false, reason: REFUSAL.NOT_FOUND };
    if (!owns(project, identity.userId)) return { ok: false, reason: REFUSAL.NOT_OWNER };
    return { ok: true };
  } catch {
    return { ok: false, reason: REFUSAL.LOOKUP_ERROR };
  }
}

/** Real Mongo lookups (lean, minimal fields). Models load on first use so tests need no models. */
export async function mongoLookups() {
  const [{ default: User }, { default: SeoProject }, { default: Job }] = await Promise.all([
    import('../modules/user/model/User.js'),
    import('../modules/app_user/model/SeoProject.js'),
    import('../modules/jobs/model/Job.js'),
  ]);
  return {
    findUser: (id) => User.findById(id).select('isActive tokenVersion').lean(),
    findProject: (id) => SeoProject.findById(id).select('user_id').lean(),
    findJob: (id) => Job.findById(id).select('project_id').lean(),
  };
}
