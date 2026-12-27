// Does Sun/Moon mode survive the trip to the stacker?
//
// Usage (dev server must be running):
//   node scripts/surface-mode-verify.mjs ["Eise-test-files/saturn images"] [--count 40] [--headed]
//
// Surface mode decides three things at once: the reader skips the crop, centres
// are pinned to the frame centre, and alignment searches +-34px instead of
// +-8px. Those only make sense together.
//
// It used to be a parameter threaded by hand from FileUploader through the
// reader into createAPGrid. Manual-threshold and continuous runs break that
// chain: the reader hands off through a `quality-selection-ready` event and the
// value has to be re-attached coming back. Seven of the eight emit sites never
// attached it, so it arrived as false. The reader had already skipped the crop
// for surface footage, and then the stacker aligned it as a planet with an 8px
// search radius - no crop AND the small radius, which is the worst pairing
// available. 114 production runs in 30 days, and never once the other way
// round, which is what a dropped flag defaulting to false looks like.
//
// The fix moved it into useProcessingState, so this asserts the end state
// rather than the plumbing: run the exact broken combination and read the
// search radius back off the beacon.
//
// The beacon is stubbed: a verification run must never write to production.
import { chromium } from 'playwright';
import { readdirSync, statSync } from 'node:fs';
import path from 'node:path';

const argv = process.argv.slice(2);
function flag(name, fallback) {
    const i = argv.indexOf(`--${name}`);
    if (i === -1) return fallback;
    const v = argv[i + 1];
    argv.splice(i, 2);
    return v;
}
const count = Number(flag('count', '40'));
const origin = flag('origin', 'http://localhost:3000');
const timeoutMs = Number(flag('timeout', '600')) * 1000;
const headed = argv.includes('--headed') && argv.splice(argv.indexOf('--headed'), 1);
const target = path.resolve(argv[0] || 'Eise-test-files/saturn images');

const files = statSync(target).isDirectory()
    ? readdirSync(target).filter(f => /\.(png|jpe?g|tiff?|webp)$/i.test(f)).sort()
        .slice(0, count).map(f => path.join(target, f))
    : [target];
if (!files.length) { console.error(`no images in ${target}`); process.exit(2); }

const SURFACE_RADIUS = 34;
const PLANETARY_RADIUS = 8;

const failures = [];
const check = (name, ok, detail = '') => {
    if (!ok) failures.push(name);
    console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${name}${detail ? '  ' + detail : ''}`);
};

const browser = await chromium.launch({
    headless: !headed,
    args: ['--enable-unsafe-webgpu', '--use-angle=metal', '--enable-features=Vulkan,WebGPU'],
});
const page = await browser.newPage();

const events = [];
await page.route('**/a/event', async (route) => {
    try { events.push(JSON.parse(route.request().postData() || '{}')); } catch { /* not JSON */ }
    await route.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true}' });
});

// Sun/Moon mode, exactly as the radio in FileUploader sets it.
await page.addInitScript(() => {
    const raw = localStorage.getItem('eise-settings');
    const parsed = raw ? JSON.parse(raw) : {};
    parsed.targetType = 'sun-moon';
    localStorage.setItem('eise-settings', JSON.stringify(parsed));
});
await page.goto(origin, { waitUntil: 'domcontentloaded' });

if (!await page.evaluate(async () => !!(navigator.gpu && await navigator.gpu.requestAdapter().catch(() => null)))) {
    console.error('No WebGPU adapter in this browser. Nothing was tested.');
    await browser.close();
    process.exit(1);
}

await page.waitForFunction(() => {
    const el = document.querySelector('input[type="radio"][value="percentage"]');
    return !!el && !el.disabled;
}, null, { timeout: 30_000 });
await page.waitForTimeout(2000);

// Manual threshold on purpose: that is the path that loses the flag. Leaving
// the percentage radio alone is what routes the run through the quality
// selector and therefore through the event handoff.
console.log(`\nsurface mode + manual threshold, ${files.length} frames from ${path.basename(target)}`);
await page.setInputFiles('#file-upload', files);
await page.waitForSelector('.selected-files .action-buttons .btn-primary', { timeout: 60_000 });
await page.click('.selected-files .action-buttons .btn-primary');

// Through the quality selector, which is the handoff under test.
await page.waitForSelector('.stack-btn', { timeout: timeoutMs });
console.log('reached the quality selector, stacking...');
await page.click('.stack-btn');

// stack_ap_grid_built carries ap_radius, so the answer arrives on the beacon.
const started = Date.now();
let grid = null;
while (Date.now() - started < timeoutMs) {
    grid = events.filter(e => e?.event === 'stack_step')
        .map(e => e.props).find(p => p.step === 'stack_ap_grid_built');
    if (grid) break;
    await page.waitForTimeout(500);
}
await browser.close();

console.log('');
if (!grid) {
    console.log('  FAIL  stack_ap_grid_built never arrived, so nothing could be checked');
    process.exit(1);
}
console.log(`        ${JSON.stringify({ ap_radius: grid.ap_radius, ap_patch: grid.ap_patch, ap_kept: grid.ap_kept, ap_total: grid.ap_total })}`);
check(`search radius is ${SURFACE_RADIUS}px, not ${PLANETARY_RADIUS}px`,
    grid.ap_radius === SURFACE_RADIUS,
    `= ${grid.ap_radius}px${grid.ap_radius === PLANETARY_RADIUS ? '  (surface mode was lost on the way to the stacker)' : ''}`);

console.log('');
if (failures.length) { console.log(`${failures.length} failing check(s)`); process.exit(1); }
console.log('Surface mode reached the stacker.');
