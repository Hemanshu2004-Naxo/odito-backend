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
import { parsePluginHeaderVersion, getSeoBridgeSourceDir } from './seoBridgeVersion.js';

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
  for (const f of ['odito.php', 'uninstall.php', 'includes/class-odito-issues.php', 'admin/views/issues.php', 'includes/class-odito-seo-engine.php', 'includes/seo/class-rest-controller.php', 'includes/seo/Providers/RankMathProvider.php']) assert.ok(names.includes(`${LEAD_CAPTURE_SLUG}/${f}`), f);
  assert.ok(!names.some((n) => n.includes('DIVI_HOOK') || n.includes('/tests/') || n.includes('\\')));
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

// ── The SEO Bridge code merged into the plugin (2.0.0) ──────────────────────────────────────────

const phpFiles = (dir) => fs.readdirSync(dir, { recursive: true }).map((f) => String(f).replaceAll('\\', '/')).filter((f) => f.endsWith('.php')).sort();
const seoDir = path.join(getLeadCaptureSourceDir(), 'includes/seo');
const bridgeDir = path.join(getSeoBridgeSourceDir(), 'includes');

test('includes/seo is the same code as the separate SEO Bridge plugin, while both are supported', () => {
  assert.deepEqual(phpFiles(seoDir), phpFiles(bridgeDir));
  for (const f of phpFiles(bridgeDir)) {
    const expected = fs.readFileSync(path.join(bridgeDir, f), 'utf8').replaceAll('\r\n', '\n')
      .replaceAll('ODITO_SEO_BRIDGE_VERSION', 'ODITO_SEO_ENGINE_VERSION').replaceAll("'odito-seo-bridge'", "'odito-lead-capture'");
    assert.ok(fs.readFileSync(path.join(seoDir, f), 'utf8').replaceAll('\r\n', '\n') === expected, `${f} differs: make the same change in odito-seo-bridge/includes and odito-wordpress-plugin/includes/seo`);
  }
});

test('the merged code reports the Bridge version it was copied from, and the loader loads every file', () => {
  const main = fs.readFileSync(path.join(getLeadCaptureSourceDir(), 'odito.php'), 'utf8');
  const bridge = parsePluginHeaderVersion(fs.readFileSync(path.join(getSeoBridgeSourceDir(), 'odito-seo-bridge.php'), 'utf8'));
  assert.equal(main.match(/define\( 'ODITO_SEO_ENGINE_VERSION', '([^']+)' \)/)?.[1], bridge);
  assert.ok(!main.includes("define( 'ODITO_SEO_BRIDGE_VERSION'"), 'both plugins can be active: the constants must not clash');
  const loader = fs.readFileSync(path.join(getLeadCaptureSourceDir(), 'includes/class-odito-seo-engine.php'), 'utf8');
  const listed = [...loader.match(/const FILES = array\(([\s\S]*?)\);/)[1].matchAll(/'([^']+)'/g)].map((m) => m[1]);
  assert.deepEqual(listed.sort(), phpFiles(seoDir));
});
