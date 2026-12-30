import PageIndexUrl from '../model/PageIndexUrl.js';
import { cleanUrl, inProperty, urlHash } from './propertyUrls.js';

const CHUNK = 1000;

/**
 * Adds the URLs of one source to the project's list: cleaned, only those inside the property, each once, remembering every source.
 * @returns {Promise<{ found: number, kept: number, overLimit: number }>} kept = inside the property and stored
 */
export async function addUrls({ projectId, siteUrl }, rawUrls, source, { maxUrls, exportIssue = null }) {
  const byHash = new Map();
  for (const raw of rawUrls) {
    const url = cleanUrl(raw);
    if (url && inProperty(url, siteUrl)) byHash.set(urlHash(url), url);
  }
  const scope = { project_id: projectId, site_url: siteUrl };
  let room = Math.max(0, maxUrls - await PageIndexUrl.countDocuments(scope));
  const all = [...byHash];
  let overLimit = 0;
  for (let i = 0; i < all.length; i += CHUNK) {
    const chunk = all.slice(i, i + CHUNK);
    const known = new Set((await PageIndexUrl.find({ ...scope, url_hash: { $in: chunk.map(([h]) => h) } }).select('url_hash -_id').lean()).map((d) => d.url_hash));
    const wanted = chunk.filter(([hash]) => {
      if (known.has(hash)) return true;
      if (room > 0) { room -= 1; return true; }
      overLimit += 1;
      return false;
    });
    if (!wanted.length) continue;
    try {
      await PageIndexUrl.bulkWrite(wanted.map(([hash, url]) => ({
        updateOne: {
          filter: { ...scope, url_hash: hash },
          update: { $setOnInsert: { url }, $addToSet: { sources: source }, ...(exportIssue ? { $set: { export_issue: exportIssue } } : {}) },
          upsert: true,
        },
      })), { ordered: false });
    } catch (error) {
      if (error?.code !== 11000) throw error; // the same URL was added by a parallel upload
    }
  }
  return { found: rawUrls.length ?? rawUrls.size ?? 0, kept: all.length - overLimit, overLimit };
}
