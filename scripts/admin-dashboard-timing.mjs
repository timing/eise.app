// Measure what the admin analytics dashboard actually costs in a real browser.
//
// Usage:
//   node --env-file=gallery-api/.env scripts/admin-dashboard-timing.mjs [--headed] [--page=analytics]
//
// Why this exists: endpoint timings from curl are not what the dashboard feels.
// The page fires its requests concurrently, re-fires them on filter changes, and
// a single slow or failed one leaves a panel empty. This drives the real page and
// reports per-request timing plus anything that failed, so "the dashboard is slow"
// becomes a list of which request and how long.
//
// Requires: `npm run dev` on :3000 AND the local API on :8787
// (cd gallery-api && npm run dev) -- the admin page hardcodes localhost:8787
// whenever window.location.hostname is 'localhost' (pages/admin.vue:44).
import { chromium } from 'playwright';

const argv = process.argv.slice(2);
const headed = argv.includes('--headed');
const pageName = (argv.find(a => a.startsWith('--page=')) || '--page=analytics').split('=')[1];
// Pin the site and range. Without this the page falls back to whatever the
// /sites list happens to yield first, and a run can silently measure
// eise-electron (a far smaller dataset) while looking like a speed win --
// which is exactly what happened on 2026-12-22 and made four runs useless.
const siteId = (argv.find(a => a.startsWith('--site=')) || '--site=eise-prod').split('=')[1];
const days = Number((argv.find(a => a.startsWith('--days=')) || '--days=30').split('=')[1]);

const USER = process.env.ADMIN_USER || 'admin';
const PASS = process.env.ADMIN_PASS;
if (!PASS) { console.error('ADMIN_PASS not set (use --env-file=gallery-api/.env)'); process.exit(1); }

// Fail fast and loudly if either server is missing, rather than reporting a
// dashboard full of empty panels as if that were a measurement.
for (const [label, url] of [['nuxt dev', 'http://localhost:3000/'], ['gallery-api', 'http://localhost:8787/health']]) {
	const ok = await fetch(url).then(r => r.ok).catch(() => false);
	if (!ok) { console.error(`FAIL  ${label} is not reachable at ${url}`); process.exit(1); }
}

const browser = await chromium.launch({
	headless: !headed,
	args: ['--enable-unsafe-webgpu', '--use-angle=metal', '--enable-features=Vulkan,WebGPU'],
});
const ctx = await browser.newContext();

// MANDATORY: never let a verification run write to production analytics.
const beacons = [];
await ctx.route('**/a/event', async (route) => {
	try { beacons.push(JSON.parse(route.request().postData() || '{}')); } catch {}
	await route.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true}' });
});

const page = await ctx.newPage();

// Seed the auth header the page would otherwise get from its login form.
await page.addInitScript(([u, p, site, d]) => {
	localStorage.setItem('eise-gallery-admin-auth', 'Basic ' + btoa(`${u}:${p}`));
	localStorage.setItem('eise-admin-analytics-site', site);
	localStorage.setItem('eise-admin-analytics-range', JSON.stringify({ preset: `${d}d` }));
}, [USER, PASS, siteId, days]);

const reqs = new Map();
const done = [];
page.on('request', (r) => { if (r.url().includes(':8787')) reqs.set(r, Date.now()); });
page.on('requestfinished', async (r) => {
	if (!reqs.has(r)) return;
	const ms = Date.now() - reqs.get(r);
	const res = await r.response();
	done.push({ url: r.url(), ms, status: res?.status() ?? 0, endedAt: Date.now() });
});
page.on('requestfailed', (r) => {
	if (!reqs.has(r)) return;
	done.push({ url: r.url(), ms: Date.now() - reqs.get(r), status: 0, failure: r.failure()?.errorText });
});
const consoleErrors = [];
page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text()); });

const target = `http://localhost:3000/admin/${pageName}`;
console.log(`\n=== ${target}  site=${siteId}  days=${days}  (${headed ? 'headed' : 'headless'}) ===\n`);

const t0 = Date.now();
await page.goto(target, { waitUntil: 'domcontentloaded', timeout: 120_000 });
// Let the dashboard's concurrent fan-out settle. networkidle is unreliable here
// because /live polls, so wait for a quiet period in OUR request log instead.
//
// MIN_WAIT matters: the panels mount progressively, so a naive quiet check can
// declare victory during the gap before the page's JS has even issued its
// requests. Runs that reported 1 request instead of 7 were exactly that.
const MIN_WAIT = 12_000, QUIET = 4000;
let lastCount = -1, quietFor = 0;
while (Date.now() - t0 < 180_000) {
	await page.waitForTimeout(1000);
	if (done.length === lastCount) quietFor += 1000; else { quietFor = 0; lastCount = done.length; }
	if (quietFor >= QUIET && Date.now() - t0 >= MIN_WAIT) break;
}
const wall = Date.now() - t0;

// What is actually on screen? A dashboard that never left the login form will
// otherwise report "all requests completed" and look like a pass.
const shot = `/tmp/admin-${pageName}.png`;
await page.screenshot({ path: shot, fullPage: true });
const visible = await page.evaluate(() => ({
	loginVisible: !!document.querySelector('.admin-login'),
	headings: [...document.querySelectorAll('h1,h2,h3')].map(h => h.textContent.trim()).filter(Boolean).slice(0, 12),
	tabs: [...document.querySelectorAll('nav a, .tabs a, [role=tab]')].map(a => a.textContent.trim()).filter(Boolean).slice(0, 12),
	bodyChars: document.body.innerText.length,
	site: document.querySelector('select')?.value || '(unknown)',
}));
console.log(`screenshot: ${shot}`);
console.log(`login form visible: ${visible.loginVisible}   body text: ${visible.bodyChars} chars   site shown: ${visible.site}`);
if (visible.headings.length) console.log(`headings: ${visible.headings.join(' | ')}`);
if (visible.tabs.length) console.log(`tabs: ${visible.tabs.join(' | ')}`);


const short = (u) => u.replace('http://localhost:8787', '').split('?')[0];
done.sort((a, b) => b.ms - a.ms);
console.log('per-request (slowest first):');
for (const d of done) {
	const flag = d.failure ? `FAILED: ${d.failure}` : d.status >= 400 ? `HTTP ${d.status}` : '';
	console.log(`  ${String(d.ms).padStart(6)} ms  ${String(d.status).padStart(3)}  ${short(d.url).padEnd(34)} ${flag}`);
}

const bad = done.filter(d => d.failure || d.status >= 400);
const slow = done.filter(d => d.ms > 3000);
// Wall clock includes the deliberate 5s quiet window, so report the honest
// number too: when the last response actually landed.
const lastEnd = Math.max(...done.map(d => d.endedAt || 0));
console.log(`\ntime to last response: ${((lastEnd - t0) / 1000).toFixed(1)}s   (wall incl. quiet wait: ${(wall / 1000).toFixed(1)}s) over ${done.length} requests`);
console.log(`slower than 3s: ${slow.length}   failed or 4xx/5xx: ${bad.length}`);
if (beacons.length) console.log(`beacons intercepted (not sent to prod): ${beacons.length}`);
if (consoleErrors.length) {
	console.log('\nconsole errors:');
	for (const e of [...new Set(consoleErrors)].slice(0, 8)) console.log(`  ${e.slice(0, 160)}`);
}

await browser.close();

if (bad.length) { console.log(`\nFAIL  ${bad.length} request(s) failed`); process.exit(1); }
console.log('\nPASS  all requests completed');
