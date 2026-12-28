/**
 * Organization schema as ONE site-wide fix (Rank Math's Knowledge Graph / Local SEO settings: name, logo, business type,
 * address). The plan comes from the SAME engine as the issue page's Organization fix (organizationFixService →
 * planOrganizationFix): verified evidence only, never a guess, never overwriting a value the site already has.
 *
 *   organization_fix_preview      read: what the plan would change, what it holds back and why (e.g. the address needs the
 *                                 owner's confirmation, Rank Math Local SEO is off), and the missing fields the audit found.
 *                                 Optional `address`: the address the owner typed in the chat, used ONLY for this preview
 *                                 (nothing is saved).
 *   propose_organization_schema   propose: re-runs the same plan server-side (with the same optional address) and, only when
 *                                 it is ready, stores ONE proposal. Nothing is written or saved until the owner approves;
 *                                 the typed address is saved as their confirmed address only when the change is written.
 */
import mongoose from 'mongoose';
import { refusal, ToolRefusal } from '../refusal.js';
import { entitySourceLabel } from '../../../schema-evidence/organization/organizationEntitiesClient.js';

export const ORGANIZATION_ISSUE = 'organization_schema';

const S = (maxLength, extra = {}) => ({ type: 'string', maxLength, ...extra });
const obj = (properties, required = []) => ({ type: 'object', additionalProperties: false, properties, required });
const clip = (s, n) => (typeof s === 'string' && s.length > n ? `${s.slice(0, n - 1)}…` : s);

const CONFIRM_COMPANY_INPUT = { type: 'boolean', description: 'true ONLY when the owner said in their own words that this site represents a company / business (asked because Rank Math is set to Person). Never set it on your own.' };
const ADDRESS_INPUT = obj({
  streetAddress: S(200, { description: 'Street and number, exactly as the owner wrote it.' }),
  addressLocality: S(100, { description: 'City / locality.' }),
  addressRegion: S(100),
  postalCode: S(20),
  addressCountry: S(60),
}, ['streetAddress', 'addressLocality']);

export const defaultOrganizationDeps = Object.freeze({
  async findings(projectId) {
    const db = mongoose.connection?.db;
    if (!db || !mongoose.isValidObjectId(projectId)) return [];
    return db.collection('seo_page_issues')
      .find({ projectId: new mongoose.Types.ObjectId(String(projectId)), status: 'open', $or: [{ rule_id: ORGANIZATION_ISSUE }, { issue_code: ORGANIZATION_ISSUE }] })
      .project({ page_url: 1, issue_message: 1, message: 1 }).limit(400).toArray();
  },
  async engine() {
    return import('../../../external_integration/schemaFix/organizationFixService.js');
  },
  async evidence() {
    const [{ collectSchemaEvidence }, store] = await Promise.all([
      import('../../../schema-evidence/evidence/schemaEvidenceService.js'),
      import('../../../schema-evidence/organization/organizationAddressStore.js'),
    ]);
    return { collectSchemaEvidence, loadAddressSources: store.loadAddressSources };
  },
  async validateAddress(input) {
    const { validateConfirmedAddressInput } = await import('../../../schema-evidence/organization/organizationAddress.js');
    return validateConfirmedAddressInput(input);
  },
  async changeService() {
    return (await import('../../service/changeService.js')).getChangeService();
  },
});

/** The plan, server-side. Shared by both tools so a proposal is always built from a fresh plan. */
export async function previewOrganizationFix(ctx, { address = null, confirmCompany = false } = {}, d = defaultOrganizationDeps) {
  const rows = await d.findings(ctx.projectId);
  if (!rows.length) return { status: 'no_findings', message: 'This project has no open "Organization Schema" finding, so there is nothing to fix.' };
  const pages = [...new Set(rows.map((r) => r.page_url).filter(Boolean))];
  const found = clip([...new Set(rows.map((r) => r.issue_message || r.message).filter(Boolean))].join(' | '), 600) || null;

  let typed = null;
  if (address) {
    try { typed = await d.validateAddress(address); } catch (e) {
      throw refusal('INVALID_INPUT', `The address is not usable: ${e.message}. Ask the owner for the missing part.`, { field: `address.${e.field || 'streetAddress'}` });
    }
  }

  const engine = await d.engine();
  // A preview needs no stored fix task: the engine reads the task's project, page and (if any) earlier fix record by id.
  const task = { _id: new mongoose.Types.ObjectId(), projectId: new mongoose.Types.ObjectId(String(ctx.projectId)), issueKey: ORGANIZATION_ISSUE, pageUrl: pages[0], status: 'task_created' };
  const overrides = {};
  if (typed) {
    // The typed address enters the plan exactly like an owner-confirmed one would, for this preview only (nothing is saved).
    const ev = await d.evidence();
    overrides.collectEvidence = (args) => ev.collectSchemaEvidence(args, {
      loadAddress: async (pid, opts) => ({ ...(await ev.loadAddressSources(pid, opts)), confirmed: { fields: typed.fields, basis: 'typed', confirmedAt: new Date(), revision: 1, source: 'user_provided', state: 'confirmed_by_user', verifiedExternally: false } }),
    });
  }
  let preview;
  try {
    // guided: only what the owner said in the chat (company: yes; the address they typed). Never inferred by the model.
    preview = await engine.getOrganizationFixPreview(task, overrides, { guided: { company: confirmCompany === true, address: typed?.fields || null } });
  } catch (error) {
    if (error instanceof ToolRefusal) throw error;
    const code = error?.code || 'UNAVAILABLE';
    if (code === 'NOT_CONNECTED') return { status: 'not_connected', message: 'WordPress is not connected for this project, so Odito cannot change the Organization schema. Connect it in Settings → WordPress.', found };
    return { status: 'unavailable', message: clip(error?.message || 'The Organization schema could not be checked right now.', 400), code, found };
  }
  const plan = preview.plan || {};
  const changes = (plan.changes || []).map((c) => ({ field: c.field, label: c.label, before: c.before, after: c.after, beforeLabel: c.beforeLabel ?? c.before, afterLabel: c.afterLabel ?? c.after }));
  const codes = new Set([plan.code, ...(plan.blocked || []).map((b) => b.code)]);
  const needs = [
    ...(codes.has('COMPANY_CONFIRMATION_REQUIRED') ? ['company_confirmation'] : []),
    ...(codes.has('ADDRESS_CONFIRMATION_REQUIRED') || codes.has('ADDRESS_CONFLICT') || (codes.has('COMPANY_CONFIRMATION_REQUIRED') && !typed) ? ['business_address'] : []),
  ];
  return {
    status: plan.status === 'ready' && changes.length ? 'ready' : (plan.status || 'unavailable'),
    message: plan.message || null,
    provider: preview.source?.provider || null,
    found,
    pages: pages.length,
    changes,
    blocked: plan.blocked || [],
    preserved: plan.preserved || [],
    notWritten: plan.notWritten || [],
    typedAddress: typed?.fields || null,
    code: plan.code || null,
    needs,
    manual: plan.manual || [],
    sharedNote: plan.sharedWith?.note || null,
    live: preview.liveEntities || null,
    companyConfirmed: confirmCompany === true,
    // Affected pages besides the home page: checked after the change (exactly one Organization each).
    checkPages: pages.filter((u) => { try { return new URL(u).pathname.replace(/\/+$/, '') !== ''; } catch { return false; } }).slice(0, 5),
  };
}

const entityText = (live) => {
  if (!live) return null;
  const orgs = (live.organizations || []).map((o) => `Organization ${o.types.join(' + ')}${o.id ? ` (${o.id})` : ''} printed by ${o.sources.map(entitySourceLabel).join(' + ')}${o.missing.length ? `, missing ${o.missing.join(', ')}` : ''}`);
  const persons = (live.persons || []).map((p) => `Person ${p.id || ''} printed by ${entitySourceLabel(p.source)}`);
  return [...orgs, ...persons].join(' | ') || 'No Organization or Person entity on the home page.';
};

function view(p) {
  const list = (xs, f) => clip((xs || []).map(f).join(' | '), 2000) || null;
  return {
    status: p.status,
    scope: 'site',
    message: p.message || null,
    found: p.found || null,
    provider: p.provider || null,
    changes: list(p.changes, (c) => `${c.label}: "${c.beforeLabel || '(empty)'}" → "${c.afterLabel}"`),
    blocked: list(p.blocked, (b) => `${b.field}: ${b.message}`),
    kept: list(p.preserved, (b) => `${b.field}: keeps "${b.current}" (${b.reason})`),
    not_written: list(p.notWritten, (b) => `${b.field}: ${b.message}`),
    address_used: p.typedAddress ? Object.values(p.typedAddress).join(', ') : null,
    on_site: entityText(p.live),
    needs: p.needs?.length ? p.needs.join(', ') : null,
    manual_steps: p.manual?.length ? clip(p.manual.map((x, i) => `${i + 1}. ${x}`).join('\n'), 2500) : null,
    shared_entity: p.sharedNote ? clip(p.sharedNote, 600) : null,
  };
}
const VIEW_FIELDS = ['status', 'scope', 'message', 'found', 'provider', 'changes', 'blocked', 'kept', 'not_written', 'address_used', 'on_site', 'needs', 'manual_steps', 'shared_entity'];

export function createOrganizationTools(overrides = {}) {
  const d = { ...defaultOrganizationDeps, ...overrides };

  const preview = {
    name: 'organization_fix_preview',
    description: 'Read only. Checks the site-wide Organization schema fix on the LIVE home page with the audit\'s own detection: on_site lists each Organization / Person entity and who prints it; changes are what Odito would set in Rank Math (Person or Company, Local SEO module, name, logo, business type, address). `needs`: company_confirmation = ask "Should this site represent a company instead of a person? It changes how Google identifies the whole site." and pass confirm_company: true ONLY if the owner says yes; business_address = ask for their exact address (street, city, region, postal code, country) and pass it as `address`. Never invent business details. status: ready (then propose_organization_schema once, same inputs), nothing_to_change, blocked, unsupported (give manual_steps word for word), not_connected, no_findings. One site-wide fix.',
    kind: 'read',
    risk: 'low',
    requires: [],
    inputSchema: obj({ address: ADDRESS_INPUT, confirm_company: CONFIRM_COMPANY_INPUT }),
    outputFields: VIEW_FIELDS,
    siteTextFields: ['message', 'found', 'changes', 'blocked', 'kept', 'not_written', 'on_site', 'manual_steps', 'shared_entity'],
    maxResultChars: 10_000,
    async handler(ctx, input) {
      return view(await previewOrganizationFix(ctx, { address: input.address || null, confirmCompany: input.confirm_company === true }, d));
    },
  };

  const propose = {
    name: 'propose_organization_schema',
    description: 'Proposes the Organization schema fix organization_fix_preview found ready: ONE change for the whole site (the exact settings in the preview). Pass the same `address` the owner gave, if any. Re-checks first and refuses unless the plan is ready. It does NOT change the site or save anything: the owner approves it in Odito; then the settings are written, checked on the home page, and can be undone.',
    kind: 'propose',
    risk: 'medium',
    requires: ['bridge'],
    inputSchema: obj({
      address: ADDRESS_INPUT,
      confirm_company: CONFIRM_COMPANY_INPUT,
      reason: S(500, { minLength: 10, description: 'Why this helps, for the person who approves it (10-500 characters).' }),
    }, ['reason']),
    outputFields: ['changeId', 'status', 'created', 'scope', 'changes', 'expiresAt'],
    siteTextFields: ['changes'],
    maxResultChars: 4_000,
    async handler(ctx, input) {
      const plan = await previewOrganizationFix(ctx, { address: input.address || null, confirmCompany: input.confirm_company === true }, d);
      if (plan.status !== 'ready') {
        const why = plan.blocked?.[0]?.message || plan.message || `The Organization schema check is ${plan.status}, so nothing can be proposed.`;
        throw refusal('NOT_APPLICABLE', clip(why, 300));
      }
      const values = Object.fromEntries(plan.changes.map((c) => [c.field, c.after]));
      const labels = Object.fromEntries(plan.changes.filter((c) => c.afterLabel !== c.after).map((c) => [c.field, c.afterLabel]));
      const after = {
        values, ...(Object.keys(labels).length ? { labels } : {}), ...(plan.typedAddress && 'address' in values ? { confirmAddress: plan.typedAddress } : {}),
        // Person -> Company changes how Google identifies the whole site: the approval card says so and asks for an explicit tick.
        ...(values.kind === 'company' ? { identityChange: true } : {}),
        ...(plan.checkPages?.length ? { pages: plan.checkPages } : {}),
      };
      const svc = await d.changeService();
      let out;
      try {
        out = await svc.propose({ projectId: ctx.projectId, tool: 'organization_schema', target: { scope: 'site' }, after, reason: input.reason, runId: ctx.runId ?? null, proposedBy: { kind: 'agent', model: null, runId: ctx.runId ?? null } });
      } catch (error) {
        if (error?.name === 'ChangeError' && error.statusCode >= 500) throw refusal('UPSTREAM_ERROR', undefined, { retryable: true });
        throw error;
      }
      const { change, created } = out;
      return {
        changeId: String(change._id), status: change.status, created, scope: 'site',
        changes: clip(plan.changes.map((c) => `${c.label}: "${c.afterLabel}"`).join(' | '), 2000),
        expiresAt: change.expiresAt ? new Date(change.expiresAt).toISOString() : null,
      };
    },
  };

  return Object.freeze([preview, propose]);
}

export default createOrganizationTools;
