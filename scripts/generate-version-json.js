// Writes dist/version.json: the manifest the Electron auto-updater downloads
// against. Must run LAST in `postgenerate`, after every step that touches dist.
//
// It has to be last because the updater verifies each file's sha256 against
// this manifest and aborts the entire update if one disagrees. Any step that
// rewrites a file afterwards therefore publishes a manifest describing bytes
// the server never serves, and the update fails forever rather than loudly:
// generate-markdown-routes.mjs injecting a 60-byte <link rel="alternate"> into
// every page did exactly that from 2026-11-06 until it was found six weeks
// later, with no install updating in between.
//
// scripts/verify-version-manifest.mjs re-checks the written manifest against
// dist and fails the build if this ordering is ever broken again.
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { hashDist } from './lib/dist-manifest.mjs';

const outputDir = join(process.cwd(), 'dist');
const files = await hashDist(outputDir);

// Cloudflare Pages exposes the deployed commit; the desktop About panel shows it
// next to the release date so a running install can be tied back to a build.
const commit = (process.env.CF_PAGES_COMMIT_SHA || process.env.GITHUB_SHA || '').slice(0, 7) || null;

const manifest = {
  version: new Date().toISOString(),
  commit,
  files
};

const outPath = join(outputDir, 'version.json');
await writeFile(outPath, JSON.stringify(manifest, null, 2));
console.log(`version.json written with ${Object.keys(files).length} files (commit ${commit || 'unknown'})`);
