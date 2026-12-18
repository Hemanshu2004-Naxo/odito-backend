/**
 * Pre-plan refresh (design §9, decision 2026-11-30): about 3 h before a project's weekly slot, Weekly Tasks
 *   1. queues its OWN free recheck crawl — startProjectVerification(source 'weekly_recheck'), the same free pipeline as
 *      the Weekly Recheck; scrape_frequency is never changed; ALREADY_RUNNING / NO_PREVIOUS_CRAWL are reported, not retried;
 *   2. runs the read-only Business Profile syncs (reviews + metadata, posts) and the Search Console sync — the SAME
 *      controllers the Sync buttons call, invoked as the project owner (they read Google and store in Mongo);
 *   3. rescans tracked keywords through the DataForSEO STANDARD method at normal priority (the only automatic
 *      DataForSEO purchase, user decision): desktop + mobile organic, up to the project's cap (default and maximum 50
 *      keywords), only when the Standard worker runs (it delivers the answers to the keyword rows). Maps is not included.
 * The refresh runs once per project and week: the conditional update on settings.refresh.weekKey is its lock.
 * Each step is isolated: one failing never stops the others, and nothing here throws out of refreshProject().
 */
import mongoose from 'mongoose';
import WeeklyTaskSettings from '../model/WeeklyTaskSettings.js';
import { LoggerUtil } from '../../../utils/LoggerUtil.js';

/** Calls an Express controller as `userId` and captures { status, body } (never throws). */
export async function invokeController(fn, { projectId, userId, body = {}, query = {} }) {
  let status = 200;
  let payload = null;
  const res = {
    status(code) { status = code; return this; },
    json(data) { payload = data; return this; },
    send(data) { payload = data; return this; },
    set() { return this; },
    setHeader() { return this; },
  };
  try {
    await fn({ params: { projectId: String(projectId) }, user: { _id: new mongoose.Types.ObjectId(String(userId)), id: String(userId) }, body, query, headers: {}, projectId: String(projectId) }, res);
    return { status, body: payload };
  } catch (error) {
    return { status: 500, body: null, error: error?.code || error?.name || 'ERROR' };
  }
}

const codeOf = (r) => (r.status >= 200 && r.status < 300 ? 'OK' : `HTTP_${r.status}`);

export function createPreRefresh({
  Settings = WeeklyTaskSettings,
  db = null,
  deps = {},
  config,
  now = () => new Date(),
} = {}) {
  const getDb = () => db || mongoose.connection.db;
  const d = {
    async startVerification(projectId) {
      const [{ startProjectVerification }, { RUN_SOURCES }] = await Promise.all([
        import('../../app_user/service/projectVerificationService.js'), import('../../jobs/runSources.js'),
      ]);
      return startProjectVerification(String(projectId), { source: RUN_SOURCES.WEEKLY_RECHECK });
    },
    async gbpSyncs(projectId, userId) {
      const [{ syncBusinessProfileReviewsController }, { syncBusinessProfilePostsController }] = await Promise.all([
        import('../../app_user/controller/businessProfileController.js'), import('../../app_user/controller/businessProfilePostController.js'),
      ]);
      const reviews = await invokeController(syncBusinessProfileReviewsController, { projectId, userId });
      const posts = await invokeController(syncBusinessProfilePostsController, { projectId, userId });
      return `${codeOf(reviews)}/${codeOf(posts)}`;
    },
    async scSync(projectId, userId) {
      const { syncSearchConsoleData } = await import('../../app_user/controller/searchConsoleController.js');
      return codeOf(await invokeController(syncSearchConsoleData, { projectId, userId }));
    },
    async standardWorkerActive() {
      return (await import('../../ranking/standard/serpStandardWorker.js')).isStandardWorkerActive();
    },
    async scanDevice(args) {
      return (await import('../../ranking/standard/standardFirstScan.js')).scanDeviceStandardFirst(args);
    },
    async normalizeDomain(domain) {
      return (await import('../../ranking/services/RankingParserService.js')).RankingParserService.normalizeDomain(domain);
    },
    ...deps,
  };

  /** Standard (normal priority) rescan of up to `max` tracked keywords; returns { code, keywords, taskIds }. */
  async function rankRescan({ projectId, userId, max }) {
    if (!config.rankRescan.enabled) return { code: 'DISABLED', keywords: 0, taskIds: [] };
    const cap = Math.min(config.rankRescan.maxKeywords, Math.max(0, max ?? config.rankRescan.maxKeywords));
    if (!cap) return { code: 'CAP_ZERO', keywords: 0, taskIds: [] };
    if (!(await d.standardWorkerActive())) return { code: 'STANDARD_WORKER_OFF', keywords: 0, taskIds: [] };
    const pid = new mongoose.Types.ObjectId(String(projectId));
    const doc = await getDb().collection('seo_rankings_current').findOne({ project_id: pid }, { projection: { domain: 1, location_code: 1, language: 1, 'keywords.keyword': 1 } });
    if (!doc?.keywords?.length) return { code: 'NO_KEYWORDS', keywords: 0, taskIds: [] };
    if (!doc.location_code) return { code: 'NO_LOCATION', keywords: 0, taskIds: [] };
    const project = await getDb().collection('seoprojects').findOne({ _id: pid }, { projection: { business_name: 1, 'verified_business.name': 1, additionalDomains: 1 } });
    const cleanDomain = await d.normalizeDomain(doc.domain);
    const brandName = project?.verified_business?.name || project?.business_name || null;
    const alternateDomains = Array.isArray(project?.additionalDomains) ? project.additionalDomains : [];
    const taskIds = [];
    let reused = 0;
    const keywords = doc.keywords.slice(0, cap);
    for (const k of keywords) {
      for (const device of config.rankRescan.devices) {
        try {
          const r = await d.scanDevice({
            keyword: k.keyword, locationCode: doc.location_code, languageCode: doc.language || 'en', device, trigger: 'background', brandName,
            subscriber: { projectId: pid, userId: new mongoose.Types.ObjectId(String(userId)), keyword: k.keyword, cleanDomain, brandName, alternateDomains, scanSource: 'scheduled', requestedAt: now() },
          });
          if (r?.pending?.taskId && mongoose.isValidObjectId(r.pending.taskId)) taskIds.push(new mongoose.Types.ObjectId(r.pending.taskId));
          else if (r?.serpData) reused += 1; // an identical task finished recently: nothing bought, nothing written
        } catch (error) {
          LoggerUtil.warn?.('weekly_rank_rescan_failed', { projectId: String(projectId), device, code: error?.code || error?.name });
        }
      }
    }
    return { code: reused ? `QUEUED_REUSED_${reused}` : 'QUEUED', keywords: keywords.length, taskIds };
  }

  /**
   * Runs the refresh for one project and week once. Returns the stored refresh record, or null when another instance
   * (or an earlier tick) already ran it.
   */
  async function refreshProject({ projectId, userId, weekKey, settings, connections = {} }) {
    const pid = new mongoose.Types.ObjectId(String(projectId));
    let claimed;
    try {
      claimed = await Settings.findOneAndUpdate(
        { projectId: pid, 'refresh.weekKey': { $ne: weekKey } },
        { $set: { refresh: { weekKey, startedAt: now(), recheck: { code: null, at: null }, gbp: { code: null }, searchConsole: { code: null }, rescan: { code: null, keywords: 0, taskIds: [] } } }, $setOnInsert: { projectId: pid } },
        { upsert: true, returnDocument: 'after' },
      );
    } catch (error) {
      if (error?.code === 11000) return null; // the settings doc exists with this weekKey: already refreshed
      throw error;
    }
    if (!claimed) return null;
    const set = {};
    try {
      const r = await d.startVerification(projectId);
      set['refresh.recheck'] = { code: r?.success ? 'STARTED' : (r?.code || 'FAILED'), at: now() };
    } catch (error) { set['refresh.recheck'] = { code: 'ERROR', at: now() }; LoggerUtil.warn?.('weekly_refresh_recheck_failed', { projectId: String(projectId), name: error?.name }); }
    if (connections.gbp) {
      try { set['refresh.gbp'] = { code: await d.gbpSyncs(projectId, userId) }; } catch { set['refresh.gbp'] = { code: 'ERROR' }; }
    } else set['refresh.gbp'] = { code: 'NOT_CONNECTED' };
    if (connections.searchConsole) {
      try { set['refresh.searchConsole'] = { code: await d.scSync(projectId, userId) }; } catch { set['refresh.searchConsole'] = { code: 'ERROR' }; }
    } else set['refresh.searchConsole'] = { code: 'NOT_CONNECTED' };
    try {
      const r = await rankRescan({ projectId, userId, max: settings?.rankRescanMax });
      set['refresh.rescan'] = { code: r.code, keywords: r.keywords, taskIds: r.taskIds };
    } catch { set['refresh.rescan'] = { code: 'ERROR', keywords: 0, taskIds: [] }; }
    const saved = await Settings.findOneAndUpdate({ projectId: pid, 'refresh.weekKey': weekKey }, { $set: set }, { returnDocument: 'after' }).lean();
    LoggerUtil.info?.('weekly_refresh_done', { projectId: String(projectId), weekKey, recheck: set['refresh.recheck']?.code, gbp: set['refresh.gbp']?.code, sc: set['refresh.searchConsole']?.code, rescan: set['refresh.rescan']?.code, tasks: set['refresh.rescan']?.taskIds?.length ?? 0 });
    return saved?.refresh ?? null;
  }

  return { refreshProject, rankRescan };
}

export default { createPreRefresh, invokeController };
