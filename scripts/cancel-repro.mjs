// Reproduction: "Try a sample Jupiter clip" -> Cancel -> does processing stop?
//
// Reported 2026-12-26: clicking Cancel on the sample clip let the run continue
// to the frame selector. This clicks the real link and the real Cancel button
// and reports what happened, so the answer does not depend on reading code.
//
// Run it against the working tree and against stashed changes to tell a
// regression from a pre-existing bug.
//
// NB: QualitySelector (the frame selector) has its OWN `.cancel-btn`, so a bare
// `.cancel-btn:visible` silently clicks THAT once the run has moved on, which
// reads as "cancel did nothing" when really the run was already past. The
// selector below is scoped to the processing view's action row.
//
// --no-cancel is the positive control for the fix: the guard that keeps a
// CANCELLED run out of the frame selector must not keep a normal run out of it.
//
// Usage: node scripts/cancel-repro.mjs [--headed] [--cancel-after 4000]
//        node scripts/cancel-repro.mjs --no-cancel
import { chromium } from 'playwright';

const argv = process.argv.slice(2);
function flag(name, fallback) {
	const i = argv.indexOf(`--${name}`);
	if (i === -1) return fallback;
	const v = argv[i + 1];
	argv.splice(i, 2);
	return v;
}
const origin = flag('origin', 'http://localhost:3000');
const cancelAfterMs = Number(flag('cancel-after', '4000'));
const headed = argv.includes('--headed');
const noCancel = argv.includes('--no-cancel');

const browser = await chromium.launch({
	headless: !headed,
	args: ['--enable-unsafe-webgpu', '--use-angle=metal', '--enable-features=Vulkan,WebGPU'],
});
const page = await browser.newPage();

const events = [];
await page.route('**/a/event', async (route) => {
	try {
		const b = JSON.parse(route.request().postData() || '{}');
		b.__at = Date.now();
		events.push(b);
	} catch {}
	await route.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true}' });
});

page.on('pageerror', (e) => console.log('  [page exception]', e.message));

await page.goto(origin, { waitUntil: 'domcontentloaded' });
await page.waitForSelector('.try-sample-link', { timeout: 30_000 });
await page.waitForTimeout(1500);
await page.click('.try-sample-link');
console.log('clicked "Try a sample Jupiter clip"');

// Wait for a Cancel button to actually be on screen before clicking it.
const CANCEL = '.processing-actions .cancel-btn';
await page.waitForSelector(`${CANCEL}:visible`, { timeout: 60_000 });
await page.waitForTimeout(cancelAfterMs);

// The frame selector has no id of its own; its "Quality threshold" readout is
// the stable marker that it is on screen.
const SELECTOR_MARKER = '.threshold-readout';
const stateBefore = await page.evaluate(([marker, cancel]) => {
	const vis = (s) => { const el = document.querySelector(s); return !!el && !!el.offsetParent; };
	return { qualitySelector: vis(marker), cancelBtn: vis(cancel) };
}, [SELECTOR_MARKER, CANCEL]);
console.log(`before cancel: qualitySelector=${stateBefore.qualitySelector} cancelVisible=${stateBefore.cancelBtn}`);

if (!noCancel && stateBefore.qualitySelector) {
	console.log('ABORT: the run already reached the frame selector before the click; nothing to cancel');
	await browser.close();
	process.exit(2);
}
let clickedAt = Date.now();
if (noCancel) {
	console.log('positive control: NOT cancelling, the frame selector must appear');
} else {
	await page.click(`${CANCEL}:visible`);
	clickedAt = Date.now();
	console.log(`clicked Cancel ${cancelAfterMs}ms into the run`);
}

await page.evaluate((m) => { window.__marker = m; }, SELECTOR_MARKER);

// Watch what the app does for the next 20s.
let sawQualitySelector = false;
let sawPostProcessor = false;
let sawCancelledMessage = false;
const deadline = Date.now() + 20_000;
while (Date.now() < deadline) {
	const st = await page.evaluate(() => {
		const vis = (s) => { const el = document.querySelector(s); return !!el && !!el.offsetParent; };
		return {
			url: location.pathname,
			quality: vis(window.__marker),
			cancelled: vis('.cancelled-message'),
		};
	}).catch(() => null);
	if (!st) break;
	if (st.quality) sawQualitySelector = true;
	if (st.cancelled) sawCancelledMessage = true;
	if (st.url.includes('post-processor')) { sawPostProcessor = true; break; }
	await page.waitForTimeout(400);
}

const named = (n) => events.filter(e => e.event === n || e.event_name === n);
const after = (n) => named(n).filter(e => e.__at > clickedAt + 500);

console.log('');
console.log(`quality selector appeared AFTER cancel: ${sawQualitySelector}`);
console.log(`navigated to post-processor:            ${sawPostProcessor}`);
console.log(`"cancelled" message shown:              ${sawCancelledMessage}`);
console.log('');
console.log(`beacons: ${events.map(e => e.event || e.event_name).join(', ')}`);
console.log(`stack_cancelled=${named('stack_cancelled').length} stack_finished=${named('stack_finished').length} stack_failed=${named('stack_failed').length}`);
console.log(`events arriving >0.5s AFTER the cancel click: ping=${after('stack_ping').length} step=${after('stack_step').length} finished=${after('stack_finished').length}`);
for (const e of after('stack_step')) console.log(`   late stack_step: ${(e.props || e).step}`);

await browser.close();

if (noCancel) {
	const ok = sawQualitySelector || sawPostProcessor;
	console.log(`\n${ok ? 'OK: an uncancelled run still reaches the frame selector' : 'BROKEN: the guard is swallowing normal runs'}`);
	process.exit(ok ? 0 : 1);
}

// The bug as reported: work carried on past the click.
const stillRan = sawQualitySelector || sawPostProcessor || after('stack_step').length > 0;
console.log(`\n${stillRan ? 'REPRO: processing continued after Cancel' : 'OK: processing stopped at Cancel'}`);
process.exit(stillRan ? 1 : 0);
