// Runs a real stack and genuinely backgrounds the browser, to measure what a
// hidden tab actually costs and to read what the tab title says while hidden.
//
// Playwright cannot do this on its own: page.bringToFront() on a second tab
// leaves the first reporting visibilityState 'visible', so nothing throttles
// and nothing is tested. Switching the OS focus to another application does
// hide it for real, which on macOS is one osascript call.
//
// Needs a headed browser and the dev server. It takes over the screen for the
// duration, so do not run it while using the machine.
//
// Usage:
//   node scripts/background-stack-probe.mjs <video> [--hide-after 6] [--visible]
//     --visible   control run: never backgrounds, for the before/after pair
import { chromium } from 'playwright';
import path from 'node:path';

const argv = process.argv.slice(2);
const file = path.resolve(argv.find(a => !a.startsWith('--')) || '');
const stayVisible = argv.includes('--visible');
// Automation cannot background a Playwright page. Five things were tried and
// all left visibilityState at 'visible': a second tab with bringToFront,
// osascript activating another app, hiding the process, minimising the window,
// and turning off CDP focus emulation before and after the switch. Playwright
// pins it for test determinism.
//
// So --manual hands the switch to a person: the stack starts, the browser is
// left alone, and you click the other tab yourself. That is a real tab switch
// in a real browser, which is the only thing that produces a real hidden tab.
const manual = argv.includes('--manual');
// Extra delay AFTER the first progress shows. Default 0: switch immediately.
const hideAfter = Number((argv[argv.indexOf('--hide-after') + 1]) || 0) * 1000;
// How the tab is actually backgrounded: a second tab, brought to the front.
//
// Playwright keeps every page focus-emulated so tests are deterministic, which
// pins visibilityState to "visible" no matter what the window does. Hiding the
// whole app with osascript does not beat it, and nor does minimising. Turning
// focus emulation off over CDP first is what lets a real tab switch register.
async function dropFocusEmulation(pg) {
	const cdp = await pg.context().newCDPSession(pg);
	await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: false }).catch(() => {});
}

// Playwright disables the behaviour under test by default.
const browser = await chromium.launch({
	headless: false,
	ignoreDefaultArgs: [
		'--disable-background-timer-throttling',
		'--disable-backgrounding-occluded-windows',
		'--disable-renderer-backgrounding',
	],
	args: ['--enable-unsafe-webgpu', '--use-angle=metal', '--enable-features=Vulkan,WebGPU'],
});
const context = await browser.newContext();
const page = await context.newPage();

// The page records its own history. Polling it from outside over CDP every 400 ms
// was the flaw in the first five attempts: Runtime.evaluate wakes the renderer,
// so the tab reported "visible" the whole time it was demonstrably in the
// background. Nothing is read from this page while it is away.
await page.addInitScript(() => {
	window.__log = [];
	const mark = (what, extra) => window.__log.push({ t: Date.now(), what, vis: document.visibilityState, ...extra });
	mark('start');
	document.addEventListener('visibilitychange', () => mark('visibilitychange'));
	// This runs at document-start, where document.head and <title> do not exist
	// yet. Observing null threw and silently killed the rest of the script, so
	// the observer waits for a document to exist first.
	const attach = () => {
		const el = document.querySelector('title') || document.head;
		if (!el) return;
		new MutationObserver(() => mark('title', { title: document.title }))
			.observe(el, { childList: true, characterData: true, subtree: true });
		mark('title', { title: document.title });
	};
	if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', attach);
	else attach();
});

await page.goto('http://localhost:3000/', { waitUntil: 'domcontentloaded' });

// Vue has to hydrate before the picker's change handler exists; setting files
// earlier is accepted by the DOM and silently ignored. Same wait stack-smoke
// uses, for the same reason.
await page.waitForFunction(() => {
	const el = document.querySelector('input[type="radio"][value="percentage"]');
	return !!el && !el.disabled;
}, null, { timeout: 30_000 });
await page.waitForTimeout(2000);
// Percentage mode, so the run completes instead of stopping to ask for a
// frame threshold. The waiting states are worth seeing, but not in a timing run.
await page.check('input[type="radio"][value="percentage"]');

await page.setInputFiles('#file-upload', [file]);
await page.waitForSelector('.selected-files .action-buttons .btn-primary', { timeout: 60_000 });
await page.click('.selected-files .action-buttons .btn-primary');

const t0 = Date.now();
let other = null;

// Both arms wait the same fixed time, blind. The in-page log timestamps when
// the title turned into "Stack ready", so the duration is read afterwards
// rather than watched — watching it over CDP is what wakes the renderer.
const WAIT_MS = Number(argv[argv.indexOf('--wait') + 1] || 75) * 1000;

if (!stayVisible) {
	// Switch away as soon as the pipeline reports anything, not after a fixed
	// delay. --hide-after 4 landed at ~70% of the first analyse pass, so most
	// of the work had already happened in the foreground. The page is still
	// visible at this point, so reading it here costs nothing.
	// Anchored: the route title is "Planetary Image Stacking in Your Browser",
	// so a loose /Stacking/ matched before the stack had started at all.
	await page.waitForFunction(
		() => /^(\d+% |frame \d+ )?(Working|Stacking|Analysing)/.test(document.title),
		null, { timeout: 60_000 }).catch(() => {});
	if (hideAfter > 0) await page.waitForTimeout(hideAfter);
	const at = await page.title();
	console.log(`  switching away at: ${at.replace(/ \| Eise\.app/, '')}`);
	await dropFocusEmulation(page);
	other = await context.newPage();
	await other.goto('about:blank');
	await other.bringToFront();
	console.log(`  switched away at ${((Date.now() - t0) / 1000).toFixed(1)}s`);
}

// Wait for the app to navigate to the post processor, which is how a finished
// stack announces itself. `framenavigated` is pushed to us over CDP, so unlike
// page.evaluate() it never touches the renderer and cannot wake a sleeping tab.
// Falls back to WAIT_MS if the run never gets there.
let navigated = false;
page.on('framenavigated', (f) => { if (f.url().includes('post-processor')) navigated = true; });
const deadline = Date.now() + WAIT_MS;
while (!navigated && Date.now() < deadline) await new Promise((r) => setTimeout(r, 250));
// Let the done-state title settle before reading the log.
await new Promise((r) => setTimeout(r, 1200));

if (other) { await page.bringToFront(); await page.waitForTimeout(400); }
const log = await page.evaluate(() => window.__log || []);
await browser.close();

const t_load = log.length ? log[0].t : t0;
const firstProgress = log.find((e) => e.what === 'title' && /%|Working|Stacking/.test(e.title || ''));
const ready = log.find((e) => e.what === 'title' && /Stack ready|Stack failed/.test(e.title || ''));
const sawHidden = log.some((e) => e.vis === 'hidden');

console.log(`\nmode: ${stayVisible ? 'STAYED VISIBLE' : 'SWITCHED AWAY'}`);
console.log(`page ever reported hidden: ${sawHidden}`);
if (firstProgress && ready) {
	console.log(`STACK DURATION: ${((ready.t - firstProgress.t) / 1000).toFixed(1)}s`);
} else {
	console.log(`STACK DURATION: did not finish within ${WAIT_MS / 1000}s`);
}
if (argv.includes('--timeline')) {
	console.log('\nin-page record:');
	for (const e of log) {
		const rel = ((e.t - t_load) / 1000).toFixed(1).padStart(6);
		console.log(`  ${rel}s [${e.vis.padEnd(7)}] ${e.what === 'title' ? e.title : '-- ' + e.what + ' --'}`);
	}
}
