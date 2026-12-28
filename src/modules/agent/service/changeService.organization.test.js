import '../../../testing/testDbGuard.js'; // refuses odito_dev / remote MongoDB in tests (must stay first)
import { describe, test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import dotenv from 'dotenv';
import mongoose from 'mongoose';

import AgentChange from '../model/AgentChange.js';
import { createChangeService } from './changeService.js';
import { createOrganizationSchemaWriter, checkOrganizationOnPage } from '../tools/writers/organizationSchemaWriter.js';
import { addressToWire } from '../../schema-evidence/organization/organizationAddress.js';
import { WordPressConnectionError } from '../../external_integration/service/wordPressService.js';

// The site-wide Organization schema change through the REAL change service and writer; the Bridge and the home page are fakes.
dotenv.config();
const DB_NAME = `odito_agentorg_test_${crypto.randomBytes(4).toString('hex')}`;
let mongoAvailable = false;
before(async () => {
  try {
    await mongoose.connect(process.env.MONGO_URI || 'mongodb://127.0.0.1:27017', { dbName: DB_NAME, serverSelectionTimeoutMS: 1500 });
    await AgentChange.syncIndexes();
    mongoAvailable = true;
  } catch { /* skipped */ }
});
after(async () => {
  if (mongoAvailable) { await Promise.all(Object.values(mongoose.models).map((m) => m.init().catch(() => {}))); await mongoose.connection.dropDatabase().catch(() => {}); }
  await mongoose.disconnect().catch(() => {});
});

const PROJECT = new mongoose.Types.ObjectId();
const USER = new mongoose.Types.ObjectId();
const SITE = 'https://naxonify.com';
const ADDRESS = { streetAddress: '12 MG Road', addressLocality: 'Ahmedabad', addressRegion: 'Gujarat', postalCode: '380009', addressCountry: 'IN' };
const WIRE = addressToWire(ADDRESS);

const homeHtml = (org) => `<html><head><script type="application/ld+json" class="rank-math-schema">${JSON.stringify({ '@context': 'https://schema.org', '@graph': [{ '@type': org.type || 'Organization', '@id': `${SITE}/#organization`, name: org.name, ...(org.address ? { address: { '@type': 'PostalAddress', ...org.address } } : {}) }] })}</script></head><body></body></html>`;

/**
 * What the audit's detection (python organization_entities, through /api/organization-entities) answers for one page, built
 * from what the fake site prints: Rank Math's entity (none while it is a Person) plus any theme entity (themeOrg).
 */
function fakeDetection(url, org, themeOrg = null) {
  const organizations = [];
  if (org.kind !== 'person') {
    organizations.push({ id: `${SITE}/#organization`, types: [org.type || 'Organization'], source: 'rank_math', sources: ['rank_math'],
      values: { name: org.name || null, url: `${SITE}/`, logo: org.logo || null, address: org.address || null },
      missing_required: [], missing_recommended: org.address ? [] : ['address'] });
  }
  if (themeOrg) organizations.push({ id: `${SITE}/#theme-org`, types: ['Organization'], source: 'other', sources: ['other'], values: { name: themeOrg.name }, missing_required: [], missing_recommended: ['address'] });
  return { url, ok: true, status: organizations.length ? 'incomplete' : 'missing', organizations, persons: org.kind === 'person' ? [{ id: `${SITE}/#person`, types: ['Person', 'Organization'], source: 'rank_math' }] : [] };
}

let bridge; let saved; let svc; let pageOrg; let themeOrg; let bridgeVersion; let detected;
beforeEach(async () => {
  if (mongoAvailable) await AgentChange.deleteMany({});
  saved = [];
  bridge = {
    org: { kind: 'company', localSeo: 'on', name: 'Naxonify', logo: '', type: 'Organization', address: null },
    puts: [], failOn: null,
    async getSiteSchema() { return { organization: { ...this.org } }; },
    async updateSiteSchemaField(_c, entity, field, value, op, { expected }) {
      this.puts.push({ entity, field, value, op, expected });
      if (this.failOn === field) throw new WordPressConnectionError('WRITE_REFUSED', 'Rank Math refused this value.', 422);
      const now = field === 'address' ? addressToWire(this.org.address) : String(this.org[field] ?? '');
      if (expected !== undefined && now !== expected) throw new WordPressConnectionError('CONFLICT', 'changed', 409);
      this.org[field] = field === 'address' ? (op === 'clear' ? null : JSON.parse(value)) : (op === 'clear' ? '' : value);
      return { organization: this.org };
    },
  };
  pageOrg = null; // what the public home page shows; null = whatever the fake settings hold
  themeOrg = null; // a second Organization printed by a theme / snippet
  bridgeVersion = '1.12.0';
  detected = [];
  const writer = createOrganizationSchemaWriter({
    bridge,
    fetchHtml: async () => ({ status: 200, html: homeHtml(pageOrg || bridge.org) }),
    detect: async (urls) => { detected.push(urls); return urls.map((u) => fakeDetection(u, pageOrg ? { ...bridge.org, ...pageOrg } : bridge.org, themeOrg)); },
    saveAddress: async (rec) => { saved.push(rec); return { changed: true }; },
  });
  svc = createChangeService({
    writers: { organization_schema: writer },
    siteContext: async (projectId) => ({ projectId: String(projectId), connection: { site_url: SITE }, bridge: { installed: true, version: bridgeVersion } }),
    holder: 'test', log: { info() {}, warn() {} },
  });
});

const propose = (after) => svc.propose({ projectId: PROJECT, tool: 'organization_schema', target: { scope: 'site' }, after, reason: 'Adds the missing business address to the Organization schema.', proposedBy: { kind: 'test' } });

describe('organization_schema: one site-wide change', () => {
  test('propose stores every setting as read, with the planned change on top; nothing written or saved before approval', async (t) => {
    if (!mongoAvailable) return t.skip('no local MongoDB');
    const { change } = await propose({ values: { address: WIRE }, labels: { address: '12 MG Road, Ahmedabad' }, confirmAddress: ADDRESS });
    assert.equal(change.target.type, 'site');
    assert.equal(change.target.field, 'organization_schema');
    assert.deepEqual(change.before.values, { kind: 'company', localSeo: 'on', name: 'Naxonify', logo: '', type: 'Organization', address: '' });
    assert.deepEqual(change.after.values, { kind: 'company', localSeo: 'on', name: 'Naxonify', logo: '', type: 'Organization', address: WIRE });
    assert.equal(bridge.puts.length, 0);
    assert.equal(saved.length, 0, 'the typed address is not saved at propose');
  });

  test('approve -> only the changed field is written, compare-and-set; the address is saved as confirmed; verified on the home page', async (t) => {
    if (!mongoAvailable) return t.skip('no local MongoDB');
    const { change } = await propose({ values: { address: WIRE }, confirmAddress: ADDRESS });
    await svc.approve({ projectId: PROJECT, changeId: change._id, userId: USER });
    const done = await svc.execute({ projectId: PROJECT, changeId: change._id, userId: USER });
    assert.deepEqual(bridge.puts.map((p) => [p.field, p.expected]), [['address', '']]);
    assert.equal(saved.length, 1);
    assert.deepEqual(saved[0].fields, ADDRESS);
    assert.equal(done.status, 'verified', JSON.stringify(done.verification));
  });

  test('the home page does not show it -> put back at once (AUTO_ROLLBACK), with the reason kept', async (t) => {
    if (!mongoAvailable) return t.skip('no local MongoDB');
    pageOrg = { address: null }; // e.g. a page cache still serves the old schema
    const { change } = await propose({ values: { address: WIRE } });
    await svc.approve({ projectId: PROJECT, changeId: change._id, userId: USER });
    const done = await svc.execute({ projectId: PROJECT, changeId: change._id, userId: USER });
    assert.equal(done.status, 'rolled_back');
    assert.equal(done.history.at(-1).code, 'AUTO_ROLLBACK');
    assert.equal(bridge.org.address, null, 'the address was cleared again');
    assert.match(done.verification.live.reasons.join(' '), /address streetAddress, addressLocality, postalCode not shown/);
  });

  test('two fields, the second refused -> the first is put back, nothing left half-done', async (t) => {
    if (!mongoAvailable) return t.skip('no local MongoDB');
    bridge.failOn = 'address';
    const { change } = await propose({ values: { type: 'ProfessionalService', address: WIRE } });
    await svc.approve({ projectId: PROJECT, changeId: change._id, userId: USER });
    const done = await svc.execute({ projectId: PROJECT, changeId: change._id, userId: USER });
    assert.equal(done.status, 'failed');
    assert.equal(bridge.org.type, 'Organization', 'the type written first was restored');
    assert.deepEqual(bridge.puts.map((p) => [p.field, p.value]), [['type', 'ProfessionalService'], ['address', WIRE], ['type', 'Organization']]);
  });

  test('a setting changed in WordPress after the proposal -> nothing is written', async (t) => {
    if (!mongoAvailable) return t.skip('no local MongoDB');
    const { change } = await propose({ values: { address: WIRE } });
    await svc.approve({ projectId: PROJECT, changeId: change._id, userId: USER });
    bridge.org.name = 'Naxonify Pvt Ltd';
    const done = await svc.execute({ projectId: PROJECT, changeId: change._id, userId: USER });
    assert.equal(done.status, 'failed');
    assert.equal(done.error?.code, 'LIVE_VALUE_CHANGED');
    assert.equal(bridge.puts.length, 0);
  });

  test('undo puts the earlier settings back (address cleared)', async (t) => {
    if (!mongoAvailable) return t.skip('no local MongoDB');
    const { change } = await propose({ values: { address: WIRE } });
    await svc.approve({ projectId: PROJECT, changeId: change._id, userId: USER });
    await svc.execute({ projectId: PROJECT, changeId: change._id, userId: USER });
    const undone = await svc.undo({ projectId: PROJECT, changeId: change._id, userId: USER });
    assert.equal(undone.status, 'rolled_back');
    assert.equal(bridge.org.address, null);
    assert.deepEqual(bridge.puts.at(-1), { entity: 'organization', field: 'address', value: '', op: 'clear', expected: WIRE });
  });

  test('bad values are refused at propose', async (t) => {
    if (!mongoAvailable) return t.skip('no local MongoDB');
    await assert.rejects(propose({ values: { kind: 'organisation' } }), /company or a person/);
    await assert.rejects(propose({ values: { localSeo: 'yes' } }), /on or off/);
  });

  test('bad values are refused at propose (details)', async (t) => {
    if (!mongoAvailable) return t.skip('no local MongoDB');
    await assert.rejects(propose({ values: { logo: 'javascript:alert(1)' } }), /logo must be an http/);
    await assert.rejects(propose({ values: { type: 'Local Business!' } }), /schema.org type/);
    await assert.rejects(propose({ values: { address: addressToWire({ streetAddress: 'x', addressLocality: 'Ahmedabad' }) } }), /Street address is too short/);
  });
});

describe('organization_schema: Person -> Company (guided fix)', () => {
  const PERSON = { kind: 'person', localSeo: 'off', name: 'Naxonify', logo: '', type: '', address: null };
  const guided = () => propose({ values: { kind: 'company', localSeo: 'on', address: WIRE }, labels: { kind: 'Company', localSeo: 'On' }, confirmAddress: ADDRESS, identityChange: true, pages: [`${SITE}/team`] });

  test('Company, Local SEO on, then the address; verified on the home page and /team (exactly one Organization each); logged', async (t) => {
    if (!mongoAvailable) return t.skip('no local MongoDB');
    bridge.org = { ...PERSON };
    const { change } = await guided();
    assert.equal(change.after.identityChange, true);
    await svc.approve({ projectId: PROJECT, changeId: change._id, userId: USER });
    const done = await svc.execute({ projectId: PROJECT, changeId: change._id, userId: USER });
    assert.equal(done.status, 'verified', JSON.stringify(done.verification));
    assert.deepEqual(bridge.puts.map((p) => [p.field, p.value, p.expected]), [['kind', 'company', 'person'], ['localSeo', 'on', 'off'], ['address', WIRE, '']]);
    assert.deepEqual(detected.at(-1), [`${SITE}/`, `${SITE}/team`]);
    assert.deepEqual(saved.map((r) => r.fields), [ADDRESS]);
    assert.equal(done.history.at(-1).status, 'verified', 'the change log records it');
    assert.ok(done.history.some((h) => h.status === 'approved'));
  });

  test('a theme also prints an Organization -> two entities, every setting put back in reverse order (AUTO_ROLLBACK)', async (t) => {
    if (!mongoAvailable) return t.skip('no local MongoDB');
    bridge.org = { ...PERSON };
    themeOrg = { name: 'Naxonify' };
    const { change } = await guided();
    await svc.approve({ projectId: PROJECT, changeId: change._id, userId: USER });
    const done = await svc.execute({ projectId: PROJECT, changeId: change._id, userId: USER });
    assert.equal(done.status, 'rolled_back');
    assert.equal(done.history.at(-1).code, 'AUTO_ROLLBACK');
    assert.match(done.verification.live.reasons.join(' '), /shows 2 Organization entities.*there must be exactly one/);
    assert.deepEqual(bridge.puts.slice(3).map((p) => [p.field, p.value]), [['address', ''], ['localSeo', 'off'], ['kind', 'person']]);
    assert.deepEqual({ kind: bridge.org.kind, localSeo: bridge.org.localSeo, address: bridge.org.address }, { kind: 'person', localSeo: 'off', address: null });
  });

  test('a Bridge older than 1.12.0 cannot take the switch: refused before anything is written', async (t) => {
    if (!mongoAvailable) return t.skip('no local MongoDB');
    bridge.org = { ...PERSON };
    bridgeVersion = '1.11.0';
    await assert.rejects(guided(), (e) => e.code === 'BRIDGE_REQUIRED' && e.details?.required === '1.12.0' && /current Odito plugin/.test(e.message));
    assert.equal(bridge.puts.length, 0);
  });
});

describe('checkOrganizationOnPage', () => {
  test('finds Rank Math\'s #organization node in the graph and checks each written field', () => {
    const html = homeHtml({ name: 'Naxonify', type: 'ProfessionalService', address: ADDRESS });
    assert.equal(checkOrganizationOnPage(html, { name: 'Naxonify', type: 'ProfessionalService', address: WIRE }, ['name', 'type', 'address']).ok, true);
    const off = checkOrganizationOnPage(html, { type: 'LocalBusiness' }, ['type']);
    assert.equal(off.ok, false);
    assert.match(off.reasons[0], /expected LocalBusiness/);
    assert.equal(checkOrganizationOnPage('<html></html>', { name: 'x' }, ['name']).state, 'missing');
  });
});
