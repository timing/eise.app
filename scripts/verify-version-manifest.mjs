#!/usr/bin/env node
// Fails the build when dist/version.json does not describe dist.
//
// Why this exists: the Electron updater downloads every file in the manifest
// and aborts the whole update if one sha256 disagrees. That strictness is
// right - the HTML references hashed chunk names, so a half-applied update is
// a broken app - but it means a manifest written too early is not a cosmetic
// mistake, it silently ends auto-updating for every install until someone
// notices. That happened on 2026-11-06, when generate-markdown-routes.mjs was
// added to `postgenerate` AFTER generate-version-json.js and injected a
// 60-byte <link rel="alternate"> into 14 pages. Every desktop install stopped
// updating for six weeks, with nothing in any log a user could see.
//
// So: generate the manifest last, and prove it here.
//
// Usage:
//   node scripts/verify-version-manifest.mjs [dist]
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { hashDist } from './lib/dist-manifest.mjs';

const outputDir = join(process.cwd(), process.argv[2] || 'dist');

let manifest;
try {
	manifest = JSON.parse(await readFile(join(outputDir, 'version.json'), 'utf8'));
} catch (err) {
	console.error(`verify-version-manifest: cannot read ${outputDir}/version.json - ${err.message}`);
	process.exit(1);
}

const actual = await hashDist(outputDir);
const listed = manifest.files || {};

const mismatched = [];
const missingFromDist = [];
for (const [path, hash] of Object.entries(listed)) {
	if (!(path in actual)) missingFromDist.push(path);
	else if (actual[path] !== hash) mismatched.push(path);
}
const missingFromManifest = Object.keys(actual).filter(p => !(p in listed));

const problems = mismatched.length + missingFromDist.length + missingFromManifest.length;
if (problems === 0) {
	console.log(`version.json verified: ${Object.keys(listed).length} files match dist exactly`);
	process.exit(0);
}

console.error(`\nverify-version-manifest: dist/version.json does not describe dist (${problems} problems)\n`);

const list = (label, items, hint) => {
	if (!items.length) return;
	console.error(`${label} (${items.length}):`);
	for (const p of items.slice(0, 20)) console.error(`  ${p}`);
	if (items.length > 20) console.error(`  ...and ${items.length - 20} more`);
	console.error(`  ${hint}\n`);
};

list('Content changed after the manifest was written', mismatched,
	'A postgenerate step runs after generate-version-json.js and rewrites these. Move generate-version-json.js to the end.');
list('Listed in the manifest but missing from dist', missingFromDist,
	'A step deleted these after the manifest was written, or the manifest is stale.');
list('Present in dist but absent from the manifest', missingFromManifest,
	'These were created after the manifest was written, so desktop installs never receive them.');

console.error('The Electron updater aborts the entire update on any one of these, so this would');
console.error('silently stop auto-updating for every desktop install. Not shipping it.\n');
process.exit(1);
