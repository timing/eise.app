// End-to-end smoke test for the stacking flows, driven through the real UI.
//
// Usage (dev server must be running):
//   node scripts/stack-smoke.mjs <file> [more files ...]
//        [--mode combine|batch] [--expect post-processor|error]
//        [--percentage N] [--origin http://localhost:3000] [--timeout 600]
//        [--headed] [--screenshot path.png] [--manual-threshold]
//        [--crop-margin N] [--surface]
//
// One file  -> selects it and presses Stack.
// Several   -> answers the batch dialog ("Combine into one" by default,
//              --mode batch for "Stack separately").
//
// Why this exists: multi-AVI combined stacking had no branch in processFiles at
// all, so pressing Stack silently returned the user to the batch dialog (GitHub
// issue #9). A selection reaching no reader looks identical to a selection that
// is still loading, which is why it went unnoticed - only something that clicks
// through the flow and insists on an outcome catches it.
//
// --expect error is for selections that CANNOT be stacked (MJPEG files asked to
// combine, SER mixed with AVI): those must land on the actionable error card,
// never back on the batch dialog.
//
// Headless Chromium needs the WebGPU flags below or requestAdapter() returns
// null and every run dies on "GPU required" instead of testing anything.
import { chromium } from 'playwright';
import path from 'node:path';

const argv = process.argv.slice(2);
function flag(name, fallback) {
    const i = argv.indexOf(`--${name}`);
    if (i === -1) return fallback;
    const value = argv[i + 1];
    argv.splice(i, 2);
    return value;
}
const mode = flag('mode', 'combine');
const expected = flag('expect', 'post-processor');
const percentage = flag('percentage', null);
const origin = flag('origin', 'http://localhost:3000');
const headed = argv.includes('--headed') && argv.splice(argv.indexOf('--headed'), 1);
// --no-gpu drops the WebGPU launch flags, so navigator.gpu exists but
// requestAdapter() returns null: the same no_adapter state a Chrome on Linux
// without Vulkan reports, and the one behind the "can't access the GPU" card.
const noGpu = argv.includes('--no-gpu') && argv.splice(argv.indexOf('--no-gpu'), 1);
// --low-res forces the "Always use low-res analysis" setting on, which raises
// the analysis downscale FLOOR to 2. On a desktop GPU the automatic factor is
// almost always 1 (the buffer limits are generous), so without this the
// reduced-resolution path never executes here and a sweep on this machine
// cannot tell you whether it works. With it on, a 16-bit Bayer file exercises
// decimateBayerFrames end to end, which is the path mobile camera RAW takes.
const lowRes = argv.includes('--low-res') && argv.splice(argv.indexOf('--low-res'), 1);
const timeoutMs = Number(flag('timeout', '600')) * 1000;
// Reaching the post-processor says routing works, not that the stack is good.
// A screenshot is the cheapest way to compare two builds on the SAME file -
// which is how "this capture used to centre properly" gets settled.
const screenshot = flag('screenshot', null);
const manualThreshold = argv.includes('--manual-threshold') && argv.splice(argv.indexOf('--manual-threshold'), 1);
// Crop margin, as a percentage of the detected object size. The default is 10
// and the slider goes to 200. It matters far more than it looks: a large
// margin asks for a crop window that may not fit around a planet sitting away
// from the frame centre, and the window is then clamped back inside, which
// shows up as the subject sitting off-centre in the crop. See
// CROP_OVERHANG_WIP.md - 10 and 15 were clean on the Mars SER, 25 and 55 were
// not. Any report of a capture that "used to work" should name its margin.
const cropMargin = flag('crop-margin', null);
// Sun/Moon vs planet. Worth driving from here because the combination that
// broke - surface mode plus manual threshold - cannot be reached any other way
// from a script, and it is the combination 114 production runs a month hit.
const surfaceMode = argv.includes('--surface') && argv.splice(argv.indexOf('--surface'), 1);
const files = argv.map(f => path.resolve(f));

if (files.length === 0) {
    console.error('usage: node scripts/stack-smoke.mjs <file> [...] [--mode combine|batch] [--expect post-processor|error]');
    process.exit(2);
}

const browser = await chromium.launch({
    headless: !headed,
    args: noGpu ? [] : ['--enable-unsafe-webgpu', '--use-angle=metal', '--enable-features=Vulkan,WebGPU'],
});
const page = await browser.newPage();
page.on('console', (m) => {
    const t = m.text();
    if (m.type() === 'error') console.log('  [page error]', t.slice(0, 200));
    else if (/Reader|reader|stacking|Stack|fallback|mediabunny|ffmpeg|analyzeBatch: bitDepth|LibRaw/i.test(t)) console.log('  [page]', t.slice(0, 160));
});
page.on('pageerror', (e) => console.log('  [page exception]', e.message));
page.on('dialog', async (d) => { console.log(`  [alert] ${d.message()}`); await d.dismiss(); });

if (surfaceMode) {
    await page.addInitScript(() => {
        const raw = localStorage.getItem('eise-settings');
        const parsed = raw ? JSON.parse(raw) : {};
        parsed.targetType = 'sun-moon';
        localStorage.setItem('eise-settings', JSON.stringify(parsed));
    });
}

if (cropMargin) {
    await page.addInitScript((pct) => {
        const raw = localStorage.getItem('eise-settings');
        const parsed = raw ? JSON.parse(raw) : {};
        parsed.cropMarginPercent = Number(pct);
        localStorage.setItem('eise-settings', JSON.stringify(parsed));
    }, cropMargin);
}

if (lowRes) {
    // Seeded before any page script runs, so FileUploader's loadSettings sees
    // it and its "user has never touched this" mobile default does not fight.
    await page.addInitScript(() => {
        const raw = localStorage.getItem('eise-settings');
        const parsed = raw ? JSON.parse(raw) : {};
        parsed.lowResCropDetect = true;
        localStorage.setItem('eise-settings', JSON.stringify(parsed));
    });
}

await page.goto(origin, { waitUntil: 'domcontentloaded' });

const gpu = await page.evaluate(async () => ({
    api: !!navigator.gpu,
    adapter: !!(navigator.gpu && await navigator.gpu.requestAdapter().catch(() => null)),
}));
if (noGpu) {
    console.log(`no-gpu run: navigator.gpu=${gpu.api}, adapter=${gpu.adapter}`);
    if (gpu.adapter) console.log('  (warning: an adapter was still handed out, so this is not a faithful no-GPU run)');
} else if (!gpu.adapter) {
    console.error('No WebGPU adapter in this browser. Nothing was tested.');
    await browser.close();
    process.exit(1);
}

// Vue has to hydrate before the picker's change handler exists: setting the
// input's files before that is accepted by the DOM and then ignored, which
// looks exactly like the bug under test.
await page.waitForFunction(() => {
    const el = document.querySelector('input[type="radio"][value="percentage"]');
    return !!el && !el.disabled;
}, null, { timeout: 30_000 });
await page.waitForTimeout(2000);

// Percentage mode, so a run finishes without a human picking a threshold.
// --manual-threshold leaves it off on purpose: the run then stops at the
// quality selector, which is where the sharpest-frame preview lives. That
// preview is built by a different path from the final stack, so "the planet is
// off-centre in the preview" and "the stack is centred" can both be true, and
// the only way to tell them apart is to look at each.
if (!manualThreshold) await page.check('input[type="radio"][value="percentage"]');
if (percentage) await page.fill('.opt-inline .number-input', String(percentage));

console.log(`selecting ${files.length} file(s): ${files.map(f => path.basename(f)).join(', ')}`);
await page.setInputFiles('#file-upload', files);

// Only multiple SER/AVI raise the batch question; image sequences go straight
// to the Stack button, so look for the dialog rather than assume it.
const hasDialog = await page.waitForSelector('.batch-choice-dialog', { timeout: 15_000 }).then(() => true).catch(() => false);

if (hasDialog) {
    console.log(`batch dialog: ${(await page.textContent('.batch-choice-dialog h4')).trim()}`);
    const button = mode === 'batch' ? '.batch-choice-buttons button.btn-primary' : '.batch-choice-buttons button.btn-secondary';
    await page.click(button);
    console.log(`chose: ${mode === 'batch' ? 'Stack separately' : 'Combine into one'}`);
    if (mode === 'batch') {
        // Batch mode queues the files and waits for its own Start press.
        await page.waitForSelector('.batch-start', { timeout: 30_000 });
        await page.click('.batch-start');
        console.log('started the batch');
    }
} else {
    await page.waitForSelector('.selected-files .action-buttons .btn-primary', { timeout: 60_000 });
    await page.click('.selected-files .action-buttons .btn-primary');
    console.log('pressed Stack');
}

// Ways a run can end: the post-processor (success), an error card, the batch
// dialog returning (the issue-9 loop), or a prompt that wants a human.
const started = Date.now();
let lastCaption = '';
let outcome = null;
// The app navigates when it reaches the post-processor, and a poll that lands
// mid-navigation throws "Execution context was destroyed". That is the harness
// racing the page, not a failed stack: it reproduced roughly 1 run in 6 on an
// unchanged case and turned a passing sweep into two phantom failures. Treat
// the teardown errors as "ask again in a moment".
const TRANSIENT = /Execution context was destroyed|Target closed|Target page, context or browser has been closed|frame was detached/i;
while (Date.now() - started < timeoutMs) {
    let state;
    try {
        state = await page.evaluate(() => {
        // index.vue keeps the colour-profile and quality steps mounted behind
        // v-show, so presence in the DOM says nothing. Only a laid-out element
        // is actually on screen.
        const visible = (sel) => {
            const el = document.querySelector(sel);
            return !!el && !!el.offsetParent;
        };
        return {
            url: location.pathname,
            error: visible('.error-message') ? document.querySelector('.error-message p')?.textContent?.trim() : null,
            dialog: visible('.batch-choice-dialog'),
            webgpuDialog: visible('.webgpu-dialog'),
            colorProfile: visible('.thumbnails .thumbnail-wrapper'),
            quality: visible('.quality-selector, .threshold-controls'),
            cancelled: visible('.cancelled-message'),
            caption: document.querySelector('.caption')?.innerText?.trim() || '',
            };
        });
    } catch (e) {
        if (!TRANSIENT.test(e?.message || '')) throw e;
        await page.waitForTimeout(250);
        continue;
    }
    if (state.caption && state.caption !== lastCaption) {
        lastCaption = state.caption;
        console.log(`  ${state.caption}`);
    }
    if (state.webgpuDialog) {
        // No adapter: the app offers CPU instead of failing. Take it, the way
        // a user staring at the dialog would.
        console.log('  GPU unavailable dialog: continuing with CPU');
        await page.click('.webgpu-dialog .continue-button');
        await page.waitForTimeout(1000);
        continue;
    }
    if (state.url.includes('post-processor')) { outcome = 'post-processor'; break; }
    if (state.error) { outcome = `error: ${state.error}`; break; }
    if (state.dialog) { outcome = 'back at the batch dialog (issue 9)'; break; }
    if (state.colorProfile) {
        // Files that do not declare a Bayer pattern (most AVI) ask the user to
        // pick one. Take the auto-detected thumbnail and carry on, so the test
        // still covers everything downstream of the picker.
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

const ok = expected === 'error'
    ? !!outcome && outcome.startsWith('error:')
    : outcome === expected;
console.log(`\noutcome: ${outcome || 'timed out'}`);
console.log(`expected: ${expected} - ${ok ? 'PASS' : 'FAIL'}`);
if (screenshot) {
    // Let the post-processor paint its canvas before capturing.
    await page.waitForTimeout(3000);
    await page.screenshot({ path: screenshot, fullPage: true });
    console.log(`screenshot: ${screenshot}`);
}
await browser.close();
process.exit(ok ? 0 : 1);
