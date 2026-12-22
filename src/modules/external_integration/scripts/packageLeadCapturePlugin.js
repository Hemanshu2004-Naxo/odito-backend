import { writeLeadCaptureArtifact, checkLeadCaptureArtifactFresh } from '../service/leadCapturePackage.js';

/**
 * Packages the Odito Lead Capture plugin (source: odito-wordpress-plugin/) into storage/plugin/odito-lead-capture.zip.
 *
 *   npm run package:lead-capture-plugin             build + write the artifact
 *   npm run package:lead-capture-plugin -- --check  exit 1 if the artifact is stale
 */
async function main() {
  if (process.argv.includes('--check')) {
    const r = await checkLeadCaptureArtifactFresh();
    if (r.ok) { console.log(`Artifact is current (version ${r.artifactVersion}).`); return; }
    console.error(`Artifact is STALE: ${r.reason} (source ${r.sourceVersion}, artifact ${r.artifactVersion ?? 'n/a'}). Run: npm run package:lead-capture-plugin`);
    process.exitCode = 1;
    return;
  }
  const r = await writeLeadCaptureArtifact();
  console.log(`Packaged ${r.sourceDir} -> ${r.artifactPath}\n  version: ${r.version}\n  files:   ${r.files.length}`);
}

main().catch((error) => {
  console.error('Failed to package the Odito Lead Capture plugin:', error.message);
  process.exitCode = 1;
});
