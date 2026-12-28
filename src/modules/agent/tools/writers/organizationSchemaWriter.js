/**
 * Agent writer for the site's Organization schema: Rank Math's Knowledge Graph / Local SEO settings (name, logo, business
 * type, address), through the Odito SEO Bridge's site-schema route (the same calls the issue page's Organization fix uses).
 *
 * ONE change for the whole site (target.type 'site'): those four settings are site-wide in Rank Math.
 *   value   { values: { name, logo, type, address } }          address = canonical JSON wire string ('' = none)
 *   after   { values, labels: { address? }, confirmAddress? }   built by the server from the Organization fix plan
 *                                                              (propose_organization_schema), never from the model's words.
 *                                                              confirmAddress: the PostalAddress fields the owner typed in the
 *                                                              chat; saved as the owner-confirmed address only when the change
 *                                                              is approved and written, never before.
 * equals / readLive compare `values` only. Each field that differs is written compare-and-set (expected = the value read at
 * propose); if a later field fails, the fields already written are put back first ('partial' only if that fails too).
 * kind ('company' / 'person', Rank Math's "Person or Company") and localSeo ('on' / 'off', its Local SEO module) are written
 * FIRST and put back LAST: Rank Math refuses an address or business type while the site is a Person.
 * verifyLive: the audit's own detection (python organization_entities) on the home page and the affected pages: each must
 * show EXACTLY ONE Organization entity, printed by Rank Math, with the written values. Any failure rolls the whole change
 * back (undoWhenNotVerified), every setting it changed.
 */
import mongoose from 'mongoose';
import oditoSeoBridgeService from '../../../external_integration/service/oditoSeoBridgeService.js';
import { fetchRenderedHtml } from '../../../external_integration/content/renderedHtml.js';
import { jsonLdFromHtml } from '../../../schema-evidence/sameAs/sameAsVerification.js';
import { detectOrganizationEntities, entitySourceLabel, sharesProviderEntity } from '../../../schema-evidence/organization/organizationEntitiesClient.js';
import { addressToWire, addressFromWire, validateConfirmedAddressInput } from '../../../schema-evidence/organization/organizationAddress.js';
import { saveConfirmedAddress } from '../../../schema-evidence/organization/organizationAddressStore.js';
import { WriterError } from '../writerContract.js';
import { siteCall, wordPressTextForm } from './common.js';

/** Write order: who the site is, then the module, then the details. Rollback runs in reverse. */
export const ORGANIZATION_SCHEMA_FIELDS = Object.freeze(['kind', 'localSeo', 'name', 'logo', 'type', 'address']);
export const ORGANIZATION_FIELD_LABELS = Object.freeze({ kind: 'Site represents', localSeo: 'Rank Math Local SEO module', name: 'Organization name', logo: 'Logo URL', type: 'Business type', address: 'Business address' });
const SWITCH_FIELDS = new Set(['kind', 'localSeo']);
export const ORGANIZATION_KIND_MIN_BRIDGE = '1.12.0';

const trimSlash = (u) => String(u ?? '').trim().replace(/\/+$/, '');
const homeOf = (site) => `${String(site?.connection?.site_url || '').replace(/\/+$/, '')}/`;
const valuesOf = (v) => (v && typeof v.values === 'object' && v.values ? v.values : {});
const same = (field, a, b) => (field === 'logo' ? trimSlash(a) === trimSlash(b) : String(a ?? '') === String(b ?? ''));

/** The four settings as stored: strings, the address as its canonical wire string. */
export function liveValues(org) {
  return {
    kind: String(org?.kind ?? ''),
    localSeo: org?.localSeo ? String(org.localSeo) : (org?.localSeoActive ? 'on' : 'off'),
    name: String(org?.name ?? ''),
    logo: String(org?.logo ?? ''),
    type: String(org?.type ?? ''),
    address: addressToWire(org?.address),
  };
}

// A field the change does not carry (an older change without kind / localSeo) is never treated as changed.
const changedFields = (from, to) => ORGANIZATION_SCHEMA_FIELDS.filter((f) => valuesOf(to)[f] !== undefined && !same(f, valuesOf(from)[f], valuesOf(to)[f]));

/** The Organization entity on the page: Rank Math's #organization node, else the first Organization / LocalBusiness-like node. */
function organizationNode(values) {
  const nodes = [];
  const walk = (v, depth = 0) => {
    if (depth > 6 || !v) return;
    if (Array.isArray(v)) { v.forEach((x) => walk(x, depth + 1)); return; }
    if (typeof v !== 'object') return;
    if (v['@type']) nodes.push(v);
    if (Array.isArray(v['@graph'])) walk(v['@graph'], depth + 1);
  };
  walk(values);
  const byId = nodes.find((n) => typeof n['@id'] === 'string' && /#organization$/i.test(n['@id']));
  return { node: byId || nodes.find((n) => [].concat(n['@type']).some((t) => /Organization|Business|Store|Clinic|Hospital|Restaurant|Office|Agency/.test(String(t)))) || null, nodes };
}

function logoUrlOf(node, nodes) {
  const logo = node?.logo;
  if (!logo) return '';
  if (typeof logo === 'string') return logo;
  if (logo.url) return String(logo.url);
  if (logo['@id']) { const img = nodes.find((n) => n['@id'] === logo['@id']); return String(img?.url || img?.contentUrl || ''); }
  return String(logo.contentUrl || '');
}

/**
 * The same checks on the audit's detection of one page: exactly one Organization entity, printed by Rank Math, showing the
 * written values. -> { ok, reasons }
 */
export function checkDetectedPage(page, values, fields, { home = true } = {}) {
  if (!page?.ok) return { ok: false, reasons: [`${page?.url || 'A page'} could not be read (${page?.message || page?.error || 'no answer'}).`] };
  const orgs = page.organizations || [];
  if (!orgs.length) return { ok: false, reasons: [`${page.url} shows no Organization entity.`] };
  if (orgs.length > 1) return { ok: false, reasons: [`${page.url} shows ${orgs.length} Organization entities (${orgs.map((o) => `${o.id || 'no @id'} by ${entitySourceLabel(o.source)}`).join('; ')}); there must be exactly one.`] };
  const [org] = orgs;
  const reasons = [];
  const sources = org.sources || [org.source];
  const foreign = sources.filter((x) => x !== 'rank_math');
  // A theme / snippet copy under Rank Math's own @id is the same entity (merged), not a second one.
  if (foreign.length && !sharesProviderEntity(org, page)) reasons.push(`${page.url}: the Organization entity is also printed by ${foreign.map(entitySourceLabel).join(', ')}.`);
  if (home && !sources.includes('rank_math')) reasons.push(`${page.url}: Rank Math does not print the Organization entity here.`);
  // Another page where only the theme / snippet prints its copy: one entity, same @id, is all Rank Math can make true there.
  if (!home && !sources.includes('rank_math')) return { ok: reasons.length === 0, reasons };
  const shown = org.values || {};
  for (const f of fields) {
    const want = values[f];
    if (!want || SWITCH_FIELDS.has(f)) continue;
    if (f === 'name' && String(shown.name || '') !== want) reasons.push(`${page.url}: name is "${shown.name || ''}", expected "${want}"`);
    if (f === 'logo' && trimSlash(shown.logo) !== trimSlash(want)) reasons.push(`${page.url}: the logo URL differs from the one written`);
    if (f === 'type' && !(org.types || []).includes(want)) reasons.push(`${page.url}: @type is ${JSON.stringify(org.types)}, expected ${want}`);
    if (f === 'address') {
      const a = addressFromWire(want);
      const on = shown.address || {};
      const bad = ['streetAddress', 'addressLocality', 'postalCode'].filter((k) => a[k] && String(on[k] || '').trim().toLowerCase() !== a[k].toLowerCase());
      if (bad.length) reasons.push(`${page.url}: address ${bad.join(', ')} not shown as written`);
    }
  }
  return { ok: reasons.length === 0, reasons };
}

/** -> { ok, state, observed, reasons } for the fields this change wrote. */
export function checkOrganizationOnPage(html, values, fields) {
  const { values: blocks } = jsonLdFromHtml(html);
  const { node, nodes } = organizationNode(blocks);
  if (!node) return { ok: false, state: 'missing', observed: null, reasons: ['The home page shows no Organization schema.'] };
  const reasons = [];
  for (const f of fields) {
    const want = values[f];
    if (f === 'name' && want && String(node.name || '') !== want) reasons.push(`name is "${node.name || ''}", expected "${want}"`);
    if (f === 'logo' && want && trimSlash(logoUrlOf(node, nodes)) !== trimSlash(want)) reasons.push('the logo URL differs from the one written');
    if (f === 'type' && want && ![].concat(node['@type']).map(String).includes(want)) reasons.push(`@type is ${JSON.stringify(node['@type'])}, expected ${want}`);
    if (f === 'address' && want) {
      const a = addressFromWire(want);
      const on = node.address && typeof node.address === 'object' ? node.address : {};
      const bad = ['streetAddress', 'addressLocality', 'postalCode'].filter((k) => a[k] && String(on[k] || '').trim().toLowerCase() !== a[k].toLowerCase());
      if (bad.length) reasons.push(`address ${bad.join(', ')} not shown as written`);
    }
  }
  return { ok: reasons.length === 0, state: reasons.length ? 'differs' : 'present', observed: { type: node['@type'] || null, name: node.name || null }, reasons };
}

export function createOrganizationSchemaWriter({
  bridge = oditoSeoBridgeService,
  fetchHtml = fetchRenderedHtml,
  saveAddress = saveConfirmedAddress,
  detect = detectOrganizationEntities,
} = {}) {
  async function writeOne(site, field, to, from) {
    const clear = to === '' && !SWITCH_FIELDS.has(field);
    await siteCall(() => bridge.updateSiteSchemaField(site.connection, 'organization', field, clear ? '' : to, clear ? 'clear' : null, { expected: from }));
  }

  /** Writes `value` over `expected`, field by field; on a failure puts back what already landed. */
  async function put(site, target, value, { expected } = {}, { reverse = false } = {}) {
    const fields = reverse ? changedFields(expected, value).reverse() : changedFields(expected, value);
    const done = [];
    for (const f of fields) {
      try {
        await writeOne(site, f, valuesOf(value)[f] ?? '', valuesOf(expected)[f] ?? '');
        done.push(f);
      } catch (error) {
        // Only a DEFINITE refusal of this field (nothing written) lets the earlier fields be put back. An unknown outcome
        // may have landed: the change service reconciles it by reading the settings, never by guessing.
        if (!done.length || !['refused', 'conflict'].includes(error?.kind)) throw error;
        try {
          for (const g of [...done].reverse()) await writeOne(site, g, valuesOf(expected)[g] ?? '', valuesOf(value)[g] ?? '');
        } catch {
          throw new WriterError('partial', 'PARTIAL_WRITE', `${done.map((g) => ORGANIZATION_FIELD_LABELS[g]).join(', ')} changed, but ${ORGANIZATION_FIELD_LABELS[f]} could not be written and the first part could not be put back.`, { written: done, failed: f });
        }
        throw error;
      }
    }
    return { conditional: true };
  }

  return Object.freeze({
    tool: 'organization_schema',
    scope: 'site',
    async resolveTarget(site) {
      return { type: 'site', id: 'organization', url: homeOf(site), field: 'organization_schema' };
    },
    async validate(after) {
      const v = valuesOf(after);
      if (!after || typeof after.values !== 'object') throw new WriterError('refused', 'INVALID_VALUE', 'An Organization change needs its values.');
      for (const f of Object.keys(v)) if (!ORGANIZATION_SCHEMA_FIELDS.includes(f)) throw new WriterError('refused', 'INVALID_VALUE', `Unknown Organization field ${f}.`);
      if (v.kind != null && !['company', 'person'].includes(v.kind)) throw new WriterError('refused', 'INVALID_VALUE', 'The site can only represent a company or a person.');
      if (v.localSeo != null && !['on', 'off'].includes(v.localSeo)) throw new WriterError('refused', 'INVALID_VALUE', 'The Local SEO module can only be on or off.');
      if (after.pages != null && (!Array.isArray(after.pages) || after.pages.length > 6 || after.pages.some((u) => typeof u !== 'string' || !/^https?:\/\//.test(u)))) throw new WriterError('refused', 'INVALID_VALUE', 'The pages to check must be up to 6 page URLs.');
      if (v.name != null && (typeof v.name !== 'string' || v.name.length > 200 || wordPressTextForm(v.name) !== v.name)) throw new WriterError('refused', 'VALUE_NOT_STORABLE_AS_IS', 'The organization name must be plain text up to 200 characters.');
      if (v.logo && !/^https?:\/\/\S{3,2000}$/.test(v.logo)) throw new WriterError('refused', 'INVALID_VALUE', 'The logo must be an http(s) URL.');
      if (v.type && !/^[A-Za-z]{2,60}$/.test(v.type)) throw new WriterError('refused', 'INVALID_VALUE', 'The business type must be a schema.org type name.');
      if (v.address) {
        const fields = addressFromWire(v.address);
        try { validateConfirmedAddressInput(fields); } catch (e) { throw new WriterError('refused', 'INVALID_VALUE', `Address: ${e.message}`); }
      }
      if (after.confirmAddress) {
        try { validateConfirmedAddressInput(after.confirmAddress); } catch (e) { throw new WriterError('refused', 'INVALID_VALUE', `Address: ${e.message}`); }
      }
    },
    minBridgeVersion: ({ before, after } = {}) => {
      const fields = changedFields(before, after);
      if (fields.some((f) => SWITCH_FIELDS.has(f))) return ORGANIZATION_KIND_MIN_BRIDGE;
      return fields.includes('address') ? '1.6.0' : '1.5.0';
    },
    // A change that does not show exactly as approved on the live pages is put back in full (every setting it changed).
    undoWhenNotVerified: true,
    conditionalWrites: () => true,
    async readLive(site) {
      const schema = await siteCall(() => bridge.getSiteSchema(site.connection));
      return { values: liveValues(schema?.organization) };
    },
    equals: (a, b) => changedFields(a, b).length === 0,
    // The full value to store: every field as read, with the planned changes on top (so undo knows each one's earlier value).
    buildAfter(before, input) {
      // Only the fields the plan names are carried, plus every other one as read: kind / localSeo are carried only when read,
      // so an older Bridge (no kind) never gets a kind write it cannot take.
      const base = Object.fromEntries(Object.entries(valuesOf(before)).filter(([, x]) => x !== undefined));
      return { ...input, values: { ...base, ...valuesOf(input) } };
    },
    async write(site, target, value, opts) {
      // The owner typed this address in the chat and has now approved it: from here on it is their confirmed address
      // (the issue page's "Confirm address" stores exactly the same record).
      if (value?.confirmAddress && changedFields(opts?.expected, value).includes('address')) {
        // Best effort, and never in the way of the write: the write below carries the address either way.
        try {
          let website = null; try { website = new URL(homeOf(site)).origin; } catch { /* none */ }
          await saveAddress({ projectId: new mongoose.Types.ObjectId(String(site.projectId)), fields: validateConfirmedAddressInput(value.confirmAddress).fields, basis: 'typed', basisSource: null, userId: null, website, issueId: 'organization_schema' });
        } catch { /* the evidence record is best effort */ }
      }
      return put(site, target, value, opts);
    },
    restore: (site, target, value, opts) => put(site, target, value, opts, { reverse: true }),
    // After a write: the fields it changed must show on the home page. After an undo (value = the earlier settings): the
    // fields it put back to a value must show again; fields put back to empty have nothing to show.
    async verifyLive(site, target, value, { previous = null } = {}) {
      const fields = changedFields(previous || { values: {} }, value).filter((f) => valuesOf(value)[f]);
      if (!fields.length) return { ok: true, state: 'absent', observed: null, reasons: [] };
      // Undo back to Person: there is no Organization to look for; Rank Math's own read-back already proved the switch.
      if (valuesOf(value).kind === 'person') return { ok: true, state: 'absent', observed: null, reasons: [] };
      if (detect) {
        const urls = [homeOf(site), ...(Array.isArray(value?.pages) ? value.pages : [])];
        let pages;
        try { pages = await detect(urls); } catch (e) { pages = null; if (!fetchHtml) return { ok: false, state: 'unreadable', observed: null, reasons: [e?.message || 'The pages could not be checked.'] }; }
        if (pages) {
          const reasons = pages.flatMap((p, i) => checkDetectedPage(p, valuesOf(value), fields, { home: i === 0 }).reasons);
          return { ok: reasons.length === 0, state: reasons.length ? 'differs' : 'present', observed: { pages: pages.map((p) => ({ url: p.url, organizations: (p.organizations || []).length })) }, reasons };
        }
      }
      let html;
      try { ({ html } = await fetchHtml(homeOf(site), { siteUrl: site.connection.site_url, cacheBust: true })); } catch (e) {
        return { ok: false, state: 'unreadable', observed: null, reasons: [e?.message || 'The home page could not be fetched.'] };
      }
      return checkOrganizationOnPage(html, valuesOf(value), fields);
    },
  });
}

export default createOrganizationSchemaWriter;
