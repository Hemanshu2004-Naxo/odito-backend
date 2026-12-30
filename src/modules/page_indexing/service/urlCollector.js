import mongoose from 'mongoose';
import wordPressService from '../../external_integration/service/wordPressService.js';
import { addUrls } from './urlStore.js';
import { collectSitemapUrls } from './sitemaps.js';
import { originOf } from './propertyUrls.js';

/** Gathers a project's URLs from every source. One source failing never stops the others; each reports how it went. */

/** Pages the crawler found, the ones it could not open, and the broken links it saw on pages. */
export async function crawlerUrls(projectId, limit) {
  const db = mongoose.connection.db;
  const out = new Set();
  const read = async (collection, projectField, urlOf, projection) => {
    for await (const doc of db.collection(collection).find({ [projectField]: projectId }, { projection })) {
      for (const url of urlOf(doc)) if (url) out.add(url);
      if (out.size >= limit) return;
    }
  };
  await read('seo_internal_links', 'projectId', (d) => [d.url], { url: 1 });
  await read('seo_audit_url_pool', 'project_id', (d) => [d.url], { url: 1 });
  await read('seo_page_data', 'projectId', (d) => [d.url, ...(Array.isArray(d.broken_links) ? d.broken_links.map((l) => l?.url) : [])], { url: 1, 'broken_links.url': 1 });
  return out;
}

const WP_LISTS = Object.freeze([['posts', 'posts'], ['pages', 'pages'], ['tags', 'tags'], ['categories', 'categories'], ['users', 'author archives']]);
/** @returns null when WordPress is not connected */
export async function wordPressUrls(projectId, limit, service = wordPressService) {
  let connection;
  try { connection = await service.getHydratedConnectionOrThrow(projectId); } catch (error) {
    if (error?.code === 'NOT_CONNECTED') return null;
    throw error;
  }
  const urls = new Set();
  const missing = [];
  for (const [base, name] of WP_LISTS) {
    try {
      for (let page = 1; urls.size < limit; page += 1) {
        const res = await service.wpRequest(connection, { path: `/wp-json/wp/v2/${base}?per_page=100&page=${page}&_fields=link`, skipErrorClassification: true });
        if (res.status === 400 && page > 1) break; // past the last page
        if (res.status !== 200 || !Array.isArray(res.data)) throw new Error(`HTTP ${res.status}`);
        for (const item of res.data) if (item?.link) urls.add(item.link);
        if (res.data.length < 100) break;
      }
    } catch { missing.push(name); }
  }
  if (missing.length === WP_LISTS.length) throw new Error('WordPress did not return any list of pages.');
  return { urls, missing };
}

export async function collectUrls({ projectId, siteUrl, projectUrl }, { google, config, fetchImpl, wordPress = wordPressUrls, crawler = crawlerUrls, shouldStop = () => false }) {
  const report = [];
  const scope = { projectId, siteUrl };
  const add = (urls, source) => addUrls(scope, urls, source, { maxUrls: config.maxUrls });
  const run = async (source, work) => {
    if (shouldStop()) return;
    try {
      report.push({ source, status: 'ok', message: null, ...(await work()) });
    } catch (error) {
      if (error?.kind === 'auth' || error?.kind === 'blocked') throw error; // nothing after this can work either
      report.push({ source, status: 'failed', found: 0, kept: 0, message: String(error?.message ?? 'Failed').slice(0, 200) });
    }
  };
  const over = (n) => (n ? `${n} URLs left out: the limit is ${config.maxUrls} per site.` : null);

  await run('sitemap', async () => {
    let submitted = [];
    let note = null;
    try { submitted = await google.submittedSitemaps(); } catch (error) {
      if (error?.kind === 'auth' || error?.kind === 'blocked') throw error;
      note = 'The list of submitted sitemaps could not be read.';
    }
    const { urls, read, failed } = await collectSitemapUrls({ origin: originOf(siteUrl, projectUrl), submitted, maxSitemaps: config.maxSitemaps, maxUrls: config.maxUrls, fetchImpl, shouldStop });
    const r = await add([...urls], 'sitemap');
    const message = [note, failed.length ? `Could not read ${failed.length} sitemap(s): ${failed.slice(0, 3).join(', ')}` : null, over(r.overLimit)].filter(Boolean).join(' ') || (read ? null : 'No sitemap found.');
    return { found: r.found, kept: r.kept, message: message?.slice(0, 500) ?? null, status: failed.length || note || !read ? 'partial' : 'ok' };
  });
  await run('crawler', async () => {
    const r = await add([...await crawler(projectId, config.maxUrls)], 'crawler');
    return { found: r.found, kept: r.kept, message: r.found ? over(r.overLimit) : 'No crawl results yet.' };
  });
  await run('search_analytics', async () => {
    const total = { found: 0, kept: 0, overLimit: 0 };
    for await (const rows of google.searchPages()) {
      const r = await add(rows, 'search_analytics');
      for (const key of Object.keys(total)) total[key] += r[key];
      if (total.found >= config.maxUrls * 2 || shouldStop()) break;
    }
    return { found: total.found, kept: total.kept, message: over(total.overLimit) };
  });
  await run('wordpress', async () => {
    const wp = await wordPress(projectId, config.maxUrls);
    if (!wp) return { status: 'skipped', found: 0, kept: 0, message: 'WordPress is not connected.' };
    const r = await add([...wp.urls], 'wordpress');
    return { found: r.found, kept: r.kept, status: wp.missing.length ? 'partial' : 'ok', message: [wp.missing.length ? `WordPress did not share: ${wp.missing.join(', ')}.` : null, over(r.overLimit)].filter(Boolean).join(' ') || null };
  });
  return report;
}
