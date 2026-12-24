#!/usr/bin/env node
/**
 * admin-desktop-ui-test.mjs - render /admin/desktop against stubbed API data.
 *
 * Usage (dev server must be running):
 *   node scripts/admin-desktop-ui-test.mjs [http://localhost:3000] [--shot out.png]
 *
 * The page derives the numbers that matter (which installs are behind, how
 * many) in the browser, from rows the API returns per version AND build AND
 * platform. That arithmetic is easy to get wrong in a way no API test would
 * catch, so it is checked here against a fixture with a known answer.
 *
 * Admin auth is a Basic header in localStorage that the page trusts on mount,
 * so no credentials are needed: the API calls are intercepted anyway.
 */
import { chromium } from 'playwright';

const args = process.argv.slice(2);
const shotIdx = args.indexOf('--shot');
const shotPath = shotIdx === -1 ? null : args[shotIdx + 1];
const origin = args.find(a => a.startsWith('http')) || 'http://localhost:3000';

const CURRENT = '2026-12-18T18:50:26.063Z';
const STUCK = '2026-09-19T19:17:56.516Z';
const DAY = 86400000;
const day = (n) => Math.floor((Date.now() - n * DAY) / DAY) * DAY;

// 3 current installs (two rows, different builds) and 9 stuck across two rows.
const fixture = {
	site_id: 'eise-electron',
	bucket_ms: DAY,
	daily: [
		{ bucket_ts: day(4), event_name: 'electron_launch', count: 12, installs: 9 },
		{ bucket_ts: day(3), event_name: 'electron_launch', count: 15, installs: 11 },
		{ bucket_ts: day(2), event_name: 'electron_launch', count: 9, installs: 8 },
		{ bucket_ts: day(2), event_name: 'electron_update_failed', count: 4, installs: 4 },
		{ bucket_ts: day(1), event_name: 'electron_launch', count: 18, installs: 12 },
		{ bucket_ts: day(1), event_name: 'electron_update_applied', count: 3, installs: 3 },
		{ bucket_ts: day(0), event_name: 'electron_launch', count: 7, installs: 6 },
		{ bucket_ts: day(0), event_name: 'electron_first_launch', count: 2, installs: 2 },
	],
	// A wave: 12-09 drains while 12-18 then 12-21 then 12-23 take over, with a
	// tail of stragglers that has to fold into one band. Per-day totals match
	// the launch counts above on purpose - the same opens, split two ways.
	adoption: [
		{ bucket_ts: day(4), release_date: '2026-12-09', opens: 9, installs: 7 },
		{ bucket_ts: day(4), release_date: '2026-10-26', opens: 2, installs: 1 },
		{ bucket_ts: day(4), release_date: '2026-09-26', opens: 1, installs: 1 },
		{ bucket_ts: day(3), release_date: '2026-12-18', opens: 6, installs: 5 },
		{ bucket_ts: day(3), release_date: '2026-12-09', opens: 6, installs: 4 },
		{ bucket_ts: day(3), release_date: '2026-10-26', opens: 2, installs: 1 },
		{ bucket_ts: day(3), release_date: null, opens: 1, installs: 1 },
		{ bucket_ts: day(2), release_date: '2026-12-18', opens: 5, installs: 5 },
		{ bucket_ts: day(2), release_date: '2026-12-09', opens: 3, installs: 2 },
		{ bucket_ts: day(2), release_date: '2026-09-26', opens: 1, installs: 1 },
		{ bucket_ts: day(1), release_date: '2026-12-21', opens: 10, installs: 8 },
		{ bucket_ts: day(1), release_date: '2026-12-18', opens: 5, installs: 3 },
		{ bucket_ts: day(1), release_date: '2026-12-09', opens: 2, installs: 1 },
		{ bucket_ts: day(1), release_date: '2026-10-26', opens: 1, installs: 1 },
		{ bucket_ts: day(0), release_date: '2026-12-23', opens: 4, installs: 4 },
		{ bucket_ts: day(0), release_date: '2026-12-21', opens: 2, installs: 1 },
		{ bucket_ts: day(0), release_date: '2026-12-09', opens: 1, installs: 1 },
	],
	releases: [
		{ content_version: STUCK, app_version: '2026.12.09', platform: 'linux', arch: 'x64', installs: 6 },
		{ content_version: STUCK, app_version: '2026.09.26', platform: 'darwin', arch: 'arm64', installs: 3 },
		{ content_version: CURRENT, app_version: '2026.12.18', platform: 'win32', arch: 'x64', installs: 2 },
		{ content_version: CURRENT, app_version: '2026.12.09', platform: 'darwin', arch: 'arm64', installs: 1 },
	],
	failures: [
		{ ts: Date.now() - 2 * DAY, reason: '14 of 414 files failed to download', app_version: '2026.12.09', content_version: STUCK, platform: 'linux' },
		{ ts: Date.now() - 2 * DAY, reason: 'hash mismatch for index.html', app_version: '2026.09.26', content_version: STUCK, platform: 'darwin' },
	],
};

let failures = 0;
const check = (name, ok, detail = '') => {
	console.log(`${ok ? 'ok  ' : 'FAIL'}  ${name}${!ok && detail ? ` - ${detail}` : ''}`);
	if (!ok) failures++;
};

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1200, height: 1400 } });
page.on('pageerror', e => { console.log('  [page exception]', e.message); failures++; });

await page.addInitScript(() => {
	localStorage.setItem('eise-gallery-admin-auth', 'Basic ' + btoa('admin:stub'));
});
await page.route('**/admin/analytics/sites*', route =>
	route.fulfill({ json: { items: [{ site_id: 'eise-electron', events: 1234 }, { site_id: 'eise-prod', events: 99999 }] } }));
await page.route('**/admin/analytics/desktop*', route => route.fulfill({ json: fixture }));

await page.goto(`${origin}/admin/desktop`, { waitUntil: 'domcontentloaded' });
await page.waitForSelector('.stat-row', { timeout: 20_000 });
await page.waitForTimeout(500);

const stats = await page.evaluate(() => {
	const out = {};
	for (const card of document.querySelectorAll('.stat-card')) {
		out[card.querySelector('.stat-label').textContent.trim()] = card.querySelector('.stat-value').textContent.trim();
	}
	return out;
});

check('launches summed across days', stats['Launches'] === '61', JSON.stringify(stats));
check('new installs summed', stats['New installs'] === '2', JSON.stringify(stats));
check('updates applied summed', stats['Updates applied'] === '3', JSON.stringify(stats));
check('update failures summed', stats['Update failures'] === '4', JSON.stringify(stats));
check('installs seen is the release total, not a sum of daily distincts',
	stats['Installs seen'] === '12', JSON.stringify(stats));
// 6 + 3 on the old release; the two CURRENT rows differ only by build.
check('behind-latest sums rows across builds', stats['Behind latest'] === '9', JSON.stringify(stats));

const behindRows = await page.evaluate(() =>
	[...document.querySelectorAll('.stats-table tr.behind')].length);
check('stuck rows flagged in the table', behindRows === 2, String(behindRows));

const alarmed = await page.evaluate(() =>
	[...document.querySelectorAll('.stat-card.alarm .stat-label')].map(e => e.textContent.trim()));
check('failures and stuck installs are visually alarmed',
	alarmed.includes('Update failures') && alarmed.includes('Behind latest'), JSON.stringify(alarmed));

check('chart drew a line per active series',
	await page.evaluate(() => document.querySelectorAll('.chart-line').length) === 5);
const bands = await page.evaluate(() => ({
	count: document.querySelectorAll('.chart-band').length,
	legend: [...document.querySelectorAll('.legend-item.static')].map(e => e.textContent.trim()),
}));
check('one band per named release plus a folded tail', bands.count === 6, JSON.stringify(bands));
check('newest release is named, stragglers are folded',
	bands.legend[0] === '2026.12.23' && bands.legend.at(-1) === 'Older (2)', JSON.stringify(bands.legend));

// Hover the last bucket: 4 + 2 + 1 opens across three releases.
const tooltip = await page.evaluate(async () => {
	const svg = document.querySelector('.chart-wrap .chart-svg');
	const r = svg.getBoundingClientRect();
	svg.dispatchEvent(new MouseEvent('mousemove', {
		bubbles: true, clientX: r.right - 2, clientY: r.top + r.height / 2,
	}));
	await new Promise(res => setTimeout(res, 50));
	const tt = document.querySelector('.chart-tooltip');
	if (!tt) return null;
	return {
		head: tt.querySelector('.tt-head').textContent.trim(),
		total: tt.querySelector('.tt-total .tt-value').textContent.trim(),
		rows: [...tt.querySelectorAll('.tt-row:not(.tt-total)')]
			.map(r => `${r.querySelector('.tt-label').textContent.trim()}=${r.querySelector('.tt-value').textContent.trim()}`),
	};
});
// Topmost band first, which is the OLDEST release: the newest sits on the
// baseline where it can be read off the axis.
check('hover reads the stack for that day',
	tooltip?.total === '7' && tooltip.rows.join(',') === '2026.12.09=1,2026.12.21=2,2026.12.23=4',
	JSON.stringify(tooltip));

check('failure reasons listed',
	(await page.textContent('body')).includes('14 of 414 files failed to download'));

if (shotPath) {
	await page.screenshot({ path: shotPath, fullPage: true });
	console.log(`\nscreenshot: ${shotPath}`);
}

await browser.close();
console.log(failures === 0 ? '\nPASS' : `\nFAIL (${failures})`);
process.exit(failures === 0 ? 0 : 1);
