// Verify that one stack attempt produces exactly ONE terminal event and stops
// the 2s stack_ping heartbeat when it does. Both outcomes:
//
//   node scripts/stack-outcome-verify.mjs                  failure (default)
//   node scripts/stack-outcome-verify.mjs --expect finished  success
//
// THE BUG THIS EXISTS TO CATCH
// app.vue owns the heartbeat and stops it when it sees a job end. A failure
// that FileUploader caught and reported itself never reached it: the catch
// paints its banner with `show-error`, not `upload-error`, so the heartbeat ran
// on to its 300-ping / 10-minute cap. Job 00iboeg2 (a Nikon HE NEF that LibRaw
// could not decode) died 52ms after stack_start and then shipped ~160 pings of
// last_step="none". Across 14 days: 844 jobs, 21,794 wasted ping rows.
// gallery-api/scripts/terminal-hygiene.mjs reads that back out of production.
//
// The same change made FileUploader's trackStackFailed the single reporter, so
// this also asserts the other half: that a job reports ONE stack_failed, not
// the two (failed_in='processFiles' plus app.vue's failed_in='event') that a
// reader-emitted failure used to produce.
//
// The fault is a GPU analyze worker that loads but never answers, which is a
// real production failure ("Could not initialize GPU worker: Worker
// initialization timed out after 10s" appears in raw-outcomes). It lands in the
// processFiles catch after stack_start, which is the shape under test.
//
// Usage (dev server must be running):
//   node scripts/stack-outcome-verify.mjs [file] [--expect failed|finished]
//                                          [--headed] [--timeout 180]
//
// Results on macOS / headless Chromium, 2026-12-26:
//   --expect failed   -> 1 stack_failed (failed_in=processFiles,
//                        last_step=crop_detected), 0 pings after          PASS
//   --expect finished -> 1 stack_finished, 0 pings after                  PASS
import { chromium } from 'playwright';
import path from 'node:path';

const argv = process.argv.slice(2);
function flag(name, fallback) {
	const i = argv.indexOf(`--${name}`);
	if (i === -1) return fallback;
	const v = argv[i + 1];
	argv.splice(i, 2);
	return v;
}
const origin = flag('origin', 'http://localhost:3000');
const timeoutMs = Number(flag('timeout', '180')) * 1000;
const headed = argv.includes('--headed') && argv.splice(argv.indexOf('--headed'), 1);
//   degraded      a prop source throws while the terminal is being assembled.
//                 The claim is already taken at that point, so without the
//                 try/catch in fire() the job would lose its only terminal,
//                 silently and for every path at once. The run itself SUCCEEDS;
//                 what is asserted is that the beacon still arrives, carrying
//                 telemetry_degraded instead of its usual context.
const fault = flag('fault', 'worker');
if (!['worker', 'watchdog-race', 'prestart', 'degraded'].includes(fault)) {
	console.error(`--fault must be worker|watchdog-race|prestart|degraded, got ${fault}`);
	process.exit(1);
}

// Which terminal this run should produce. 'failed' arms the fault; 'finished'
// lets the stack complete, which is the only way to cover reportStackFinished.
const expect = flag('expect', 'failed');
if (!['failed', 'finished'].includes(expect)) {
	console.error(`--expect must be failed|finished, got ${expect}`);
	process.exit(1);
}
// degraded arms no failure, so the run completes: the terminal to wait for is
// the success one whatever --expect said.
const wantEvent = (fault === 'degraded' || expect === 'finished') ? 'stack_finished' : 'stack_failed';
// A degraded run may still end either way depending on what the broken prop
// source breaks on its way past; the assertion is that a terminal arrived.
const anyTerminal = () => (fault === 'degraded'
	? [...named('stack_finished'), ...named('stack_failed')]
	: named(wantEvent));
// How long after a worker GPUDevice is created to destroy it. Must outlast
// stack_start so there is a live job and a running heartbeat to test.
// flag() splices its pair out of argv, so this has to run before argv[0] is
// read as the file path.
// Which failure to induce. They exercise genuinely different reporting paths.
//
//   worker        the stacking worker fails to load, the run THROWS, and the
//                 processFiles catch reports it. One reporter, one beacon.
//
//   watchdog-race the same, PLUS an unhandled rejection injected into the page
//                 while the job is in flight. app.vue's watchdog reports that,
//                 and the explicit failure arrives right behind it. This is the
//                 shape that used to emit two beacons for one job (the
//                 watchdog + component pairs in terminal-hygiene.mjs), so it is
//                 the only fault here that actually tests the shared guard.
//
// A reader give-up (upload-error then stack-failed, no throw) is the third
// shape and is NOT covered: an all-black frame sequence stacks happily rather
// than giving up, so there is no cheap synthetic input for it.
//   prestart      the ANALYZE worker is silenced, which kills the run before
//                 stack_start ever fires. Run twice in one page session: both
//                 attempts must report. The one-shot guard is re-armed when a
//                 job starts, so a guard that is only armed there would swallow
//                 the second pre-start failure — and 149 failures per 14 days
//                 have no stack_start.
const files = (argv.length ? argv : ['Eise-test-files/RGB_Jupiter__000019__21-40-59__data.ser'])
	.map(f => path.resolve(f));
const file = files[0];

// How long to watch for stray pings after the terminal lands. The heartbeat is
// 2s, so three intervals is enough to see a leak and short enough to stay cheap.
const WATCH_AFTER_MS = 7000;
// A ping already in flight when the terminal fired is not a leak.
const GRACE_MS = 2500;

const failures = [];

const browser = await chromium.launch({
	headless: !headed,
	args: ['--enable-unsafe-webgpu', '--use-angle=metal', '--enable-features=Vulkan,WebGPU'],
});
const page = await browser.newPage();

// MANDATORY: never let a verification run write to production analytics.
// Arrival time is recorded because the ping leak is a question about WHEN.
const events = [];
await page.route('**/a/event', async (route) => {
	try {
		const body = JSON.parse(route.request().postData() || '{}');
		body.__at = Date.now();
		events.push(body);
	} catch { /* ignore malformed */ }
	await route.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true}' });
});

// THE FAULT: the stacking worker fails to load, which happens AFTER
// stack_start and so leaves a live job with a running heartbeat — the shape
// under test. In production this is the "GPU stack worker load error" /
// "Could not initialize GPU worker" family.
//
// It has to land after stack_start or there is no job and nothing to prove.
// Two earlier attempts failed that way and are recorded so nobody repeats them:
//
//   - Silencing webgpu_analyze_worker.js. That worker is initialised BEFORE
//     stack_start on the SER path (useDebayerReader.processFile inits the GPU
//     first), so the run died pre-start with no job at all.
//   - Truncating the SER. useSerParser recalculates frameCount from the file
//     size and overrides the header (useSerParser.js:226-238), so a short file
//     just stacks fewer frames and succeeds.
//
// Two more traps in the matcher itself, both of which make this script pass for
// no reason: a glob never matches, because workerUrl() appends a ?v=<buildTs>
// cache-bust (composables/useWorkerUrl.js) and Playwright matches globs against
// the full URL including the query; and the file is webgpu_stacking_worker.js
// (useStacker.js:1663), not webgpu_stacking.js. Hence a regex, on the real name.
if (fault === 'degraded') {
	// getStackSnapshotProps() reads performance.memory; make that read throw.
	// addInitScript lands before any app code runs, in the page where the
	// terminal is assembled.
	await page.addInitScript(() => {
		Object.defineProperty(performance, 'memory', {
			configurable: true,
			get() { throw new Error('synthetic prop-source failure'); },
		});
	});
	console.log('fault armed: reading performance.memory throws, so terminal props cannot be built');
} else if (expect === 'failed' && fault === 'prestart') {
	await page.route(/webgpu_analyze_worker\.js/, (route) => route.abort());
	console.log('fault armed: the analyze worker fails to load, which kills the run pre-start');
} else if (expect === 'failed') {
	await page.route(/webgpu_stacking_worker\.js/, (route) => route.abort());
	console.log('fault armed: the stacking worker will fail to load');
}

page.on('pageerror', (e) => console.log('  [page exception]', e.message));
page.on('dialog', async (d) => { console.log(`  [alert] ${d.message()}`); await d.dismiss(); });

console.log(`mode: ${headed ? 'headed' : 'headless'}  files: ${files.map(f => path.basename(f)).join(', ')}`);
await page.goto(origin, { waitUntil: 'domcontentloaded' });

const adapter = await page.evaluate(() =>
	navigator.gpu ? navigator.gpu.requestAdapter().then(a => !!a).catch(() => false) : false);
if (!adapter) {
	console.error('No WebGPU adapter. Nothing was tested.');
	await browser.close();
	process.exit(1);
}

await page.waitForFunction(() => {
	const el = document.querySelector('input[type="radio"][value="percentage"]');
	return !!el && !el.disabled;
}, null, { timeout: 30_000 });
await page.waitForTimeout(2000);
await page.check('input[type="radio"][value="percentage"]');

await page.setInputFiles('#file-upload', files);
await page.waitForSelector('.selected-files .action-buttons .btn-primary', { timeout: 60_000 });
await page.click('.selected-files .action-buttons .btn-primary');
console.log('pressed Stack');

const named = (n) => events.filter(e => (e.event === n || e.event_name === n));
const props = (e) => e.props || e.properties || e;


if (expect === 'failed' && fault === 'watchdog-race') {
	// Wait for stack_start, because trackWatchdogFailure ignores anything that
	// arrives when no job is in flight. Then throw a floating rejection into
	// the page: window.onunhandledrejection -> trackWatchdogFailure ->
	// reportStackFailed(failed_in='watchdog'), racing the real failure.
	const t0 = Date.now();
	while (Date.now() - t0 < 30_000 && !named('stack_start').length) await page.waitForTimeout(100);
	await page.evaluate(() => { Promise.reject(new Error('synthetic unhandled rejection')); });
	console.log('injected an unhandled rejection while the job was in flight');
}

// Wait for the terminal beacon itself, not for a UI state: the point of the
// test is what reached the beacon and when.
const started = Date.now();
while (Date.now() - started < timeoutMs && anyTerminal().length === 0) {
	// Don't burn the full timeout on the wrong outcome: on a failure run that
	// means the fault missed, and the sooner that is said the better.
	if (fault === 'degraded') { /* either terminal ends the wait */ }
	else if (wantEvent === 'stack_failed' && named('stack_finished').length) break;
	else if (wantEvent === 'stack_finished' && named('stack_failed').length) break;
	const state = await page.evaluate(() => {
		const visible = (sel) => { const el = document.querySelector(sel); return !!el && !!el.offsetParent; };
		return {
			webgpuDialog: visible('.webgpu-dialog'),
			colorProfile: visible('.thumbnails .thumbnail-wrapper'),
		};
	});
	if (state.webgpuDialog) { await page.click('.webgpu-dialog .continue-button'); await page.waitForTimeout(500); continue; }
	if (state.colorProfile) {
		console.log('  colour profile picker: taking the auto-detected pattern');
		const auto = await page.$('.thumbnails .thumbnail-wrapper.autodetected') || await page.$('.thumbnails .thumbnail-wrapper');
		await auto.click();
		await page.waitForTimeout(500);
		continue;
	}
	await page.waitForTimeout(250);
}

// prestart: press Stack a second time and demand a second report.
if (fault === 'prestart' && named('stack_failed').length) {
	const firstCount = named('stack_failed').length;
	console.log(`first attempt reported ${firstCount} stack_failed; retrying the same file`);
	// Press Stack again rather than re-selecting: #file-upload only renders when
	// nothing is selected, and after a failure the file is still in the list. So
	// "try again" is literally this click, which is what a user would do.
	await page.waitForTimeout(1500);
	await page.waitForSelector('.selected-files .action-buttons .btn-primary', { timeout: 60_000 });
	await page.click('.selected-files .action-buttons .btn-primary');
	const t1 = Date.now();
	while (Date.now() - t1 < 30_000 && named('stack_failed').length <= firstCount) await page.waitForTimeout(200);
	const secondCount = named('stack_failed').length - firstCount;
	console.log(`second attempt reported ${secondCount} stack_failed`);
	if (secondCount !== 1) {
		failures.push(`second pre-start failure reported ${secondCount} times, expected 1 — the one-shot guard is not re-armed per attempt`);
	}
}

const failed = anyTerminal();
if (!failed.length) {
	const why = (expect === 'failed' && named('stack_finished').length)
		? 'the run SUCCEEDED, so the fault never bit (check the worker route still matches)'
		: (expect === 'finished' && named('stack_failed').length)
			? `the run FAILED: ${props(named('stack_failed')[0]).reason}`
			: `nothing terminal within ${timeoutMs / 1000}s`;
	console.error(`\nNo ${wantEvent}: ${why}.`);
	console.error(`events seen: ${events.map(e => e.event || e.event_name).join(', ')}`);
	await browser.close();
	process.exit(1);
}
const terminalAt = failed[0].__at;
console.log(`${wantEvent} landed ${terminalAt - started}ms after Stack; watching ${WATCH_AFTER_MS / 1000}s for stray pings`);
await page.waitForTimeout(WATCH_AFTER_MS);

// ---------- assertions ----------
const starts = named('stack_start');
const pings = named('stack_ping');
const late = pings.filter(p => p.__at > terminalAt + GRACE_MS);

console.log(`\nbeacon events: ${events.length} total`);
console.log(`  stack_start=${starts.length} ${wantEvent}=${failed.length} stack_ping=${pings.length} (${late.length} after the terminal)`);
const otherTerminals = fault === 'degraded' ? [] : named(expect === 'failed' ? 'stack_finished' : 'stack_failed');
if (otherTerminals.length) failures.push(`${otherTerminals.length} ${expect === 'failed' ? 'stack_finished' : 'stack_failed'} alongside the expected terminal`);

if (fault !== 'prestart' && starts.length !== 1) failures.push(`expected exactly 1 stack_start, got ${starts.length}`);

// 1. ONE report per job. Two means app.vue is reporting alongside FileUploader.
if (failed.length !== (fault === 'prestart' ? 2 : 1)) {
	failures.push(`expected exactly ${fault === 'prestart' ? 2 : 1} ${wantEvent}, got ${failed.length}: ` +
		failed.map(f => props(f).failed_in).join(' + '));
}
if (failed.some(f => props(f).failed_in === 'event')) {
	failures.push(`a stack_failed with failed_in='event' was emitted; app.vue is reporting again`);
}
if (fault === 'watchdog-race') {
	console.log(`  reporters that fired: ${failed.map(f => props(f).failed_in).join(' + ') || '(none)'}`);
}

// 2. The heartbeat actually stopped.
if (late.length) {
	const lastGap = Math.round((late[late.length - 1].__at - terminalAt) / 1000);
	failures.push(`${late.length} stack_ping rows after the terminal, last one +${lastGap}s; the heartbeat did not stop`);
}

// 3. Prop continuity, including the fields that used to exist only on app.vue's
//    copy of the beacon. ms_since_start is the ordering check: stopStackPing()
//    clears the shared job trace, so a non-null value proves the reporter read
//    the trace before the heartbeat tore it down.
const p = props(failed[0]);
console.log(`  ${wantEvent}: failed_in=${p.failed_in} last_step=${p.last_step} ms_since_start=${p.ms_since_start}`);
console.log(`                file_count=${p.file_count} visibility=${p.visibility} errors=${p.errors} mem_used_mb=${p.mem_used_mb}`);
console.log(`                reason=${String(p.reason || '').slice(0, 90)}`);

// Not pinned to one value: a lost device can surface through the processFiles
// catch or through a reader emitting `stack-failed`, and BOTH now go through
// the single reporter. What matters is that only one beacon came out of it.
if (expect === 'failed' && fault !== 'degraded') {
	if (!p.reason) failures.push('stack_failed carries no reason');
	// Every failure names the file, whichever reporter won the race.
	if (!p.filename) failures.push('stack_failed carries no filename');
	// file_count is FileUploader's alone: the watchdog has no file list, so it
	// is only expected when the explicit reporter won.
	if (fault === 'worker' && !p.file_count) failures.push('stack_failed carries no file_count');
}
if (!['prestart', 'degraded'].includes(fault) && typeof p.ms_since_start !== 'number') {
	failures.push(`ms_since_start is ${JSON.stringify(p.ms_since_start)}; the job trace was cleared before the beacon was built`);
}
if (fault === 'degraded') {
	// The whole point: the beacon survives, flagged, rather than disappearing.
	if (!p.telemetry_degraded) {
		failures.push('degraded run reported a terminal with no telemetry_degraded flag; the catch in fire() did not run');
	} else {
		console.log(`  degraded as designed: ${p.telemetry_degraded}`);
	}
} else {
	if (!p.visibility) failures.push(`${wantEvent} is missing visibility (shared snapshot props did not land)`);
	if (typeof p.errors !== 'number') failures.push(`${wantEvent} is missing the errors counter (shared snapshot props did not land)`);
	if (!p.stack_job_id) failures.push(`${wantEvent} carries no stack_job_id`);
}
if (!['prestart', 'degraded'].includes(fault) && starts.length && p.stack_job_id !== props(starts[0]).stack_job_id) {
	failures.push(`${wantEvent} job id does not match stack_start`);
}

await browser.close();

if (failures.length) {
	console.log('');
	for (const f of failures) console.log(`FAIL  ${f}`);
	process.exit(1);
}
console.log(`\nPASS  one ${wantEvent}, heartbeat stopped, snapshot props present`);
