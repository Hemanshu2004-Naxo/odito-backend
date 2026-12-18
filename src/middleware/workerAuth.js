/**
 * Worker-to-backend authentication (and the header the backend sends to the workers).
 *
 * The Python and video workers have no user session, so they prove who they are with one shared
 * secret: WORKER_SHARED_SECRET, the same value in odito_backend, python_workers and video.
 * It travels in the `x-worker-secret` header and is compared in constant time.
 *
 * There is no "allow when unset" fallback: without a usable secret every worker route answers 503.
 */
import crypto from 'node:crypto';

export const WORKER_SECRET_HEADER = 'x-worker-secret';
export const MIN_WORKER_SECRET_LENGTH = 32;

const digest = (value) => crypto.createHash('sha256').update(value, 'utf8').digest();

/** The configured secret, or null when it is missing or too short to be safe. */
export function getWorkerSecret(env = process.env) {
  const secret = (env.WORKER_SHARED_SECRET || '').trim();
  return secret.length >= MIN_WORKER_SECRET_LENGTH ? secret : null;
}

/** Headers to add to a backend -> worker request. Only ever pass these to PYTHON_WORKER_URL / VIDEO_WORKER_URL. */
export function workerAuthHeaders(env = process.env) {
  const secret = getWorkerSecret(env);
  return secret ? { [WORKER_SECRET_HEADER]: secret } : {};
}

/** Express middleware: only a caller holding the shared secret gets through. */
export function requireWorkerAuth(req, res, next) {
  const expected = getWorkerSecret();
  if (!expected) {
    console.error(`[WORKER_AUTH] WORKER_SHARED_SECRET is missing or shorter than ${MIN_WORKER_SECRET_LENGTH} characters; worker request refused.`);
    return res.status(503).json({ success: false, message: 'Worker authentication is not configured' });
  }
  const presented = req.get(WORKER_SECRET_HEADER);
  // Hashing first gives timingSafeEqual equal-length inputs, so the length does not leak either.
  if (!presented || !crypto.timingSafeEqual(digest(presented), digest(expected))) {
    return res.status(401).json({ success: false, message: 'Worker authentication failed' });
  }
  return next();
}

export default requireWorkerAuth;
