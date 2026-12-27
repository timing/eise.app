// Proves the alignment/warp telemetry actually reaches the beacon.
//
// Usage (dev server must be running):
//   node scripts/warp-telemetry-verify.mjs ["Eise-test-files/saturn images"] [--count 60] [--headed]
//
// Why this exists: the numbers that diagnosed both December bad-stack reports -
// how many alignment points survived, how far they spanned, whether auto sizing
// met its own trackability bar, and how much neighbouring points disagreed -
// existed only inside free-text log lines. Answering "is this common?" meant
// grepping ping payloads. They are now props on `stack_ap_grid_built` and a new
// `stack_warp` step, and a telemetry change that measures nothing is the
// easiest kind to ship by accident, so this drives the real app and reads the
// payloads back off the wire.
//
// The beacon posts to production (public/beacon.js), so the endpoint is stubbed
// below. A verification run must never write to prod; the stub doubles as the
// assertion channel.
//
// Headless Chromium needs the WebGPU flags or requestAdapter() returns null and
// the run dies on "GPU required" instead of testing anything.
import { chromium } from 'playwright';
import { readdirSync } from 'node:fs';
import path from 'node:path';

const argv = process.argv.slice(2);
function flag(name, fallback) {
    const i = argv.indexOf(`--${name}`);
    if (i === -1) return fallback;
    const value = argv[i + 1];
    argv.splice(i, 2);
    return value;
}
const count = Number(flag('count', '60'));
const origin = flag('origin', 'http://localhost:3000');
const timeoutMs = Number(flag('timeout', '600')) * 1000;
const headed = argv.includes('--headed') && argv.splice(argv.indexOf('--headed'), 1);
const dir = path.resolve(argv[0] || 'Eise-test-files/saturn images');

const files = readdirSync(dir)
    .filter(f => /\.(png|jpe?g|tif?f|webp)$/i.test(f))
    .sort()
    .slice(0, count)
    .map(f => path.join(dir, f));

if (files.length < 2) {
    console.error(`need at least 2 images in ${dir}, found ${files.length}`);
    process.exit(2);
}

const failures = [];
const check = (name, cond, detail = '') => {
    if (cond) { console.log(`  ok    ${name}${detail ? '  ' + detail : ''}`); return; }
    failures.push(name);
    console.log(`  FAIL  ${name}${detail ? '  ' + detail : ''}`);
};

const browser = await chromium.launch({
    headless: !headed,
    args: ['--enable-unsafe-webgpu', '--use-angle=metal', '--enable-features=Vulkan,WebGPU'],
});
const page = await browser.newPage();

// Every beacon payload, captured instead of sent.
const events = [];
await page.route('**/a/event', async (route) => {
    try { events.push(JSON.parse(route.request().postData() || '{}')); } catch { /* not JSON */ }
    await route.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true}' });
});

const logLines = [];
page.on('console', (m) => {
    const t = m.text();
    logLines.push(t);
    if (m.type() === 'error') console.log('  [page error]', t.slice(0, 180));
});
page.on('pageerror', (e) => console.log('  [page exception]', e.message));
page.on('dialog', async (d) => { console.log(`  [alert] ${d.message()}`); await d.dismiss(); });

await page.goto(origin, { waitUntil: 'domcontentloaded' });

const hasAdapter = await page.evaluate(async () =>
    !!(navigator.gpu && await navigator.gpu.requestAdapter().catch(() => null)));
if (!hasAdapter) {
    console.error('No WebGPU adapter in this browser. Nothing was tested.');
    await browser.close();
    process.exit(1);
}

// Vue has to hydrate before the picker's change handler exists.
await page.waitForFunction(() => {
    const el = document.querySelector('input[type="radio"][value="percentage"]');
    return !!el && !el.disabled;
}, null, { timeout: 30_000 });
await page.waitForTimeout(2000);
await page.check('input[type="radio"][value="percentage"]');

console.log(`\n${headed ? 'headed' : 'headless'} run, ${files.length} images from ${path.basename(dir)}`);
await page.setInputFiles('#file-upload', files);
await page.waitForSelector('.selected-files .action-buttons .btn-primary', { timeout: 60_000 });
await page.click('.selected-files .action-buttons .btn-primary');
console.log('pressed Stack, waiting for the run to finish...\n');

// Done when the warp beacon lands, which is emitted once per stack at the end
// of logWarpStats. Watch for the error card too, or a broken run waits out the
// full timeout and reports a telemetry failure that is really a stack failure.
const started = Date.now();
let errorText = null;
while (Date.now() - started < timeoutMs) {
    if (events.some(e => e?.props?.step === 'stack_warp')) break;
    try {
        errorText = await page.evaluate(() => {
            const el = document.querySelector('.error-message');
            return el && el.offsetParent ? el.querySelector('p')?.textContent?.trim() : null;
        });
    } catch { /* mid-navigation; ask again */ }
    if (errorText) break;
    await page.waitForTimeout(1000);
}

const steps = events.filter(e => e?.event === 'stack_step').map(e => e.props);
const grid = steps.find(p => p.step === 'stack_ap_grid_built');
const warp = steps.find(p => p.step === 'stack_warp');

if (errorText) console.log(`run ended on the error card: ${errorText}\n`);
console.log(`steps seen: ${steps.map(p => p.step).join(', ') || '(none)'}\n`);

console.log('stack_ap_grid_built');
check('step reached the beacon', !!grid);
if (grid) {
    console.log(`        ${JSON.stringify(grid)}`);
    for (const k of ['ap_kept', 'ap_total', 'ap_span_x', 'ap_span_y', 'ap_patch', 'ap_radius']) {
        check(`${k} present`, grid[k] != null, `= ${grid[k]}`);
    }
    // Auto sizing only runs when a reference frame was available, so these are
    // allowed to be absent - but not silently: say which case this run hit.
    if (grid.ap_below_bar == null) {
        console.log('  note  auto sizing did not run (manual override or no reference), so ap_below_bar/ap_probe_share/ap_target_px are absent by design');
    } else {
        for (const k of ['ap_below_bar', 'ap_probe_share', 'ap_target_px']) {
            check(`${k} present`, grid[k] != null, `= ${grid[k]}`);
        }
    }
    check('ap_kept <= ap_total', grid.ap_kept <= grid.ap_total, `${grid.ap_kept}/${grid.ap_total}`);
}

console.log('\nstack_warp');
check('step reached the beacon', !!warp);
if (warp) {
    console.log(`        ${JSON.stringify(warp)}`);
    check('warp_ncc present', warp.warp_ncc != null, `= ${warp.warp_ncc}`);
    check('warp_meas present', warp.warp_meas != null, `= ${warp.warp_meas}`);
    if (warp.warp_locked_on === false) {
        console.log('  note  alignment did not lock on, so the applied-displacement fields are absent by design');
    } else {
        for (const k of ['warp_disagree_pct', 'warp_capped_pct', 'warp_mean_px']) {
            check(`${k} present`, warp[k] != null, `= ${warp[k]}`);
        }
        // The whole point of the field: a number, not a string, and in a range
        // that means something on the 0-smooth / 110-noise scale.
        check('warp_disagree_pct is numeric',
            typeof warp.warp_disagree_pct === 'number' && Number.isFinite(warp.warp_disagree_pct),
            `typeof ${typeof warp.warp_disagree_pct}`);
    }
}

// The in-app log does NOT go to console - addLog pushes into the event bus for
// the UI panel. The channel that actually carries it off the machine is the
// `logs` array on stack_ping, which is the same place a production query would
// read it from, so assert there.
console.log('\nin-app log (via stack_ping payloads)');
const shipped = [];
for (const e of events) {
    for (const key of ['logs', 'logs_tail']) {
        const arr = e?.props?.[key];
        if (Array.isArray(arr)) shipped.push(...arr.filter(l => typeof l === 'string'));
    }
}
const spread = shipped.find(l => l.includes('object size vs median'));
check('"object size vs median" line shipped', !!spread, spread ? spread.slice(0, 150) : '(not found)');
if (!spread) {
    console.log(`  note  ${shipped.length} log lines were shipped; the line is only produced when crop`);
    console.log('        detection set a medianObjectSize, so a run that skipped auto-crop has none.');
    const relevant = shipped.filter(l =>
        /Detected crop size|Skipping crop|Surface mode|can be cropped|Analyzed \d+ images/.test(l));
    for (const l of relevant.slice(0, 8)) console.log(`        ${l.slice(0, 160)}`);
}

await browser.close();

console.log('');
if (failures.length) {
    console.log(`${failures.length} failing check(s): ${failures.join(', ')}`);
    process.exit(1);
}
console.log('All telemetry reached the beacon.');
