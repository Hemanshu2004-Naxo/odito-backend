import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkDetectedPage } from './organizationSchemaWriter.js';

// Verification when a theme / header snippet prints the SAME entity as Rank Math (@id <home>/#organization), as on naxonify.com.
const ADDRESS = JSON.stringify({ streetAddress: '12 MG Road', addressLocality: 'Ahmedabad', postalCode: '380009', addressCountry: 'IN' });
const shown = { streetAddress: '12 MG Road', addressLocality: 'Ahmedabad', postalCode: '380009', addressCountry: 'IN' };
const org = (over) => ({ id: 'https://naxonify.com/#organization', types: ['Organization'], source: 'rank_math', sources: ['rank_math'], values: { address: shown }, ...over });
const page = (url, organizations) => ({ url, ok: true, organizations });

test('home: Rank Math + the snippet under one @id with the address -> verified', () => {
  const r = checkDetectedPage(page('https://naxonify.com/', [org({ sources: ['other', 'rank_math'] })]), { address: ADDRESS }, ['address']);
  assert.deepEqual(r, { ok: true, reasons: [] });
});

test('another page where only the snippet prints its copy (same @id, no address) -> fine: one entity, Google reads the home page', () => {
  const r = checkDetectedPage(page('https://naxonify.com/team', [org({ source: 'other', sources: ['other'], values: {} })]), { address: ADDRESS }, ['address'], { home: false });
  assert.deepEqual(r, { ok: true, reasons: [] });
});

test('a snippet entity under another @id is still a second source -> not verified', () => {
  const r = checkDetectedPage(page('https://naxonify.com/', [org({ id: 'https://naxonify.com/#brand', source: 'other', sources: ['other'] })]), { address: ADDRESS }, ['address']);
  assert.equal(r.ok, false);
  assert.match(r.reasons.join(' '), /also printed by your theme or a code snippet/);
});

test('home where Rank Math does not print the entity -> not verified (the address it wrote cannot be shown)', () => {
  const r = checkDetectedPage(page('https://naxonify.com/', [org({ source: 'other', sources: ['other'], values: {} })]), { address: ADDRESS }, ['address']);
  assert.equal(r.ok, false);
  assert.match(r.reasons.join(' '), /Rank Math does not print the Organization entity here/);
});
