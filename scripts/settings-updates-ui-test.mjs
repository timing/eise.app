#!/usr/bin/env node
/**
 * settings-updates-ui-test.mjs - drive the Updates panel on /settings.
 *
 * Usage (dev server must be running):
 *   node scripts/settings-updates-ui-test.mjs [http://localhost:3000]
 *
 * `npm run electron:dev` runs `nuxt generate`, which clobbers the dev server's
 * .nuxt (see CLAUDE.md), so the shell cannot be launched while developing.
 * useDesktopSettings keys isElectron off window.electronAPI being present at
 * runtime, which is the whole bridge this panel uses, so stubbing it covers
 * every branch the user can land on - including the one that matters most: an
 * installer too old to have the update IPC at all, which is exactly the build
 * someone needing an update is running.
 */
import { chromium } from 'playwright';

const origin = process.argv[2] || 'http://localhost:3000';
let failures = 0;

function check(name, ok, detail = '') {
    console.log(`${ok ? 'ok  ' : 'FAIL'}  ${name}${!ok && detail ? ` - ${detail}` : ''}`);
    if (!ok) failures++;
}

const browser = await chromium.launch();

/** Load /settings with a stubbed electronAPI. `api` is serialised into the page. */
async function open({ status, version, reason, delayMs = 0, staged = null, omitUpdateApi = false }) {
    const page = await browser.newPage();
    await page.addInitScript(({ status, version, reason, delayMs, staged, omitUpdateApi }) => {
        const api = {
            installId: 'test',
            getVersion: async () => '2026.12.09',
            getPlatformInfo: async () => ({
                platform: 'linux', arch: 'x64', app_version: '2026.12.09',
                electron_version: '41.0.0', chrome_version: '140', content_version: '2026-12-09T19:17:00.000Z',
            }),
            onUpdateAvailable() {}, onUpdateReady() {},
            consumeFirstLaunch: async () => false,
        };
        if (!omitUpdateApi) {
            api.checkForUpdates = async () => {
                window.__checked = (window.__checked || 0) + 1;
                if (delayMs) await new Promise(r => setTimeout(r, delayMs));
                return { status, version, reason };
            };
            api.getStagedUpdate = async () => staged;
            api.restartApp = async () => { window.__restarted = true; };
        }
        window.electronAPI = api;
    }, { status, version, reason, delayMs, staged, omitUpdateApi });
    await page.goto(`${origin}/settings`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.panel-label', { timeout: 20_000 });
    return page;
}

const text = (page) => page.evaluate(() => document.body.innerText.replace(/\s+/g, ' '));

// 0. what is running is named before anything is pressed
let page = await open({ status: 'up-to-date' });
const atRest = await page.evaluate(() => {
    const out = {};
    for (const dt of document.querySelectorAll('.env-grid dt')) out[dt.textContent.trim()] = dt.nextElementSibling.textContent.trim();
    return out;
});
check('installed build shown on arrival', atRest['Installed build'] === '2026.12.09', JSON.stringify(atRest));
check('running release is CalVer like the installed build',
    /^\d{4}\.\d{2}\.\d{2}$/.test(atRest['Running release'] || ''), JSON.stringify(atRest));
check('no Downloaded row when nothing is staged', !('Downloaded' in atRest), JSON.stringify(atRest));
await page.close();

// 1. nothing new
page = await open({ status: 'up-to-date', version: '2026-12-18T12:00:00.000Z' });
await page.click('button:has-text("Check for updates")');
await page.waitForSelector('.update-message');
check('up-to-date message', (await text(page)).includes('No new updates available'), await text(page));
check('no restart button when current', !(await page.$('.update-restart')));
await page.close();

// 2. update staged by the press
page = await open({ status: 'ready', version: '2026-12-18T12:00:00.000Z' });
await page.click('button:has-text("Check for updates")');
await page.waitForSelector('.update-restart');
const readyText = await text(page);
check('ready message', readyText.includes('Update downloaded') && readyText.includes('Restart to use it'), readyText);
// The release itself belongs in the Downloaded row, not the message, and in
// the installer's CalVer format so the two rows compare at a glance. The full
// timestamp stays on the title attribute, since two releases can share a date.
const downloaded = await page.evaluate(() => {
    const dts = [...document.querySelectorAll('.env-grid dt')];
    const dt = dts.find(e => e.textContent.trim() === 'Downloaded');
    return dt ? { text: dt.nextElementSibling.textContent.trim(), title: dt.nextElementSibling.getAttribute('title') } : null;
});
check('downloaded row is CalVer', downloaded?.text === '2026.12.18', JSON.stringify(downloaded));
check('downloaded row keeps the timestamp on hover', /2026/.test(downloaded?.title || ''), JSON.stringify(downloaded));
await page.click('.update-restart');
check('restart button calls the shell', await page.evaluate(() => window.__restarted === true));
await page.close();

// 3. an update already waiting is announced on arrival, with no press
page = await open({ status: 'up-to-date', staged: '2026-12-18T12:00:00.000Z' });
await page.waitForSelector('.update-restart', { timeout: 10_000 });
check('staged update announced without pressing anything', (await text(page)).includes('Update downloaded'));
check('staged release listed in the Downloaded row', await page.evaluate(() => {
    const dts = [...document.querySelectorAll('.env-grid dt')];
    return dts.some(e => e.textContent.trim() === 'Downloaded');
}));
check('arrival state needs no check call', await page.evaluate(() => !window.__checked));
await page.close();

// 4. offline
page = await open({ status: 'offline' });
await page.click('button:has-text("Check for updates")');
await page.waitForSelector('.update-message');
check('offline message', (await text(page)).includes('Could not reach eise.app'), await text(page));
await page.close();

// 5. download failure
page = await open({ status: 'failed', reason: '2 of 9 files failed to download' });
await page.click('button:has-text("Check for updates")');
await page.waitForSelector('.update-message');
const failText = await text(page);
check('failure message carries the reason', failText.includes('2 of 9 files failed to download'), failText);
check('no restart offered after a failure', !(await page.$('.update-restart')));
await page.close();

// 6. the spinner, and the button disabled while it runs
page = await open({ status: 'up-to-date', delayMs: 1500 });
await page.click('button:has-text("Check for updates")');
await page.waitForSelector('.update-dot', { timeout: 3000 });
check('progress shown while checking', (await text(page)).includes('Checking for updates'));
check('button disabled while checking', await page.isDisabled('button:has-text("Check for updates")'));
await page.waitForSelector('.update-message', { timeout: 10_000 });
check('button re-enabled afterwards', !(await page.isDisabled('button:has-text("Check for updates")')));
await page.close();

// 7. a shell too old to have the IPC must explain itself, not throw
page = await open({ omitUpdateApi: true });
const oldText = await text(page);
check('old shell says only that it auto-updates',
    oldText.includes('Eise auto-updates in the background.') && !oldText.includes('manually check'), oldText);
check('old shell offers no button', !(await page.$('button:has-text("Check for updates")')));
await page.close();

// 8. a browser must not see any of it
page = await browser.newPage();
await page.goto(`${origin}/settings`, { waitUntil: 'domcontentloaded' });
await page.waitForSelector('.panel-title', { timeout: 20_000 });
const webText = await text(page);
check('browser sees the not-available notice', webText.includes('Only available in the desktop app'), webText);
check('browser sees no update controls', !(await page.$('button:has-text("Check for updates")')));
await page.close();

await browser.close();
console.log(failures === 0 ? '\nPASS' : `\nFAIL (${failures})`);
process.exit(failures === 0 ? 0 : 1);
