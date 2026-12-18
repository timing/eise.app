#!/usr/bin/env node
/**
 * updater-status-test.mjs - exercise electron/updater.js outside Electron.
 *
 * The Settings page now reports what the updater returns, so the status it
 * returns has to be right: saying "you are on the latest version" to someone
 * with an update staged is exactly the confusion the panel exists to end.
 *
 * Runs against a temporary userData directory and a stubbed fetch, so nothing
 * touches a real install or the network. `require('electron')` is rewritten to
 * a stub before import, the same way scripts/avi-multi-probe.mjs handles its
 * Vue import.
 *
 * Usage: node scripts/updater-status-test.mjs
 */
import { readFile, writeFile, mkdtemp, mkdir, rm, readdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');
let failures = 0;

function check(name, ok, detail = '') {
    // detail describes what went wrong, so it only belongs on a failure
    console.log(`${ok ? 'ok  ' : 'FAIL'}  ${name}${!ok && detail ? ` - ${detail}` : ''}`);
    if (!ok) failures++;
}

const userData = await mkdtemp(path.join(tmpdir(), 'eise-updater-'));
const appFiles = path.join(userData, 'app-files');
await mkdir(appFiles, { recursive: true });

// Load updater.js with `app` stubbed to our temp userData.
const src = await readFile(new URL('../electron/updater.js', import.meta.url), 'utf8');
const stubbed = src.replace(
    "const { app } = require('electron');",
    `const app = { getPath: () => ${JSON.stringify(userData)} };`
);
if (stubbed === src) throw new Error('electron import not found - did updater.js change?');
const modPath = path.join(userData, 'updater.cjs');
await writeFile(modPath, stubbed);
const { checkAndDownload, applyPendingUpdate, readStagedVersion } = await import(pathToFileURL(modPath).href);

// --- remote state the stubbed fetch serves ---------------------------------
const remoteFiles = {
    'index.html': '<html>v2</html>',
    'assets/app.js': 'console.log("v2")',
};
let remote = {
    version: '2026-12-18T12:00:00.000Z',
    commit: 'abc1234',
    files: Object.fromEntries(Object.entries(remoteFiles).map(([k, v]) => [k, sha256(Buffer.from(v))])),
};
let serveCorruptFile = false;
let offline = false;
let downloads = 0;

globalThis.fetch = async (url) => {
    if (offline) throw new Error('network down');
    const u = String(url);
    if (u.endsWith('/version.json')) {
        return { ok: true, json: async () => remote };
    }
    const rel = u.replace('https://eise.app/', '');
    if (!(rel in remoteFiles)) return { ok: false, status: 404 };
    downloads++;
    const body = serveCorruptFile ? 'tampered' : remoteFiles[rel];
    return { ok: true, arrayBuffer: async () => Buffer.from(body) };
};

// --- local state: an older release ------------------------------------------
await writeFile(path.join(appFiles, 'index.html'), '<html>v1</html>');
await mkdir(path.join(appFiles, 'assets'), { recursive: true });
await writeFile(path.join(appFiles, 'assets/app.js'), 'console.log("v1")');
await writeFile(path.join(appFiles, 'version.json'), JSON.stringify({
    version: '2026-12-09T19:17:00.000Z',
    files: {
        'index.html': sha256(Buffer.from('<html>v1</html>')),
        'assets/app.js': sha256(Buffer.from('console.log("v1")')),
    },
}));

// 1. unreachable
offline = true;
check('offline when eise.app cannot be reached', (await checkAndDownload(null, appFiles)).status === 'offline');
offline = false;

// 2. a real update downloads and stages
let res = await checkAndDownload(null, appFiles);
check('ready after staging an update', res.status === 'ready', `got ${res.status}`);
check('ready carries the new version', res.version === remote.version);
check('.ready marker holds that version', readStagedVersion() === remote.version);
check('nothing applied yet', (await readFile(path.join(appFiles, 'index.html'), 'utf8')) === '<html>v1</html>');

// 3. checking again must NOT re-download, and must not claim to be up to date
const before = downloads;
res = await checkAndDownload(null, appFiles);
check('still ready on a second check', res.status === 'ready', `got ${res.status}`);
check('no files re-downloaded', downloads === before, `${downloads - before} extra downloads`);

// 4. restart applies it
applyPendingUpdate();
check('update applied on launch', (await readFile(path.join(appFiles, 'index.html'), 'utf8')) === '<html>v2</html>');
check('staging cleared', readStagedVersion() === null);

// 5. now genuinely current
res = await checkAndDownload(null, appFiles);
check('up-to-date once applied', res.status === 'up-to-date', `got ${res.status}`);

// 6. a corrupted download fails loudly and leaves nothing staged
remote = { ...remote, version: '2026-12-19T09:00:00.000Z' };
remoteFiles['index.html'] = '<html>v3</html>';
remote.files['index.html'] = sha256(Buffer.from('<html>v3</html>'));
serveCorruptFile = true;
res = await checkAndDownload(null, appFiles);
check('failed on a hash mismatch', res.status === 'failed', `got ${res.status}`);
check('no half-update staged', readStagedVersion() === null);
check('still running the old release', (await readFile(path.join(appFiles, 'index.html'), 'utf8')) === '<html>v2</html>');
serveCorruptFile = false;

// 7. two concurrent checks share one run rather than fighting over staging.
// The first thing a download does is delete the staging directory, so an
// overlapping run would wipe the other's files mid-write. Only index.html
// differs from the applied release here, so one run means one download.
const countBefore = downloads;
const [a, b] = await Promise.all([checkAndDownload(null, appFiles), checkAndDownload(null, appFiles)]);
check('concurrent checks agree', a.status === 'ready' && b.status === 'ready', `${a.status}/${b.status}`);
check('concurrent checks share one run', a === b, 'callers got different result objects');
check('the changed file downloads once', downloads - countBefore === 1, `${downloads - countBefore} downloads`);

await rm(userData, { recursive: true, force: true });
console.log(failures === 0 ? '\nPASS' : `\nFAIL (${failures})`);
process.exit(failures === 0 ? 0 : 1);
