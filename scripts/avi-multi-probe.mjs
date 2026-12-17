#!/usr/bin/env node
/**
 * avi-multi-probe.mjs - exercise the AVI parser outside the browser.
 *
 * Checks what useMultiAviParser does with a real selection: which files
 * probeAviFile() calls combinable, that the combined frame count is the sum of
 * the parts, that a frame read past the first file's boundary returns exactly
 * what that file's own parser returns locally, and that mismatched files are
 * refused with the names the UI needs to highlight.
 *
 * Usage:
 *   node scripts/avi-multi-probe.mjs <file.avi> [more.avi ...]
 *   node scripts/avi-multi-probe.mjs --mismatch <a.avi> <b.avi>
 *
 * The composable imports UserError from useSentryReporting, which pulls in
 * @sentry/vue and cannot load under plain node, so the module is rewritten to a
 * local stub before import. Nothing else is touched.
 */

import { readFile, writeFile, mkdtemp } from 'node:fs/promises';
import { openAsBlob } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const SRC = new URL('../composables/useAviParser.js', import.meta.url);

async function loadParserModule() {
    const src = await readFile(SRC, 'utf8');
    const stubbed = src.replace(
        /^import \{ UserError \} from '\.\/useSentryReporting';$/m,
        'class UserError extends Error { constructor(m, d = null) { super(m); this.name = "UserError"; this.details = d; } }'
    );
    if (stubbed === src) throw new Error('UserError import not found - did useAviParser.js change?');
    const dir = await mkdtemp(path.join(tmpdir(), 'avi-probe-'));
    const file = path.join(dir, 'useAviParser.mjs');
    await writeFile(file, stubbed);
    return import(pathToFileURL(file).href);
}

/** Minimal File stand-in: .name, .size, .slice().arrayBuffer() is all the parser uses. */
async function asFile(p) {
    const blob = await openAsBlob(p);
    return {
        name: path.basename(p),
        size: blob.size,
        slice: (start, end) => blob.slice(start, end),
        arrayBuffer: () => blob.arrayBuffer(),
    };
}

function hash(bytes) {
    let h = 2166136261;
    for (let i = 0; i < bytes.length; i++) h = Math.imul(h ^ bytes[i], 16777619);
    return (h >>> 0).toString(16).padStart(8, '0');
}

const args = process.argv.slice(2);
const wantMismatch = args[0] === '--mismatch';
const paths = wantMismatch ? args.slice(1) : args;
if (paths.length === 0) {
    console.error('usage: node scripts/avi-multi-probe.mjs [--mismatch] <file.avi> ...');
    process.exit(2);
}

const { probeAviFile, useAviParser, useMultiAviParser } = await loadParserModule();
const files = await Promise.all(paths.map(asFile));

console.log('── probe ──');
for (const f of files) {
    const p = await probeAviFile(f);
    console.log(`${p.name}: fourCC=${JSON.stringify(p.fourCC)} bpp=${p.bpp} ${p.width}x${p.height} ` +
        `${p.isRawBayer ? 'combinable (raw Bayer lane)' : 'NOT combinable (needs batch mode)'}`);
}

console.log('── combine ──');
const multi = useMultiAviParser();
let combined;
try {
    combined = await multi.init(files);
} catch (err) {
    if (err.name === 'UserError') {
        console.log(`refused: ${err.message}`);
        console.log(`mismatched names: ${JSON.stringify(err.details?.mismatchedFileNames)}`);
        process.exit(wantMismatch ? 0 : 1);
    }
    throw err;
}
if (wantMismatch) {
    console.error('FAIL: expected a UserError for mismatched files, got a combined sequence');
    process.exit(1);
}

console.log(`combined: ${combined.frameCount} frames, ${combined.width}x${combined.height}, ` +
    `fourCC=${JSON.stringify(combined.fourCC)}, files=${combined.fileCount}`);

// Per-file counts must add up, and the global index must land on the right file.
let expected = 0;
const singles = [];
for (const f of files) {
    const p = useAviParser();
    const meta = await p.init(f);
    singles.push({ parser: p, meta });
    expected += meta.frameCount;
}
console.log(`sum of per-file frame counts: ${expected} ${expected === combined.frameCount ? '(matches)' : '(MISMATCH)'}`);
if (expected !== combined.frameCount) process.exit(1);

let offset = 0;
let failures = 0;
for (let i = 0; i < singles.length; i++) {
    const { parser, meta } = singles[i];
    for (const local of [0, Math.floor(meta.frameCount / 2), meta.frameCount - 1]) {
        const a = hash(await parser.readFrameFlipped(local));
        const b = hash(await multi.readFrameFlipped(offset + local));
        const ok = a === b;
        if (!ok) failures++;
        console.log(`file ${i} frame ${local} (global ${offset + local}): ${a} vs ${b} ${ok ? 'ok' : 'DIFFERENT'}`);
    }
    offset += meta.frameCount;
}

try {
    await multi.readFrame(combined.frameCount);
    console.log('FAIL: reading one past the end did not throw');
    failures++;
} catch {
    console.log('out-of-range read throws, as it should');
}

console.log(failures === 0 ? '\nPASS' : `\nFAIL (${failures})`);
process.exit(failures === 0 ? 0 : 1);
