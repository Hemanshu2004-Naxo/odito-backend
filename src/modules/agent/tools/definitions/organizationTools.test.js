import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import { createOrganizationTools, previewOrganizationFix } from './organizationTools.js';
import { classifyTask, costPlan } from '../../costControls.js';
import { capabilityForIssue } from '../../capabilities.js';

const PROJECT = String(new mongoose.Types.ObjectId());
const SITE = 'https://naxonify.com';
const ADDRESS = { streetAddress: '12 MG Road', addressLocality: 'Ahmedabad', addressRegion: 'Gujarat', postalCode: '380009', addressCountry: 'IN' };
const WIRE = JSON.stringify(ADDRESS);

/** Fake engine: without a confirmed address the plan holds the address back; with one it is a ready address change. */
function deps({ findings = [{ page_url: `${SITE}/`, issue_message: 'Organization schema incomplete - missing recommended fields: address' }], engineError = null } = {}) {
  const calls = { previews: [], proposals: [] };
  return {
    calls,
    d: {
      findings: async () => findings,
      engine: async () => ({
        async getOrganizationFixPreview(task, overrides) {
          calls.previews.push({ task, typed: !!overrides.collectEvidence });
          if (engineError) throw engineError;
          if (!overrides.collectEvidence) {
            return { source: { provider: 'rank_math' }, plan: { status: 'blocked', changes: [], blocked: [{ field: 'address', code: 'ADDRESS_CONFIRMATION_REQUIRED', message: 'The business address has to be confirmed before it can be applied.' }], preserved: [], notWritten: [] } };
          }
          return { source: { provider: 'rank_math' }, plan: { status: 'ready', changes: [{ field: 'address', label: 'Business address', before: '', after: WIRE, beforeLabel: '', afterLabel: '12 MG Road, Ahmedabad, Gujarat, 380009, IN' }], blocked: [], preserved: [], notWritten: [] } };
        },
      }),
      evidence: async () => ({ collectSchemaEvidence: async () => ({}), loadAddressSources: async () => ({}) }),
      validateAddress: async (a) => {
        if (!a.streetAddress || a.streetAddress.length < 4) throw Object.assign(new Error('Street address is too short'), { field: 'streetAddress' });
        return { fields: a };
      },
      changeService: async () => ({
        async propose(args) { calls.proposals.push(args); return { change: { _id: new mongoose.Types.ObjectId(), status: 'proposed', expiresAt: null }, created: true }; },
      }),
    },
  };
}
const ctx = { projectId: PROJECT, runId: null };

describe('organization_fix_preview / propose_organization_schema', () => {
  test('no confirmed address: blocked, with the audit\'s finding and the reason; nothing proposed', async () => {
    const { d } = deps();
    const [preview] = createOrganizationTools(d);
    const out = await preview.handler(ctx, {});
    assert.equal(out.status, 'blocked');
    assert.match(out.found, /missing recommended fields: address/);
    assert.match(out.blocked, /^address: The business address has to be confirmed/);
    assert.equal(out.scope, 'site');
  });

  test('the owner\'s address in the chat: previewed with it (nothing saved), then ONE site-wide proposal carrying it for approval', async () => {
    const { d, calls } = deps();
    const [preview, propose] = createOrganizationTools(d);
    const p = await preview.handler(ctx, { address: ADDRESS });
    assert.equal(p.status, 'ready');
    assert.match(p.changes, /Business address: "\(empty\)" → "12 MG Road, Ahmedabad/);
    const out = await propose.handler(ctx, { address: ADDRESS, reason: 'Adds the missing business address to the Organization schema.' });
    assert.equal(out.scope, 'site');
    assert.equal(calls.proposals.length, 1);
    const args = calls.proposals[0];
    assert.equal(args.tool, 'organization_schema');
    assert.deepEqual(args.target, { scope: 'site' });
    assert.deepEqual(args.after, { values: { address: WIRE }, labels: { address: '12 MG Road, Ahmedabad, Gujarat, 380009, IN' }, confirmAddress: ADDRESS });
    assert.ok(calls.previews.every((c) => !c.task.isNew && c.task.issueKey === 'organization_schema'));
  });

  test('propose refuses when the plan is not ready, with the plan\'s own reason', async () => {
    const { d, calls } = deps();
    const [, propose] = createOrganizationTools(d);
    await assert.rejects(propose.handler(ctx, { reason: 'Adds the missing business address.' }), /has to be confirmed/);
    assert.equal(calls.proposals.length, 0);
  });

  test('an unusable address is refused with the field, before anything is planned', async () => {
    const { d, calls } = deps();
    await assert.rejects(previewOrganizationFix(ctx, { address: { streetAddress: 'x', addressLocality: 'Ahmedabad' } }, d), (e) => e.code === 'INVALID_INPUT' && /too short/.test(e.message));
    assert.equal(calls.previews.length, 0);
  });

  test('no open finding / WordPress not connected: honest statuses, never a proposal', async () => {
    assert.equal((await previewOrganizationFix(ctx, {}, deps({ findings: [] }).d)).status, 'no_findings');
    const nc = await previewOrganizationFix(ctx, {}, deps({ engineError: Object.assign(new Error('x'), { code: 'NOT_CONNECTED' }) }).d);
    assert.equal(nc.status, 'not_connected');
  });
});

describe('routing', () => {
  test('the On-Page "Fix with AI" request for Organization Schema Recommendations gets the organization tools, site-wide, one change', () => {
    const text = 'Please help me fix this On-Page issue on my site: "Organization Schema Recommendations". This is one site-wide fix: check all of these pages together, then propose it once for every page. Show me what will change before anything changes.';
    const c = classifyTask({ kind: 'custom', text });
    assert.equal(c.focus, 'organization');
    assert.equal(c.writes, true);
    const plan = costPlan({ kind: 'custom', text });
    assert.deepEqual([...plan.tools], ['read_issues', 'organization_fix_preview', 'propose_organization_schema']);
    assert.equal(plan.oneItem, false);
  });

  test('the audit issue maps to a site-wide capability (so On-Page shows "Fix with AI")', () => {
    const cap = capabilityForIssue('organization_schema');
    assert.equal(cap.key, 'organization_schema');
    assert.equal(cap.scope, 'site');
  });
});

// ── 2026-12-14: Person -> Company is asked, never assumed; a theme entity gets manual steps ──
function personDeps({ theme = false } = {}) {
  const calls = { inputs: [], proposals: [] };
  const live = theme
    ? { status: 'incomplete', seoPluginPerson: 'rank_math', organizations: [{ id: `${SITE}/#organization`, types: ['ProfessionalService'], sources: ['other'], missing: ['address'] }], persons: [{ id: `${SITE}/#person`, types: ['Person', 'Organization'], source: 'rank_math' }] }
    : { status: 'missing', seoPluginPerson: 'rank_math', organizations: [], persons: [{ id: `${SITE}/#person`, types: ['Person', 'Organization'], source: 'rank_math' }] };
  const base = deps();
  return {
    calls,
    d: {
      ...base.d,
      findings: async () => [{ page_url: `${SITE}/`, issue_message: 'No Organization schema (Rank Math is set to Person)' }, { page_url: `${SITE}/team`, issue_message: 'x' }],
      engine: async () => ({
        async getOrganizationFixPreview(_task, _o, input) {
          calls.inputs.push(input);
          if (theme) return { source: { provider: 'rank_math' }, liveEntities: live, plan: { status: 'unsupported', code: 'ORGANIZATION_SOURCE_OTHER', message: 'Your site does publish an Organization entity, printed by your theme or a code snippet, not by Rank Math.', changes: [], blocked: [], preserved: [], notWritten: [], manual: ['Find that JSON-LD block.', 'Add an "address" to it.'] } };
          if (!input.guided.company) return { source: { provider: 'rank_math' }, liveEntities: live, plan: { status: 'blocked', code: 'COMPANY_CONFIRMATION_REQUIRED', message: 'Should this site represent a company instead?', changes: [], blocked: [{ field: 'kind', code: 'COMPANY_CONFIRMATION_REQUIRED', message: 'Should this site represent a company instead?' }], preserved: [], notWritten: [], manual: [] } };
          return { source: { provider: 'rank_math' }, liveEntities: live, plan: { status: 'ready', changes: [
            { field: 'kind', label: 'Site represents', before: 'person', after: 'company', beforeLabel: 'Person', afterLabel: 'Company' },
            { field: 'localSeo', label: 'Rank Math Local SEO module', before: 'off', after: 'on', beforeLabel: 'Off', afterLabel: 'On' },
            { field: 'address', label: 'Business address', before: '', after: WIRE, beforeLabel: '', afterLabel: '12 MG Road, Ahmedabad' },
          ], blocked: [], preserved: [], notWritten: [], manual: [] } };
        },
      }),
      changeService: async () => ({ async propose(args) { calls.proposals.push(args); return { change: { _id: new mongoose.Types.ObjectId(), status: 'proposed', expiresAt: null }, created: true }; } }),
    },
  };
}

describe('organization tools: Rank Math set to Person', () => {
  test('first look: asks for the company confirmation and the address; shows what the site really publishes', async () => {
    const { d, calls } = personDeps();
    const [preview] = createOrganizationTools(d);
    const out = await preview.handler(ctx, {});
    assert.equal(out.status, 'blocked');
    assert.equal(out.needs, 'company_confirmation, business_address');
    assert.match(out.on_site, /Person .*#person printed by Rank Math/);
    assert.deepEqual(calls.inputs[0].guided, { company: false, address: null });
  });

  test('the owner said yes + typed the address: ONE proposal (Company, Local SEO, address), marked as an identity change, verifying /team too', async () => {
    const { d, calls } = personDeps();
    const [, propose] = createOrganizationTools(d);
    await propose.handler(ctx, { confirm_company: true, address: ADDRESS, reason: 'Makes the site a company with its business address.' });
    assert.deepEqual(calls.inputs.at(-1).guided, { company: true, address: ADDRESS });
    const after = calls.proposals[0].after;
    assert.deepEqual(after.values, { kind: 'company', localSeo: 'on', address: WIRE });
    assert.equal(after.identityChange, true);
    assert.deepEqual(after.pages, [`${SITE}/team`]);
    assert.deepEqual(after.confirmAddress, ADDRESS);
  });

  test('confirm_company is only a real boolean true: a string never switches the site', async () => {
    const { d, calls } = personDeps();
    const [preview] = createOrganizationTools(d);
    await preview.handler(ctx, { confirm_company: 'yes' });
    assert.equal(calls.inputs[0].guided.company, false);
  });

  test('the entity comes from the theme: unsupported with numbered manual steps; propose refuses', async () => {
    const { d, calls } = personDeps({ theme: true });
    const [preview, propose] = createOrganizationTools(d);
    const out = await preview.handler(ctx, { confirm_company: true });
    assert.equal(out.status, 'unsupported');
    assert.match(out.manual_steps, /^1\. Find that JSON-LD block\.\n2\. Add an "address"/);
    assert.match(out.on_site, /ProfessionalService .* printed by your theme or a code snippet/);
    await assert.rejects(propose.handler(ctx, { confirm_company: true, reason: 'Adds the business address to the site.' }), /theme or a code snippet/);
    assert.equal(calls.proposals.length, 0);
  });
});
