// What belongs in dist/version.json, shared by the script that writes it and
// the one that checks it. One definition, so the two can never drift.
//
// version.json is the Electron updater's contract: it downloads every file
// listed here from eise.app and refuses the whole update if a single hash
// disagrees, which is correct (the HTML references hashed chunk names, so a
// half-applied update is a broken app) and unforgiving.

import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative, posix } from 'node:path';

export const IGNORE = new Set(['.DS_Store', 'Thumbs.db']);

// Cloudflare Pages consumes these at deploy time and never serves them (they
// 404 on eise.app). Listing them makes the updater try to download them, fail,
// and abort every update.
export const CF_ONLY = new Set(['_headers', '_redirects', '_routes.json']);

// The manifest cannot contain its own hash: it is written after the walk, so
// any entry for it describes the previous build's copy. Harmless on a fresh
// CI dist, a landmine for a local rebuild over an existing one - which is
// exactly how `electron:build` runs.
export const SELF = 'version.json';

export function isExcluded(relPath) {
	return CF_ONLY.has(relPath) || relPath === SELF;
}

export async function hashFile(filePath) {
	return createHash('sha256').update(await readFile(filePath)).digest('hex');
}

/** Every file under dir, recursively, minus the always-ignored names. */
export async function walk(dir) {
	const entries = await readdir(dir, { withFileTypes: true });
	const files = [];
	for (const entry of entries) {
		if (IGNORE.has(entry.name)) continue;
		const full = join(dir, entry.name);
		if (entry.isDirectory()) files.push(...await walk(full));
		else files.push(full);
	}
	return files;
}

/** Manifest-relative path ("about/help/index.html"), POSIX separators on any OS. */
export function toManifestPath(outputDir, filePath) {
	return posix.join(...relative(outputDir, filePath).split(/[\\/]/));
}

/** The {path: sha256} map for a built dist directory. */
export async function hashDist(outputDir) {
	const files = {};
	for (const filePath of await walk(outputDir)) {
		const rel = toManifestPath(outputDir, filePath);
		if (isExcluded(rel)) continue;
		files[rel] = await hashFile(filePath);
	}
	return files;
}
