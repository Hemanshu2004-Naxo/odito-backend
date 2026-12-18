/**
 * Agent writer for Odito's site-wide BreadcrumbList output (Odito SEO Bridge 1.11.0: GET/PUT /odito/v1/breadcrumbs).
 *
 * ONE change for the whole site (target.type 'site'): the switch goes off -> on.
 *   before  { enabled: false }
 *   after   { enabled: true, pages: [{ url, postId, trail: [{ name, url }] }] }   the pages the audit flagged and the exact trail
 *                                                                                previewed for each; built by the server from the
 *                                                                                Bridge (propose_breadcrumb_schema), never by the model
 * Only `enabled` is the stored value (equals / readLive); `pages` is what the public pages must show afterwards.
 * Writes are compare-and-set on the Bridge (409 -> conflict, nothing written) and purge the pages' caches.
 * verifyLive: EVERY page must show exactly one valid BreadcrumbList with its previewed items. `undoWhenNotVerified`: when any
 * page does not prove it, the change service undoes the switch at once (AUTO_ROLLBACK).
 */
import oditoSeoBridgeService from '../../../external_integration/service/oditoSeoBridgeService.js';
import {
  BREADCRUMB_OUTPUT_MIN_BRIDGE, MAX_BREADCRUMB_PAGES, verifyBreadcrumbOutput, verifyBreadcrumbOutputOff,
} from '../../../external_integration/schemaFix/breadcrumbOutput.js';
import { WriterError } from '../writerContract.js';
import { siteCall } from './common.js';

const enabledOf = (v) => v?.enabled === true;
const homeOf = (site) => `${String(site?.connection?.site_url || '').replace(/\/+$/, '')}/`;

function sameSite(url, site) {
  try { return new URL(url).host.replace(/^www\./, '') === new URL(homeOf(site)).host.replace(/^www\./, ''); } catch { return false; }
}

export function createBreadcrumbSchemaWriter({ bridge = oditoSeoBridgeService, verifyOn = verifyBreadcrumbOutput, verifyOff = verifyBreadcrumbOutputOff } = {}) {
  async function put(site, target, value, { expected } = {}) {
    const postIds = (Array.isArray(value?.pages) ? value.pages : []).map((p) => p.postId).filter((n) => Number.isInteger(n) && n > 0);
    await siteCall(() => bridge.setBreadcrumbOutput(site.connection, { enabled: enabledOf(value), expected: expected === undefined ? null : enabledOf(expected), purgePostIds: postIds }));
    return { conditional: true };
  }

  return Object.freeze({
    tool: 'breadcrumb_schema',
    scope: 'site',
    undoWhenNotVerified: true,
    async resolveTarget(site) {
      return { type: 'site', id: 'breadcrumbs', url: homeOf(site), field: 'breadcrumb_schema' };
    },
    async validate(after, site) {
      const pages = after?.pages;
      if (after?.enabled !== true || !Array.isArray(pages) || pages.length < 1 || pages.length > MAX_BREADCRUMB_PAGES) {
        throw new WriterError('refused', 'VALUE_OUT_OF_BOUNDS', `Breadcrumb schema is turned on for 1-${MAX_BREADCRUMB_PAGES} checked pages.`);
      }
      for (const p of pages) {
        const trail = p?.trail;
        const ok = typeof p?.url === 'string' && sameSite(p.url, site)
          && Array.isArray(trail) && trail.length >= 2 && trail.length <= 12
          && trail.every((i) => typeof i?.name === 'string' && i.name.length > 0 && i.name.length <= 200 && typeof i?.url === 'string' && sameSite(i.url, site));
        if (!ok) throw new WriterError('refused', 'INVALID_VALUE', 'Every page needs a previewed trail of 2-12 items on this site.');
      }
    },
    minBridgeVersion: () => BREADCRUMB_OUTPUT_MIN_BRIDGE,
    conditionalWrites: () => true,
    async readLive(site) {
      const state = await siteCall(() => bridge.readBreadcrumbOutput(site.connection));
      return { enabled: state?.enabled === true };
    },
    equals: (a, b) => enabledOf(a) === enabledOf(b),
    write: put,
    restore: put,
    async verifyLive(site, target, value, { reference = null } = {}) {
      if (enabledOf(value)) return verifyOn({ pages: value.pages, siteUrl: homeOf(site) });
      return verifyOff({ pages: Array.isArray(reference?.pages) ? reference.pages : [], siteUrl: homeOf(site) });
    },
  });
}

export default createBreadcrumbSchemaWriter;
