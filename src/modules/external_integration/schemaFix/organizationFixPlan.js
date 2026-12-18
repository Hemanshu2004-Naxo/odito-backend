/**
 * organizationFixPlan — turns the verified schema INTENT + the live Rank Math state into the exact, minimal list of
 * field changes Odito may apply for an `organization_schema` task. Pure: no I/O, no clock, so every rule is testable
 * and the plan fingerprint is stable for identical inputs.
 *
 * Principles (the reason each exists is in the comment next to the rule):
 *   - the entity is configured in ONE place (Rank Math's Knowledge Graph / Local SEO settings); a second Organization
 *     object is never injected
 *   - only values ODITO verified (evidence) are written; nothing is invented
 *   - existing non-empty values are PRESERVED (reported, not overwritten) — except a logo that is proven broken
 *   - a specific type is never downgraded, and a physical type is not published without an address
 *   - what Odito cannot write yet (address, phone, hours, geo) is listed, not silently dropped
 */

import crypto from 'crypto';
import { typeSatisfies } from '../../schema-evidence/schemaGraph.js';
import { addressToWire, compareFields, formatAddress, wireAddress } from '../../schema-evidence/organizationAddress.js';
import { entitySourceLabel, foreignOrganizations, sharedOrganizations } from '../../schema-evidence/organizationEntitiesClient.js';
import { organizationManualSteps } from './organizationGuidance.js';

export const ORGANIZATION_FIX_TYPE = 'organization_schema';

/**
 * Bumped whenever the planner's rules change what a plan means. It is part of the fingerprint, so an approval given under older
 * rules can never be applied under newer ones.
 */
export const ORGANIZATION_PLAN_VERSION = 4;

/** The Bridge that can switch Rank Math between Person and Company and turn its Local SEO module on (and back). */
export const ORGANIZATION_KIND_MIN_BRIDGE = '1.12.0';

/** Rank Math Knowledge Graph setting behind each field (documented here, enforced by the Bridge's allowlist). */
export const ORGANIZATION_FIELDS = Object.freeze({
  kind: { label: 'Site represents (Person or Company)', rankMathOption: 'rank-math-options-titles.knowledgegraph_type' },
  localSeo: { label: 'Rank Math Local SEO module', rankMathOption: 'rank_math_modules.local-seo' },
  name: { label: 'Organization name', rankMathOption: 'rank-math-options-titles.knowledgegraph_name' },
  logo: { label: 'Logo URL', rankMathOption: 'rank-math-options-titles.knowledgegraph_logo' },
  type: { label: 'Business type', rankMathOption: 'rank-math-options-titles.local_business_type' },
  address: { label: 'Business address', rankMathOption: 'rank-math-options-titles.local_address' },
});

const NOT_WRITTEN_FACTS = ['telephone', 'address', 'openingHoursSpecification', 'openingHours', 'geo', 'hasMap', 'contactPoint', 'email', 'priceRange', 'areaServed'];

const trimSlash = (u) => (typeof u === 'string' ? u.trim().replace(/\/+$/, '') : '');
const str = (v) => (typeof v === 'string' ? v.trim() : '');

const reason = (code, message) => ({ code, message });

/**
 * @param {object} p
 * @param {object} p.evidence   schemaEvidence for this task's page (after image probes), organization kind
 * @param {object} p.site       live Rank Math organization settings from the Bridge (getSiteSchema().organization)
 * @param {string} p.provider   the Bridge's live SEO provider
 * @param {{projectId: *, connectionId: *, pageUrl: string}} [p.context]  who/where this plan is for. Part of the fingerprint: an approval
 *        is bound to this project, this WordPress connection and this page, never reusable for another.
 * @param {{organizationAddressSupported?: boolean}} [p.capabilities]  what the connected Bridge reports it can do (address writes: Bridge 1.6.0+)
 * @returns {{
 *   status: 'ready'|'nothing_to_change'|'blocked'|'unsupported'|'validation_failed',
 *   code: string|null, message: string|null,
 *   changes: {field: string, label: string, kind: 'set'|'upgrade'|'replace', before: string, after: string, source: string, rankMathOption: string}[],
 *   preserved: {field: string, current: string, proposed: string, reason: string}[],
 *   blocked: {field: string, code: string, message: string}[],
 *   notWritten: {field: string, message: string}[],
 *   fingerprint: string
 * }}
 */
export function planOrganizationFix({ evidence, site, provider, context = {}, capabilities = {} }) {
  const org = evidence?.organization;
  const intent = org?.intent;
  const out = (status, why = {}, extra = {}) => finish({ status, code: why.code || null, message: why.message || null, changes: [], preserved: [], blocked: [], notWritten: [], ...extra }, { evidence, site, context, capabilities });

  if (!intent) return out('validation_failed', reason('NO_SCHEMA_INTENT', 'No schema intent could be determined for this page, so nothing can be applied.'));
  // The shared detection on the live home page (python organization_entities, the audit's own function), when available.
  const liveEntities = context.liveEntities || null;
  const guided = context.guided || {};
  const missingNow = liveEntities?.missing_recommended?.length || liveEntities?.missing_required?.length
    ? [...(liveEntities.missing_required || []), ...(liveEntities.missing_recommended || [])]
    : (intent.addressDemand ? ['address'] : []);
  if (provider !== 'rank_math') {
    return out('unsupported', reason('PROVIDER_NOT_SUPPORTED', `Odito changes the Organization schema through Rank Math's settings only. This site uses ${provider === 'yoast' ? 'Yoast SEO' : provider || 'no supported SEO plugin'}, so the steps are manual.`),
      { manual: organizationManualSteps({ provider, missing: missingNow, company: liveEntities?.status === 'missing' }) });
  }
  let shared = null;
  if (liveEntities) {
    // Who prints the entity decides who can change it. A theme / snippet entity under ANOTHER @id is not Rank Math's: editing
    // Rank Math would change nothing there, and switching Rank Math to Company would print a SECOND Organization. One under
    // Rank Math's own @id (<home>/#organization) is the same entity: Rank Math's settings complete it.
    shared = sharedOrganizations(liveEntities, provider)[0] || null;
    const foreign = foreignOrganizations(liveEntities, provider)[0] || null;
    if (foreign) {
      const what = `${(foreign.types || []).join(' + ') || 'Organization'}${foreign.id ? ` (${foreign.id})` : ''}`;
      const person = liveEntities.seo_plugin_person ? ` ${entitySourceLabel(liveEntities.seo_plugin_person)} itself is set to Person, so it publishes no Organization of its own.` : '';
      return out('unsupported', reason('ORGANIZATION_SOURCE_OTHER', `Your site does publish an Organization entity, ${what}, but it is printed by ${entitySourceLabel(foreign.source)}, not by Rank Math.${person} Odito cannot edit that code safely, so this is a manual change.`),
        { manual: organizationManualSteps({ provider, missing: foreign.missing_recommended?.length || foreign.missing_required?.length ? [...(foreign.missing_required || []), ...(foreign.missing_recommended || [])] : missingNow, foreign, personBy: liveEntities.seo_plugin_person }) });
    }
    if ((liveEntities.organizations || []).length > 1) {
      return out('unsupported', reason('DUPLICATE_ENTITIES', 'The site already outputs more than one Organization entity. Resolve the duplicate first; changing a setting would not remove it.'));
    }
  }
  // A missing ADDRESS holds back only the address (see the address block below): the verified name, logo and type changes of the
  // same fix are independent of it and must not be blocked by an unconfirmed address.
  if (intent.action === 'needs_input' && !intent.addressDemand) {
    return out('validation_failed', reason('EVIDENCE_INCOMPLETE', `A required detail is missing: ${(intent.missing || []).map((m) => m.label).join(', ')}. Provide it, then generate the recommendation again.`));
  }
  if (intent.action === 'reference') {
    return out('nothing_to_change', reason('NO_ENTITY_NEEDED', 'This page needs no organization entity of its own; the site already declares it elsewhere.'));
  }
  // Rank Math in Person mode publishes no Organization. The guided fix switches it to Company, but ONLY when the owner said so
  // in so many words: it changes the identity Google sees for the whole site.
  const pre = [];
  if (site.kind !== 'company') {
    if (site.kind !== 'person') {
      return out('unsupported', reason('SITE_KIND_UNKNOWN', 'Rank Math does not report whether this site is a company or a person (update the Odito SEO Bridge), so the Organization settings are not changed.'));
    }
    const manual = organizationManualSteps({ provider, missing: missingNow, company: true, module: missingNow.includes('address') && !site.localSeoActive });
    if (!capabilities.organizationKindSupported) {
      const message = `Rank Math publishes this site as a Person, so there is no Organization entity. Switching it to Company through Odito needs the Odito SEO Bridge plugin ${ORGANIZATION_KIND_MIN_BRIDGE} or newer: update the Odito plugin to v${ORGANIZATION_KIND_MIN_BRIDGE} to use this fix.`;
      return out('blocked', reason('BRIDGE_UPDATE_REQUIRED', message), { blocked: [{ field: 'kind', code: 'BRIDGE_UPDATE_REQUIRED', message }], manual });
    }
    if (!guided.company) {
      const message = 'Rank Math publishes this site as a Person, so there is no Organization entity to complete. Should this site represent a company instead? Switching changes the identity Google sees for the whole site, so Odito only does it when you confirm.';
      return out('blocked', reason('COMPANY_CONFIRMATION_REQUIRED', message), { blocked: [{ field: 'kind', code: 'COMPANY_CONFIRMATION_REQUIRED', message }], manual });
    }
    pre.push({ field: 'kind', kind: 'set', before: 'person', after: 'company', source: 'owner_confirmed' });
    site = { ...site, kind: 'company' };
  }
  const enableLocalSeo = () => {
    if (!pre.some((c) => c.field === 'localSeo')) pre.push({ field: 'localSeo', kind: 'set', before: 'off', after: 'on', source: 'needed_to_publish_address' });
  };

  // The entity Rank Math publishes always has @id <home>#organization. An existing entity with another @id (or none) was
  // written by a theme or another plugin: editing Rank Math's settings would add a SECOND Organization instead of fixing it.
  const home = org.homepageUrl || '';
  const crawledPrimary = org.site?.primary || org.primary || null;
  const crawledId = org.site?.primary?.id ?? org.primary?.id ?? null;
  if ((org.site?.conflictingIds || []).length > 1 || org.conflictingEntities || (org.duplicateIds || []).length) {
    return out('unsupported', reason('DUPLICATE_ENTITIES', 'The site already outputs more than one organization entity. Resolve the duplicate first; changing a setting would not remove it.'));
  }
  if (!liveEntities && crawledPrimary && home && crawledId !== `${home}#organization`) {
    return out('unsupported', reason('ORGANIZATION_SOURCE_UNKNOWN', `An organization entity (${crawledId || 'no @id'}) is published by something other than Rank Math (a theme or another plugin). Editing Rank Math's settings would add a second entity, so Odito does not change it. Edit the source that generates it.`));
  }

  const changes = [];
  const preserved = [];
  const blocked = [];

  // name — verified (page entity -> site entity -> WebSite -> og:site_name)
  const wantName = str(org.name?.value);
  const haveName = str(site.name);
  if (wantName) {
    if (!haveName) changes.push({ field: 'name', kind: 'set', before: '', after: wantName, source: org.name.source });
    else if (haveName !== wantName) preserved.push({ field: 'name', current: haveName, proposed: wantName, reason: 'Rank Math already has a name; Odito does not overwrite an existing value.' });
  }

  // logo — only a fetched-and-confirmed image
  const wantLogo = str(org.logo?.verified?.url);
  const haveLogo = str(site.logo);
  if (wantLogo) {
    if (!haveLogo) changes.push({ field: 'logo', kind: 'set', before: '', after: wantLogo, source: org.logo.verified.source || 'verified_logo' });
    else if (trimSlash(haveLogo) !== trimSlash(wantLogo)) {
      if (org.logo.status === 'replaces_broken_existing') {
        changes.push({ field: 'logo', kind: 'replace', before: haveLogo, after: wantLogo, source: 'verified_logo_replaces_broken' });
      } else {
        preserved.push({ field: 'logo', current: haveLogo, proposed: wantLogo, reason: 'Rank Math already has a logo; Odito does not overwrite an existing value.' });
      }
    }
  }

  // type — the specific schema.org type the intent decided; never a downgrade, never without an address
  const wantType = intent.type;
  const haveType = str(site.type) || 'Organization';
  if (wantType && wantType !== 'Organization') {
    if (typeSatisfies(haveType, wantType)) {
      // already this type, or a more specific one — nothing to do
    } else if (haveType !== 'Organization' && !typeSatisfies(wantType, haveType)) {
      preserved.push({ field: 'type', current: haveType, proposed: wantType, reason: `Rank Math already publishes ${haveType}, which is unrelated to ${wantType}; Odito does not replace a specific type.` });
    } else if (!site.localSeoActive) {
      blocked.push({ field: 'type', code: 'LOCAL_SEO_REQUIRED', message: `Rank Math only publishes a business type such as ${wantType} while its Local SEO module is switched on, and it is off on this site. Enable it in Rank Math → Dashboard → Modules → Local SEO, then apply this fix.` });
    } else if (!site.hasAddress) {
      blocked.push({ field: 'type', code: 'ADDRESS_REQUIRED', message: `${wantType} is a physical location, but no street address is configured in Rank Math → Local SEO. Add the verified address there first; ODITO will not publish a ${wantType} without one.` });
    } else {
      changes.push({ field: 'type', kind: haveType === 'Organization' ? 'upgrade' : 'set', before: str(site.type), after: wantType, source: intent.typeSource || 'schema_intent' });
    }
  }

  // address — only for the finding "the entity has no (complete) address", and only a verified / owner-confirmed one. It is the
  // site's Local SEO address: published by Rank Math (on the Organization entity) only while that module is on.
  // The owner's own address, typed in the agent chat, counts for a site that had no Organization at all (Person mode).
  const ownerProposal = guided.address ? { fields: guided.address, status: 'confirmed_by_owner' } : null;
  const proposal = evidence?.organization?.address?.proposal || ownerProposal;
  const addressFinding = !!(proposal && ((intent.addressDemand && intent.action === 'generate') || (ownerProposal && (pre.length || intent.action === 'generate'))));
  const display = {};
  if (addressFinding) {
    const want = wireAddress(proposal.fields);
    const have = wireAddress(site.address);
    const wantWire = addressToWire(want);
    const haveWire = addressToWire(have);
    const label = (f) => formatAddress(f);
    if (!capabilities.organizationAddressSupported) {
      blocked.push({ field: 'address', code: 'BRIDGE_UPDATE_REQUIRED', message: 'Writing the business address requires Odito SEO Bridge 1.6.0 or newer. Update the plugin on this WordPress site, then apply this fix.' });
    } else if (!site.localSeoActive && !capabilities.organizationKindSupported) {
      blocked.push({ field: 'address', code: 'LOCAL_SEO_REQUIRED', message: `Rank Math only publishes a business address while its Local SEO module is switched on, and it is off on this site. Enable it in Rank Math → Dashboard → Modules → Local SEO (or update the Odito plugin to v${ORGANIZATION_KIND_MIN_BRIDGE} so Odito can switch it on with your approval), then apply this fix.` });
    } else if (!haveWire) {
      if (!site.localSeoActive) enableLocalSeo();
      changes.push({ field: 'address', kind: 'set', before: '', after: wantWire, source: proposal.status === 'confirmed_by_owner' ? 'owner_confirmed' : (proposal.sources?.[0] || 'verified_address') });
      display.address = { before: '', after: label(want) };
    } else if (haveWire === wantWire) {
      // Rank Math already holds exactly this address; nothing to write.
    } else if (compareFields(have, want).conflicts.length === 0 && Object.keys(want).every((k) => !have[k] || have[k] === want[k])) {
      // Rank Math's address is a part of the approved one (same values, fewer fields): complete it, never contradict it.
      if (!site.localSeoActive) enableLocalSeo();
      changes.push({ field: 'address', kind: 'complete', before: haveWire, after: wantWire, source: proposal.status === 'confirmed_by_owner' ? 'owner_confirmed' : (proposal.sources?.[0] || 'verified_address') });
      display.address = { before: label(have), after: label(want) };
    } else {
      preserved.push({ field: 'address', current: label(have), proposed: label(want), reason: 'Rank Math already has a different address; Odito does not overwrite an existing value. Review which one is correct in Rank Math → Titles & Meta → Local SEO.' });
    }
  }

  if (intent.addressDemand && intent.action === 'needs_input') {
    const m = intent.missing?.[0];
    blocked.push({
      field: 'address', code: m?.state === 'conflict' ? 'ADDRESS_CONFLICT' : 'ADDRESS_CONFIRMATION_REQUIRED',
      message: m?.why || 'The business address has to be confirmed before it can be applied.',
    });
  }

  const factKeys = Object.keys(intent.facts || {});
  const notWritten = NOT_WRITTEN_FACTS.filter((f) => factKeys.includes(f) && f !== 'address').map((f) => ({ field: f, message: 'Verified for this recommendation but not written by Odito yet — set it in Rank Math → Titles & Meta → Local SEO.' }));
  if (factKeys.includes('address') && !site.hasAddress && !addressFinding) {
    notWritten.push({ field: 'address', message: 'A verified address exists, but Odito does not write the structured Local SEO address yet — enter it in Rank Math → Titles & Meta → Local SEO.' });
  }

  const KIND_WORD = { person: 'Person', company: 'Company' };
  for (const c of pre) {
    display[c.field] = c.field === 'kind'
      ? { before: KIND_WORD[c.before] || c.before, after: KIND_WORD[c.after] || c.after }
      : { before: c.before === 'on' ? 'On' : 'Off', after: c.after === 'on' ? 'On' : 'Off' };
  }
  // Order matters on the site: Company first (Rank Math refuses an address for a Person), then the module, then the details.
  const enriched = [...pre, ...changes].map((c) => ({
    ...c, label: ORGANIZATION_FIELDS[c.field].label, rankMathOption: ORGANIZATION_FIELDS[c.field].rankMathOption,
    // Human-readable forms for the screen (the stored before/after of an address is canonical JSON).
    ...(display[c.field] ? { beforeLabel: display[c.field].before, afterLabel: display[c.field].after } : {}),
  }));

  if (!changes.length && pre.length && !blocked.length && !pre.some((c) => c.field === 'kind')) {
    return out('nothing_to_change', reason('ALREADY_CONFIGURED', 'Rank Math already holds every verified value for this organization; nothing needs to change.'), { preserved, notWritten });
  }
  if (!enriched.length && !blocked.length) {
    return out('nothing_to_change', reason('ALREADY_CONFIGURED', 'Rank Math already holds every verified value for this organization; nothing needs to change.'), { preserved, notWritten });
  }
  if (!enriched.length) {
    return out('blocked', blocked[0] ? reason(blocked[0].code, blocked[0].message) : {}, { preserved, blocked, notWritten });
  }
  const note = shared
    ? `Your theme or a code snippet also prints this Organization under the same @id (${shared.id}), so Google reads both as one entity: the details set in Rank Math are added to it. Pages where only that code prints the entity keep their own copy; Google reads the Organization from the home page.`
    : null;
  return out('ready', {}, { changes: enriched, preserved, blocked, notWritten, ...(note ? { sharedWith: { id: shared.id, sources: shared.sources || [], note } } : {}) });
}

function finish(plan, { evidence, site, context = {}, capabilities = {} }) {
  const material = JSON.stringify({
    v: ORGANIZATION_PLAN_VERSION,
    t: ORGANIZATION_FIX_TYPE,
    ctx: [String(context.projectId ?? ''), String(context.connectionId ?? ''), String(context.pageUrl ?? '')],
    s: plan.status, c: plan.code,
    ch: plan.changes.map((c) => [c.field, c.kind, c.before, c.after]),
    p: plan.preserved.map((p) => [p.field, p.current, p.proposed]),
    b: plan.blocked.map((b) => [b.field, b.code]),
    live: [site?.name || '', site?.logo || '', site?.type || '', site?.kind || '', !!site?.hasAddress, addressToWire(site?.address), !!site?.localSeoActive],
    cap: [!!capabilities?.organizationAddressSupported, !!capabilities?.organizationKindSupported],
    g: [!!context?.guided?.company, context?.guided?.address ? addressToWire(context.guided.address) : ''],
    le: context?.liveEntities ? (context.liveEntities.organizations || []).map((o) => [o.id || '', (o.sources || []).join('+')]) : null,
    ev: evidence?.fingerprintKey || null,
  });
  return { ...plan, fingerprint: crypto.createHash('sha256').update(material).digest('hex') };
}

export default { planOrganizationFix, ORGANIZATION_FIELDS, ORGANIZATION_FIX_TYPE };
