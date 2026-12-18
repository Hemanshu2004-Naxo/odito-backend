/**
 * The only files this server hands out without a login header. server.js mounts both functions; everything else on disk
 * (PDF reports, audio, plugin sources, debug screenshots) has no URL and is reached only through a login-checked /api route.
 */
import express from 'express';
import path from 'path';
import { staticFileOptions } from './httpCache.js';
import { isValidVideoLink } from '../utils/signedAccess.js';

/**
 * Folders of storage/ that must be open: Meta and Google fetch post images themselves, and avatars are shown by plain <img>
 * tags. Every name in them is a random UUID. A new folder in storage/ stays private unless it is added here on purpose.
 */
export const PUBLIC_STORAGE_FOLDERS = Object.freeze(['avatars', 'social_media', 'business_profile_posts']);

export function mountPublicStorage(app, storageDir) {
  for (const folder of PUBLIC_STORAGE_FOLDERS) {
    app.use(`/storage/${folder}`, express.static(path.join(storageDir, folder), { ...staticFileOptions, index: false }));
  }
}

/** Videos play in a <video> tag, which cannot send a login header, so each link carries its own expiry and signature. */
export function mountSignedVideos(app, videosDir) {
  app.use('/videos', (req, res, next) => {
    if (isValidVideoLink(req.path.slice(1), req.query.exp, req.query.sig)) return next();
    return res.status(403).type('text').send('This video link is not valid or has expired. Please ask for a new link.');
  }, express.static(videosDir, { ...staticFileOptions, index: false }));
}
