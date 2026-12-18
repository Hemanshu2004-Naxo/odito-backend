/**
 * HTTP caching headers (2026-12-16).
 *
 *  - apiPrivateByDefault: every /api response starts as `Cache-Control: private, no-cache`. Shared caches (CDN, proxy) never keep
 *    it, and the browser may keep it but must revalidate every time. Express's automatic weak ETag then turns an unchanged repeat
 *    into a 304 with no body. A handler can still set its own header (no-store, or publicCache for a truly public response).
 *  - publicCache(seconds): only for responses that are the same for every caller and need no auth (GET /api/plans).
 *  - staticFileOptions: the /storage and /videos files (mounted in fileRoutes.js) are per project and their names carry no content hash,
 *    so they get `private, no-cache` (ETag + Last-Modified revalidation) instead of express.static's default `public, max-age=0`.
 *    Long-lived `immutable` caching belongs only to content-hashed assets: those are the frontend's /_next/static files, which
 *    `next start` already serves as `public, max-age=31536000, immutable`.
 */

export const PRIVATE_REVALIDATE = 'private, no-cache';

export function apiPrivateByDefault(req, res, next) {
  if (!res.get('Cache-Control')) res.set('Cache-Control', PRIVATE_REVALIDATE);
  next();
}

/** Mark one response public. Never use on a route that reads req.user or anything per user / project. */
export function publicCache(res, maxAgeSeconds) {
  res.set('Cache-Control', `public, max-age=${maxAgeSeconds}`);
}

export const staticFileOptions = Object.freeze({
  etag: true,
  lastModified: true,
  setHeaders: (res) => res.set('Cache-Control', PRIVATE_REVALIDATE),
});
