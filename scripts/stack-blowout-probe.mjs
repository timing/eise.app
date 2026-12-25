// Why does a stack come out white? Drive the real app and read the numbers.
//
// Usage (dev server must be running):
//   node scripts/stack-blowout-probe.mjs <file> [--margin N] [--percentage N]
//        [--max-frames N] [--headed] [--timeout 900] [--origin http://localhost:3000]
//
// A clipped stack has exactly three places it can come from, and they are
// told apart by numbers the app already prints:
//
//   1. the accumulator        -> [Finalize] maxNormalized. Above 1.0 means the
//                                stack was already blown before post-processing.
//   2. brightness normalizing -> [WarpBatchFullyGpu] refBrightness, which is
//                                divided by each frame's own mean. A refBrightness
//                                in 0-255 units against a frame mean in 0-1 units
//                                multiplies every sample by ~255.
//   3. post-processing        -> the unprocessed export is taken BEFORE any of it,
//                                so if that export is clean the stack is clean.
//
// So the run ends by pressing "PNG 16-bit unprocessed" and measuring it with
// scripts/stack-levels.mjs. That export writes image16 straight from the stack's
// float32 with no stretch, which is what makes it admissible as "the stack's own
// levels" rather than a rendering of them.
//
// The full console transcript is always written to a file. The filtered view on
// stdout is a convenience; the file is the evidence, because the line that
// explains a run is regularly one the filter did not anticipate.
import { chromium } from 'playwright';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const argv = process.argv.slice(2);
function flag(name, fallback) {
    const i = argv.indexOf(`--${name}`);
    if (i === -1) return fallback;
    const value = argv[i + 1];
    argv.splice(i, 2);
    return value;
}
const margin = flag('margin', null);
const percentage = flag('percentage', null);
// Continuous mode takes a different stacker entry point entirely
// (stackContinuousLocally, not stackWithWebGPU), so a verdict on one says
// nothing about the other and both need driving.
const qualityMode = flag('quality-mode', 'percentage');
const maxFrames = flag('max-frames', null);
const origin = flag('origin', 'http://localhost:3000');
const timeoutMs = Number(flag('timeout', '900')) * 1000;
const headed = argv.includes('--headed') && argv.splice(argv.indexOf('--headed'), 1);
const file = argv[0] ? path.resolve(argv[0]) : null;

if (!file) {
    console.error('usage: node scripts/stack-blowout-probe.mjs <file> [--margin N] [--percentage N] [--max-frames N] [--headed]');
    process.exit(2);
}

const outDir = mkdtempSync(path.join(tmpdir(), 'eise-blowout-'));
const logPath = path.join(outDir, 'console.log');
const transcript = [];

// Lines that carry a number this probe reasons about. Everything else still
// reaches the transcript file.
const INTERESTING = /\[Finalize\]|maxAccum|avgWeight|pixelsWithData|Center \(|WarpBatchFullyGpu|refBrightness|rightness|Auto stretch|crop|Crop|Reader\]|Stacker\]|sharpness|Sharpness|bit depth|bitDepth|16-bit|8-bit|NaN|accumulator/;

const browser = await chromium.launch({
    headless: !headed,
    args: ['--enable-unsafe-webgpu', '--use-angle=metal', '--enable-features=Vulkan,WebGPU'],
});
const page = await browser.newPage({ acceptDownloads: true });

page.on('console', (m) => {
    const line = `[${m.type()}] ${m.text()}`;
    transcript.push(line);
    if (m.type() === 'error' || INTERESTING.test(m.text())) {
        console.log('  ' + line.slice(0, 300));
    }
    // console.error(someError) reaches here as its message only, and a bare
    // "TypeError: Cannot read properties of undefined" names no file or line,
    // which is close to useless. Pull the stack off the live handle instead.
    if (m.type() === 'error') {
        for (const arg of m.args()) {
            arg.evaluate((e) => (e instanceof Error ? e.stack : null))
                .then((stack) => {
                    if (!stack) return;
                    transcript.push(stack);
                    console.log('  [stack] ' + stack.split('\n').slice(0, 6).join('\n          '));
                })
                .catch(() => {});
        }
    }
});
page.on('pageerror', (e) => {
    transcript.push(`[exception] ${e.message}`);
    console.log('  [exception]', e.message);
});
page.on('dialog', async (d) => { console.log(`  [alert] ${d.message()}`); await d.dismiss(); });

// Never let a probe run write to production analytics.
await page.route('**/a/event', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true}' }));

await page.goto(origin, { waitUntil: 'domcontentloaded' });

const adapter = await page.evaluate(async () =>
    !!(navigator.gpu && await navigator.gpu.requestAdapter().catch(() => null)));
if (!adapter) {
    console.error('No WebGPU adapter. Nothing was tested.');
    await browser.close();
    process.exit(1);
}
console.log(`run: ${headed ? 'headed' : 'headless'} Chromium, WebGPU adapter present`);

await page.waitForFunction(() => {
    const el = document.querySelector('input[type="radio"][value="percentage"]');
    return !!el && !el.disabled;
}, null, { timeout: 30_000 });
await page.waitForTimeout(1500);

await page.check(`input[type="radio"][value="${qualityMode}"]`);
if (percentage) await page.fill('.opt-inline .number-input', String(percentage));

// Crop margin and max frames live behind Advanced.
if (margin || maxFrames) {
    const expanded = await page.getAttribute('.advanced-toggle', 'aria-expanded');
    if (expanded !== 'true') await page.click('.advanced-toggle');
    await page.waitForTimeout(300);
}
if (margin) {
    // A range input needs a real input event for v-model to see it; .fill()
    // on a slider sets the value and Vue keeps the old one.
    await page.evaluate((v) => {
        const el = document.querySelector('input[type="range"][min="5"][max="200"]');
        if (!el) throw new Error('crop margin slider not found');
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
        setter.call(el, String(v));
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
    }, margin);
    const shown = await page.textContent('.slider-row .panel-value');
    console.log(`crop margin set to ${shown.trim()}`);
}

console.log(`selecting ${path.basename(file)}`);
await page.setInputFiles('#file-upload', file);

await page.waitForSelector('.selected-files .action-buttons .btn-primary', { timeout: 120_000 });
await page.click('.selected-files .action-buttons .btn-primary');
console.log('pressed Stack');

const started = Date.now();
let lastCaption = '';
let outcome = null;
while (Date.now() - started < timeoutMs) {
    const state = await page.evaluate(() => {
        const visible = (sel) => {
            const el = document.querySelector(sel);
            return !!el && !!el.offsetParent;
        };
        return {
            url: location.pathname,
            error: visible('.error-message') ? document.querySelector('.error-message p')?.textContent?.trim() : null,
            webgpuDialog: visible('.webgpu-dialog'),
            colorProfile: visible('.thumbnails .thumbnail-wrapper'),
            quality: visible('.quality-selector, .threshold-controls'),
            cancelled: visible('.cancelled-message'),
            caption: document.querySelector('.caption')?.innerText?.trim() || '',
        };
    });
    if (state.caption && state.caption !== lastCaption) {
        lastCaption = state.caption;
        console.log(`  ${state.caption}`);
    }
    if (state.webgpuDialog) {
        await page.click('.webgpu-dialog .continue-button');
        await page.waitForTimeout(1000);
        continue;
    }
    if (state.url.includes('post-processor')) { outcome = 'post-processor'; break; }
    if (state.error) { outcome = `error: ${state.error}`; break; }
    if (state.colorProfile) {
        console.log('  colour profile picker: taking the auto-detected pattern');
        const auto = await page.$('.thumbnails .thumbnail-wrapper.autodetected') || await page.$('.thumbnails .thumbnail-wrapper');
        await auto.click();
        await page.waitForTimeout(1000);
        continue;
    }
    if (state.quality) { outcome = 'waiting on the quality selector (needs a human)'; break; }
    if (state.cancelled) { outcome = 'cancelled'; break; }
    await page.waitForTimeout(500);
}

console.log(`\noutcome: ${outcome || 'timed out'}`);

// Written BEFORE the export attempt. A run that reaches the post-processor
// with a broken image often cannot be exported either, and losing the
// transcript to that second failure costs the evidence for the first.
writeFileSync(logPath, transcript.join('\n') + '\n');

let exported = null;
if (outcome === 'post-processor') try {
    // The unprocessed export is the whole point: it is the stack before the
    // post-processor touches it.
    await page.waitForTimeout(3000);
    await page.click('.btn-export');
    await page.waitForSelector('.export-buttons .export-option', { timeout: 15_000 });
    const [download] = await Promise.all([
        page.waitForEvent('download', { timeout: 120_000 }),
        page.click('.export-buttons .export-option'),   // first option = PNG 16-bit unprocessed
    ]);
    exported = path.join(outDir, download.suggestedFilename());
    await download.saveAs(exported);
    console.log(`saved ${download.suggestedFilename()}`);
} catch (err) {
    console.log(`export failed: ${err.message.split('\n')[0]}`);
}

writeFileSync(logPath, transcript.join('\n') + '\n');
console.log(`console transcript: ${logPath}  (${transcript.length} lines)`);
await browser.close();

if (exported) {
    const r = spawnSync('node', [path.join(import.meta.dirname, 'stack-levels.mjs'), exported], { encoding: 'utf8' });
    process.stdout.write(r.stdout || '');
    process.stderr.write(r.stderr || '');
}

process.exit(outcome === 'post-processor' ? 0 : 1);
