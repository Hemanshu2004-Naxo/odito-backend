import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  LEAD_CAPTURE_SLUG, buildLeadCapturePackage, checkLeadCaptureArtifactFresh, assertLeadCaptureVersionConsistency,
  getLeadCaptureSourceDir, leadCaptureZipVersion, resolveLeadCaptureDownload,
} from './leadCapturePackage.js';
import { readZipEntries } from './seoBridgePackage.js';
import { parsePluginHeaderVersion } from './seoBridgeVersion.js';

const sourceVersion = parsePluginHeaderVersion(fs.readFileSync(path.join(getLeadCaptureSourceDir(), 'odito.php'), 'utf8'));
const dirs = [];
const tempDir = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'odito-lead-')); dirs.push(d); return d; };
afterEach(() => { delete process.env.ODITO_LEAD_CAPTURE_SOURCE_DIR; dirs.splice(0).forEach((d) => fs.rmSync(d, { recursive: true, force: true })); });

function fakeSource({ header = '9.9.9', constant = '9.9.9', stable = '9.9.9' } = {}) {
  const dir = tempDir();
  fs.writeFileSync(path.join(dir, 'odito.php'), `<?php\n/**\n * Plugin Name: Odito\n * Version: ${header}\n */\ndefine( 'ODITO_VERSION', '${constant}' );\n`);
  fs.writeFileSync(path.join(dir, 'readme.txt'), `=== Odito ===\nStable tag: ${stable}\n`);
  return dir;
}

test('the packaged ZIP in storage/plugin is not stale relative to the source', async () => {
  const r = await checkLeadCaptureArtifactFresh();
  assert.ok(r.ok, `${r.reason} (source ${r.sourceVersion}, artifact ${r.artifactVersion}). Run: npm run package:lead-capture-plugin`);
});

test('the download is the current source version, installable, without developer files', async () => {
  const d = await resolveLeadCaptureDownload();
  assert.equal(d.kind, 'fresh');
  assert.equal(d.version, sourceVersion);
  assert.equal(leadCaptureZipVersion(d.buffer), sourceVersion);
  const names = readZipEntries(d.buffer).map((e) => e.name);
  assert.deepEqual([...new Set(names.map((n) => n.split('/')[0]))], [LEAD_CAPTURE_SLUG]);
  for (const f of ['odito.php', 'uninstall.php', 'includes/class-odito-issues.php', 'admin/views/issues.php']) assert.ok(names.includes(`${LEAD_CAPTURE_SLUG}/${f}`), f);
  assert.ok(!names.some((n) => n.includes('DIVI_HOOK') || n.includes('\\')));
});

test('a changed source makes an older artifact stale', async () => {
  const dir = fakeSource();
  process.env.ODITO_LEAD_CAPTURE_SOURCE_DIR = dir;
  const zip = path.join(tempDir(), 'a.zip');
  fs.writeFileSync(zip, (await buildLeadCapturePackage()).buffer);
  assert.equal((await checkLeadCaptureArtifactFresh(zip)).ok, true);
  fs.appendFileSync(path.join(dir, 'odito.php'), '// changed\n');
  assert.equal((await checkLeadCaptureArtifactFresh(zip)).ok, false);
  assert.equal((await checkLeadCaptureArtifactFresh(`${zip}.none`)).reason, 'artifact is missing');
});

test('refuses to package when the header, the constant and the Stable tag disagree', () => {
  assert.equal(assertLeadCaptureVersionConsistency(fakeSource()), '9.9.9');
  assert.throws(() => assertLeadCaptureVersionConsistency(fakeSource({ constant: '9.9.8' })), /ODITO_VERSION/);
  assert.throws(() => assertLeadCaptureVersionConsistency(fakeSource({ stable: '9.9.8' })), /Stable tag/);
});
