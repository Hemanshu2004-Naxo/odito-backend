import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { zipPluginFolder, readZipEntries, sha256 } from './seoBridgePackage.js';
import { parsePluginHeaderVersion, parseReadmeStableTag } from './seoBridgeVersion.js';

/**
 * Builds the installable Odito Lead Capture ZIP from its source (odito-wordpress-plugin/ at the repo root), the same way
 * seoBridgePackage.js does for the SEO Bridge. The download is built from source on every request; the packaged file in
 * storage/plugin is only for a backend deployed without the plugin source, or to hand out by hand.
 */
const __dirname = path.dirname(fileURLToPath(import.meta.url));

export const LEAD_CAPTURE_SLUG = 'odito-lead-capture';
export const LEAD_CAPTURE_MAIN_FILE = 'odito.php';
export const LEAD_CAPTURE_ARTIFACT_PATH = path.resolve(__dirname, '../../../../storage/plugin', `${LEAD_CAPTURE_SLUG}.zip`);
const DEFAULT_SOURCE_DIR = path.resolve(__dirname, '../../../../../odito-wordpress-plugin');

export const getLeadCaptureSourceDir = () => (process.env.ODITO_LEAD_CAPTURE_SOURCE_DIR ? path.resolve(process.env.ODITO_LEAD_CAPTURE_SOURCE_DIR) : DEFAULT_SOURCE_DIR);

/** Developer notes in the source folder that are not part of the plugin. */
const exclude = (relative) => relative === 'DIVI_HOOK_VERIFICATION.md';

/** The version, or an error when the header, the ODITO_VERSION constant and readme.txt's Stable tag disagree. */
export function assertLeadCaptureVersionConsistency(sourceDir = getLeadCaptureSourceDir()) {
  const main = fs.readFileSync(path.join(sourceDir, LEAD_CAPTURE_MAIN_FILE), 'utf8');
  const version = parsePluginHeaderVersion(main);
  if (!version) throw new Error(`${LEAD_CAPTURE_MAIN_FILE} has no valid "Version: x.y.z" plugin header.`);
  const constant = main.match(/define\(\s*['"]ODITO_VERSION['"]\s*,\s*['"]([^'"]+)['"]\s*\)/)?.[1];
  if (constant !== version) throw new Error(`ODITO_VERSION (${constant ?? 'missing'}) does not match the plugin header Version (${version}).`);
  const stableTag = parseReadmeStableTag(fs.readFileSync(path.join(sourceDir, 'readme.txt'), 'utf8'));
  if (stableTag !== version) throw new Error(`readme.txt "Stable tag" (${stableTag ?? 'missing'}) does not match the plugin header Version (${version}).`);
  return version;
}

export async function buildLeadCapturePackage({ sourceDir = getLeadCaptureSourceDir() } = {}) {
  const version = assertLeadCaptureVersionConsistency(sourceDir);
  return { version, sourceDir, ...(await zipPluginFolder({ sourceDir, slug: LEAD_CAPTURE_SLUG, exclude })) };
}

/** The plugin header version inside a ZIP, read from the ZIP itself; null when it is not this plugin. */
export function leadCaptureZipVersion(buffer) {
  const main = readZipEntries(buffer).find((e) => e.name === `${LEAD_CAPTURE_SLUG}/${LEAD_CAPTURE_MAIN_FILE}`);
  return main ? parsePluginHeaderVersion(main.content.toString('utf8')) : null;
}

/** What GET /wordpress/plugin/download serves: built from source, else the packaged file, else null. */
export async function resolveLeadCaptureDownload() {
  const fileName = `${LEAD_CAPTURE_SLUG}.zip`;
  if (fs.existsSync(path.join(getLeadCaptureSourceDir(), LEAD_CAPTURE_MAIN_FILE))) {
    const { buffer, version } = await buildLeadCapturePackage();
    return { kind: 'fresh', buffer, version, fileName };
  }
  if (!fs.existsSync(LEAD_CAPTURE_ARTIFACT_PATH)) return null;
  const buffer = fs.readFileSync(LEAD_CAPTURE_ARTIFACT_PATH);
  const version = leadCaptureZipVersion(buffer);
  return version ? { kind: 'prebuilt', buffer, version, fileName } : null;
}

export async function writeLeadCaptureArtifact() {
  const pkg = await buildLeadCapturePackage();
  fs.mkdirSync(path.dirname(LEAD_CAPTURE_ARTIFACT_PATH), { recursive: true });
  fs.writeFileSync(LEAD_CAPTURE_ARTIFACT_PATH, pkg.buffer);
  return { ...pkg, artifactPath: LEAD_CAPTURE_ARTIFACT_PATH };
}

/** Compares a packaged ZIP with what the current source would build. @returns {{ ok, reason?, sourceVersion, artifactVersion }} */
export async function checkLeadCaptureArtifactFresh(artifactPath = LEAD_CAPTURE_ARTIFACT_PATH) {
  const pkg = await buildLeadCapturePackage();
  if (!fs.existsSync(artifactPath)) return { ok: false, reason: 'artifact is missing', sourceVersion: pkg.version, artifactVersion: null };
  const buffer = fs.readFileSync(artifactPath);
  const packaged = new Map(readZipEntries(buffer).filter((e) => !e.isDirectory).map((e) => [e.name, sha256(e.content)]));
  const result = { sourceVersion: pkg.version, artifactVersion: leadCaptureZipVersion(buffer) };
  const changed = pkg.files.find((f) => packaged.get(`${LEAD_CAPTURE_SLUG}/${f.path}`) !== f.sha256);
  if (changed) return { ok: false, reason: `${changed.path} is missing or differs from the source`, ...result };
  if (packaged.size !== pkg.files.length) return { ok: false, reason: 'artifact contains files the source no longer has', ...result };
  return { ok: true, ...result };
}
