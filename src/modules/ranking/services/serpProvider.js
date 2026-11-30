/**
 * Organic SERP provider interface. Every ranking scan asks for organic results through this ONE shape, so a backup provider
 * (e.g. SerpApi or Serper) can be added later behind the same call without touching the scan / parse / persistence code.
 *
 *   getOrganic(keyword, device, location, options) -> Promise<envelope>
 *     device    'desktop' | 'mobile'
 *     location  { locationCode: number, languageCode: string, coordinate?: { lat: number, lng: number } }
 *     options   { trigger?: 'manual_rescan' | 'background' | string, context?: { projectId?, keywordId? } }
 *   The envelope is DataForSEO-shaped ({ status_code, tasks: [task] }) with non-enumerable dfsAttempts / dfsSerpMeta / dfsScanParams;
 *   a failure throws (a scan_error downstream; the previous ranking is kept). Another provider must return the same shape.
 *
 * Only DataForSEO is implemented.
 */

import { DataForSeoService } from './DataForSeoService.js';

export function createDataForSeoOrganicProvider({ service = DataForSeoService } = {}) {
  return {
    name: 'dataforseo',
    getOrganic(keyword, device, location = {}, { trigger, context = {} } = {}) {
      const ctx = { ...context };
      if (trigger) ctx.trigger = trigger;
      if (location.coordinate) ctx.coordinate = location.coordinate;
      return service.getSerpOrganic(keyword, location.locationCode, location.languageCode, Object.keys(ctx).length ? { device, context: ctx } : { device });
    },
  };
}

let current = null;
/** The provider in use (DataForSEO). */
export function getOrganicProvider() {
  current ??= createDataForSeoOrganicProvider();
  return current;
}
/** Replace the provider (tests; a future backup provider). Pass null to restore the default. */
export function setOrganicProvider(provider) {
  current = provider;
}
