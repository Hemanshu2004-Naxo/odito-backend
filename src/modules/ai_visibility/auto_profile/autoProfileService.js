import SeoProject from '../../app_user/model/SeoProject.js';
import SocialBusinessProfile from '../../social_meta/model/SocialBusinessProfile.js';
import { LoggerUtil } from '../../../utils/LoggerUtil.js';
import { normalizeBusinessProfile } from '../shared/services/businessProfileService.js';
import { INPUT_LIMITS } from '../shared/questions/config/questionConfig.js';
import AutoProfile from './models/AiVisibilityAutoProfile.js';
import { getAutoConfig } from './config.js';
import { readSite, renderWithBrowser, SITE_STATUS } from './siteReader.js';
import { extractProfile, extractMissing } from './profileExtractor.js';
import { checkFacts, completeFacts } from './factRules.js';

/**
 * Fills a project's AI Visibility profile from its own website. Steps, each saved before the next so a restart continues:
 *   read the site -> one Claude call -> code checks every quote -> fill ONLY what the customer left empty
 * Without a country or a service the result is `needs_input`: the customer is asked one short question, nothing is guessed.
 */
const MAX_SENDS = 6; // normally one; the rest is for retries after an outage and the web-tools call
const EMPTY = [null, '', []];

/** Website fact -> where the project keeps it. A list is stored as an array. */
const STORE = Object.freeze({
  industry: 'industry', kind_of_business: 'sub_industry', target_country: 'country', language: 'visibility_profile.language',
  services: 'visibility_profile.services', other_target_cities: 'visibility_profile.target_cities', areas_served: 'visibility_profile.service_areas',
  customer_types: 'visibility_profile.customer_types', customer_problems: 'visibility_profile.customer_problems',
  customer_requirements: 'visibility_profile.requirements', buying_requirements: 'visibility_profile.buying_requirements',
});
const isList = (path) => path.startsWith('visibility_profile.') && !path.endsWith('.language');
const loadProject = (projectId) => SeoProject.findOne({ _id: projectId, is_deleted: { $ne: true } }).lean();
const loadSocial = (projectId) => SocialBusinessProfile.findOne({ project_id: projectId }).select('services competitors').lean().catch(() => null);

/** What still stops questions from being written: 'country' and / or 'services'. Always read from the project, so an answer counts at once. */
export function missingFor(project, social = null) {
  const profile = normalizeBusinessProfile({ project, socialProfile: social });
  const missing = [];
  if (!profile.market.countryCode) missing.push('country');
  if (!profile.business.services.length) missing.push('services');
  return missing;
}

/** Copies facts into the project, one conditional update per field: a value the customer has (or just saved) is never replaced. */
export async function applyFacts({ projectId, facts, userFields = [], now = new Date() }) {
  const applied = [];
  const locked = new Set(userFields);
  const fill = async (path, value, extra = {}) => {
    if (locked.has(path)) return;
    const res = await SeoProject.updateOne({ _id: projectId, is_deleted: { $ne: true }, [path]: { $in: EMPTY } }, { $set: { [path]: value, ...extra } });
    if (res.modifiedCount) applied.push(path);
  };
  const stamp = { 'visibility_profile.updated_at': now };
  for (const [field, path] of Object.entries(STORE)) {
    const values = facts.filter((f) => f.field === field).map((f) => f.value);
    if (!values.length) continue;
    await fill(path, isList(path) ? values.slice(0, INPUT_LIMITS.listItems) : values[0], path.startsWith('visibility_profile.') ? stamp : {}); // eslint-disable-line no-await-in-loop
  }
  const project = await loadProject(projectId);
  if (!project) return applied;
  // A confirmed listing name or city wins over the website.
  const name = facts.find((f) => f.field === 'business_name');
  if (name && !project.verified_business?.name) await fill('business_name', name.value);
  const city = facts.find((f) => f.field === 'main_target_city');
  if (city && !project.verified_business?.city && !project.location) {
    await fill('target_city', city.value, { location_source: 'website_evidence' });
    const region = facts.find((f) => f.field === 'office_region');
    const office = facts.find((f) => f.field === 'office_city');
    if (applied.includes('target_city') && region && office?.value === city.value) await fill('target_state', region.value);
  }
  return applied;
}

/**
 * @param {{ projectId, userId }} input
 * @param {object} deps readSite, render, send (Claude), config, onSpend({ held, cost }) - money moves, for the run that pays for this
 * @returns {Promise<{ status: 'ready'|'needs_input'|'failed', missing: string[], site: object|null, cost: number, errorCode: string|null, retryable: boolean }>}
 */
export async function autoFillProfile({ projectId, userId = null }, deps = {}) {
  const config = deps.config || getAutoConfig();
  const now = deps.now || (() => new Date());
  const project = await loadProject(projectId);
  if (!project) return { status: 'failed', missing: [], site: null, cost: 0, errorCode: 'PROJECT_NOT_FOUND', retryable: false };
  const doc = await AutoProfile.findOneAndUpdate({ projectId }, { $setOnInsert: { projectId, userId, createdAt: now() } }, { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true });
  const save = (patch) => AutoProfile.updateOne({ projectId }, { $set: { ...patch, updatedAt: now() } });
  const finish = async (o = {}) => {
    const fresh = await loadProject(projectId);
    const missing = fresh ? missingFor(fresh, await loadSocial(projectId)) : ['country', 'services'];
    const status = o.failed ? 'failed' : missing.length ? 'needs_input' : 'ready';
    await save({ status, errorCode: o.errorCode || null });
    const saved = await AutoProfile.findOne({ projectId }).lean();
    return { status, missing, site: saved.site, cost: saved.cost, errorCode: o.errorCode || null, retryable: Boolean(o.retryable) };
  };
  if (['ready', 'needs_input'].includes(doc.status)) return finish(); // read once; the customer's own answer may have completed it

  const host = new URL(project.main_url).hostname.replace(/^www\./, '');
  const read = deps.readSite || readSite;
  const site = await read(project.main_url, { render: deps.render === undefined ? renderWithBrowser : deps.render, limits: config.reader });
  const { pages } = site;
  await save({ status: 'read', site: { status: site.status, code: site.code, pages: pages.map((p) => p.url), spam: site.spam, rendered: site.rendered, ms: site.ms, readAt: now() } });
  if (site.status !== SITE_STATUS.OK) return finish({ errorCode: `SITE_${site.status.toUpperCase()}` });

  // The cost is on record before a request leaves, and corrected when its price is known.
  let held = 0;
  const beforeSend = (reserve) => async () => {
    const res = await AutoProfile.updateOne({ projectId, sends: { $lt: MAX_SENDS } }, { $inc: { sends: 1, costHeld: reserve } });
    if (!res.modifiedCount) throw Object.assign(new Error('PROFILE_CALL_LIMIT'), { code: 'PROFILE_CALL_LIMIT', cost: 0 });
    held += reserve;
    await deps.onSpend?.({ held: reserve, cost: 0 });
  };
  const settle = async (cost) => {
    await AutoProfile.updateOne({ projectId }, { $inc: { cost, costHeld: -held } });
    await deps.onSpend?.({ held: -held, cost });
    held = 0;
  };
  const call = async (fn, input, reserve) => {
    try {
      const out = await fn(input, { config, ctx: { userId: userId ? String(userId) : null, projectId: String(projectId) }, send: deps.send, sleep: deps.sleep, beforeSend: beforeSend(reserve) });
      await settle(out.cost);
      return { facts: out.facts };
    } catch (error) {
      await settle(error?.cost || 0);
      LoggerUtil.warn('AI Visibility auto profile: Claude call failed', { projectId: String(projectId), code: error?.code || error?.name });
      return { error };
    }
  };

  const first = await call(extractProfile, { pages, host }, config.profile.reserve);
  if (first.error) return finish({ failed: true, errorCode: first.error.code || 'PROFILE_FAILED', retryable: Boolean(first.error.retryable) });
  const checked = checkFacts(first.facts, pages, { now: now() });
  const localChosen = project.seo_scope === 'local';
  let { facts } = completeFacts(checked.facts, pages, { now: now(), localChosen });
  let { dropped } = checked;

  // Claude's web tools only when country or services are missing everywhere, and only on this site; we read the page ourselves to check it.
  const has = (f) => facts.some((x) => x.field === f);
  const open = missingFor(project, await loadSocial(projectId));
  const wanted = [...(open.includes('country') && !has('target_country') ? ['target_country', 'office_country'] : []), ...(open.includes('services') && !has('services') ? ['services'] : [])];
  if (wanted.length && deps.webTools !== false) {
    const extra = await call(extractMissing, { host, missing: wanted }, config.webTools.reserve);
    const urls = [...new Set((extra.facts || []).map((f) => f.url))].filter((u) => { try { return new URL(u).hostname.replace(/^www\./, '') === host; } catch { return false; } }).slice(0, 3);
    if (urls.length) {
      const more = (await Promise.all(urls.map((u) => read(u, { render: null, limits: { ...config.reader, maxPages: 1 } })))).flatMap((s) => (s.status === SITE_STATUS.OK ? s.pages : []));
      const second = checkFacts(extra.facts, [...pages, ...more], { now: now() });
      facts = completeFacts([...facts, ...second.facts], [...pages, ...more], { now: now(), localChosen }).facts;
      dropped = [...dropped, ...second.dropped];
    }
  }
  const value = (f) => facts.find((x) => x.field === f)?.value || null;
  await save({ status: 'extracted', facts, dropped: dropped.slice(0, 40), scope: value('scope'), websiteCity: value('office_city') });
  const { userFields = [] } = await AutoProfile.findOne({ projectId }).select('userFields').lean() || {};
  const applied = await applyFacts({ projectId, facts, userFields, now: now() });
  await AutoProfile.updateOne({ projectId }, { $addToSet: { applied: { $each: applied } } });
  return finish();
}

/** The customer saved these project fields: they are theirs from now on, also when they were cleared. */
export async function markUserFields(projectId, paths) {
  await AutoProfile.updateOne({ projectId }, { $addToSet: { userFields: { $each: paths } }, $pull: { applied: { $in: paths } }, $set: { updatedAt: new Date() } });
}

const FIELD_OF = Object.fromEntries(Object.entries(STORE).map(([f, p]) => [p, f]));
const API_NAME = { industry: 'industry', sub_industry: 'subIndustry', country: 'country', target_city: 'targetCity', target_state: 'targetState', business_name: 'businessName', 'visibility_profile.language': 'language', 'visibility_profile.services': 'services', 'visibility_profile.target_cities': 'targetCities', 'visibility_profile.service_areas': 'serviceAreas', 'visibility_profile.customer_types': 'customerTypes', 'visibility_profile.customer_problems': 'customerProblems', 'visibility_profile.requirements': 'requirements', 'visibility_profile.buying_requirements': 'buyingRequirements' };

/** For the profile screen: where each filled value was read, warnings about the site, and the one open question. null when never run. */
export async function autoFillDto(project, social = null) {
  const doc = await AutoProfile.findOne({ projectId: project._id }).lean();
  if (!doc) return null;
  const sources = {};
  for (const path of doc.applied || []) {
    const field = { target_city: 'main_target_city', target_state: 'office_region', business_name: 'business_name' }[path] || FIELD_OF[path];
    const facts = (doc.facts || []).filter((f) => f.field === field).map(({ value, sourceUrl, evidence, confidence, origin }) => ({ value, sourceUrl, evidence, confidence, origin }));
    if (facts.length && API_NAME[path]) sources[API_NAME[path]] = facts;
  }
  const missing = missingFor(project, social);
  return {
    status: doc.status === 'needs_input' && !missing.length ? 'ready' : doc.status,
    site: doc.site ? { status: doc.site.status, pagesRead: doc.site.pages?.length || 0, suspiciousPages: doc.site.spam || [] } : null,
    sources, websiteCity: doc.websiteCity, scope: doc.scope,
    question: ['needs_input', 'failed'].includes(doc.status) && missing.length ? { fields: missing, reason: doc.site?.status && doc.site.status !== SITE_STATUS.OK ? `site_${doc.site.status}` : 'not_on_site' } : null,
  };
}

export default { autoFillProfile, applyFacts, markUserFields, missingFor, autoFillDto };
