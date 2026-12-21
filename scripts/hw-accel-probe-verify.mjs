// Verification for the `prefer-hardware` decode probe shipped 2026-12-21.
//
// Usage (dev server must be running):
//   node scripts/hw-accel-probe-verify.mjs [--headed] [http://localhost:3000]
//
// Two questions, in order of how likely they are to kill the idea:
//
//   PART A - does the signal even vary? If Chrome answers `supported: true`
//     for every codec under hardwareAcceleration:'prefer-hardware', the probe
//     carries no information and the whole plan is dead. Cheapest possible
//     test, so it runs first and on synthetic codec strings, no files needed.
//
//   PART B - does it reach analytics? Drives the real app with a real file and
//     asserts stack_start actually carries `codec` and `hw_accel`. A prop that
//     never lands is the classic way an "experiment" quietly measures nothing.
//
// Analytics interception is MANDATORY here, not a convenience: the beacon
// posts to the production endpoint, so every request is stubbed with a 200 and
// never leaves the machine. A verification run must not write to prod.
//
// HEADLESS CAVEAT: headless Chromium usually has no real video decode stack,
// so prefer-hardware can read false for everything and look like a strong
// signal when it is an artefact. The run reports which mode it used; trust
// --headed for the actual answer.
import { chromium } from 'playwright';
import { existsSync } from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const headed = args.includes('--headed');
const origin = args.find(a => a.startsWith('http')) || 'http://localhost:3000';

const CODECS = [
    ['avc1.42E01E', 'H.264 Baseline 8-bit'],
    ['avc1.640028', 'H.264 High 8-bit 4:2:0'],
    ['avc1.6E0033', 'H.264 High10 (10-bit)'],
    ['avc1.7A0033', 'H.264 High 4:2:2'],
    ['hvc1.1.6.L93.B0', 'HEVC Main'],
    ['hev1.2.4.L120.B0', 'HEVC Main10'],
    ['vp8', 'VP8'],
    ['vp09.00.10.08', 'VP9 Profile 0'],
    ['av01.0.04M.08', 'AV1 Main'],
];

const browser = await chromium.launch({
    headless: !headed,
    args: ['--enable-unsafe-webgpu', '--use-angle=metal', '--enable-features=Vulkan,WebGPU'],
});
const page = await browser.newPage();

// Stub the analytics endpoint. Capture the payloads, answer 200, send nothing.
const events = [];
await page.route('**/a/event', async (route) => {
    try { events.push(JSON.parse(route.request().postData() || '{}')); } catch { /* ignore */ }
    await route.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true}' });
});
await page.route('**/gallery.eise.app/**', async (route) => {
    if (route.request().url().includes('/a/event')) return route.fallback();
    await route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
});

const fail = [];
await page.goto(origin, { waitUntil: 'domcontentloaded' });

console.log(`\nmode: ${headed ? 'HEADED (trust this one)' : 'HEADLESS (hardware decode may be absent — see caveat)'}`);

// ---------------------------------------------------------------- PART A
console.log(`\n=== A. Does prefer-hardware vary by codec? ===`);
console.log(`  ${'codec'.padEnd(20)} ${'description'.padEnd(24)} ${'baseline'.padStart(9)} ${'prefer-hw'.padStart(10)}`);
const matrix = await page.evaluate(async (codecs) => {
    if (typeof VideoDecoder === 'undefined') return null;
    const out = [];
    for (const [codec, label] of codecs) {
        const cfg = { codec, codedWidth: 1920, codedHeight: 1080 };
        let base = null, hw = null;
        try { base = !!(await VideoDecoder.isConfigSupported(cfg))?.supported; } catch (e) { base = `err:${e.name}`; }
        try { hw = !!(await VideoDecoder.isConfigSupported({ ...cfg, hardwareAcceleration: 'prefer-hardware' }))?.supported; } catch (e) { hw = `err:${e.name}`; }
        out.push({ codec, label, base, hw });
    }
    return out;
}, CODECS);

if (!matrix) {
    fail.push('VideoDecoder is undefined in this browser context');
} else {
    for (const r of matrix) {
        console.log(`  ${r.codec.padEnd(20)} ${r.label.padEnd(24)} ${String(r.base).padStart(9)} ${String(r.hw).padStart(10)}`);
    }
    const hwVals = new Set(matrix.map(r => String(r.hw)));
    const differs = matrix.some(r => r.base === true && r.hw === false);
    console.log(`\n  distinct prefer-hardware answers: ${[...hwVals].join(', ')}`);
    if (hwVals.size === 1 && hwVals.has('true')) {
        fail.push('prefer-hardware answered true for EVERY codec — the probe carries no signal here');
    } else if (!differs) {
        console.log('  NOTE: no codec where baseline=true but prefer-hardware=false.');
        console.log('        That pair is the case the probe exists to catch.');
    } else {
        console.log('  GOOD: at least one codec is decodable but not hardware-decodable.');
    }
}

// ---------------------------------------------------------------- PART B
const file = args.find(a => !a.startsWith('-') && !a.startsWith('http'))
    || path.resolve('Eise-test-files/jupiter-biscuit-discord-2026-04-30.mp4');
console.log(`\n=== B. Do codec + hw_accel reach analytics? ===`);
if (!existsSync(file)) {
    console.log(`  SKIP — no test file at ${file}`);
} else {
    console.log(`  file: ${path.basename(file)}`);
    // Selecting a file is not enough: the app waits for an explicit Stack
    // press, same sequence scripts/stack-smoke.mjs drives. Percentage mode
    // first so nothing stops to ask a human for a threshold.
    await page.waitForTimeout(2000);
    await page.check('input[type="radio"][value="percentage"]').catch(() => {});
    await page.setInputFiles('#file-upload', file);
    await page.waitForSelector('.selected-files .action-buttons .btn-primary', { timeout: 60_000 });
    await page.click('.selected-files .action-buttons .btn-primary');
    // No WebGPU adapter in this browser means the GPU card appears instead of
    // a run; continue on the CPU path, the probe is upstream of either.
    const gpuDialog = await page.waitForSelector('.webgpu-dialog', { timeout: 4000 }).then(() => true).catch(() => false);
    if (gpuDialog) {
        console.log('  GPU unavailable dialog: continuing with CPU');
        await page.click('.webgpu-dialog .continue-button');
    }
    const deadline = Date.now() + 90_000;
    let start = null;
    while (Date.now() < deadline && !start) {
        start = events.find(e => e?.event === 'stack_start' || e?.name === 'stack_start');
        if (!start) await page.waitForTimeout(500);
    }
    if (!start) {
        fail.push(`no stack_start beacon within 90s (saw: ${[...new Set(events.map(e => e?.event || e?.name))].join(', ') || 'nothing'})`);
    } else {
        const props = start.props || start.properties || start;
        console.log(`  stack_start props: reader=${props.reader} file_type=${props.file_type}`);
        console.log(`                     codec=${JSON.stringify(props.codec)}  hw_accel=${JSON.stringify(props.hw_accel)}`);
        if (!('codec' in props)) fail.push('stack_start carries no `codec` prop');
        else if (props.codec == null) fail.push('`codec` present but null — probe did not resolve a codec string');
        if (!('hw_accel' in props)) fail.push('stack_start carries no `hw_accel` prop');
    }
}

await browser.close();

console.log(`\n=== Result ===`);
if (fail.length) {
    for (const f of fail) console.log(`  FAIL  ${f}`);
    process.exit(1);
}
console.log('  All checks passed.');
