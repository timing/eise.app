// Does crop detection actually find a bright disc on a big 16-bit Bayer frame?
//
// Usage (dev server must be running):
//   node scripts/crop-bounds-probe.mjs [http://localhost:3000]
//
// Why this exists: job 011qlq02 (2026-12-27, 50x Nikon D500 NEF, 5600x3728,
// full lunar disc) logged "Only 0/5 frames have valid bounds, skipping
// auto-crop" on footage where the Moon was plainly bright — p99 of the raw
// mosaic was 51% of full scale. Skipping the crop skips per-frame centering,
// which is the step the whole planetary path depends on, and the stack came
// back as a smear of offset ghost discs.
//
// The bounds pass runs in WGSL, so this drives the real worker in headless
// Chromium the way scripts/deconv-verify.mjs drives the deconvolution one.
// Headless Chromium returns null from requestAdapter() without the launch
// flags below, and the page has to navigate somewhere real first: navigator.gpu
// only exists in a secure context, so about:blank looks like a missing GPU.
//
// The frame is synthetic on purpose. A real NEF would drag LibRaw, the CFA
// phase maths and the reader into the question; here the only variable left is
// the analysis pass itself, and the expected answer is known exactly — a disc
// of a given diameter at a given centre.
//
// Each size runs up to three lanes:
//   cropDetect    metadataOnly, device-chosen downscale - the call that failed
//                 in the field
//   cropDetectLo  metadataOnly with the manual low-res setting on, which forces
//                 a downscale even where the device would not need one
//   preview       full resolution, no downscale at all, as the control
// A disc the control finds and a downscaled lane misses points straight at the
// downscale. All three missing it points at the threshold or the demosaic.
//
// A last case asks the opposite question: when the GPU genuinely cannot do the
// work, does the worker SAY so? It requests a batch far too large to allocate,
// which is the other way this has failed (EISE-M2), and requires an error. A
// pass here means a bad batch throws instead of handing back zeros that read as
// a black frame.
import { chromium } from 'playwright';

const origin = process.argv[2] || 'http://localhost:3000';

// Sizes worth asking about: the failing frame, the same frame halved (a size
// that needs a smaller factor), and one small enough that no downscale applies
// at all, as a control.
const CASES = [
    // The reported job. The full-resolution control is skipped here: 16-bit
    // RGBA at this size is a 334MB buffer, past the binding cap on most
    // adapters, which is the whole reason the downscale exists.
    { width: 5600, height: 3728, label: 'Nikon D500 NEF (the reported job)', control: false },
    { width: 2800, height: 1864, label: 'half size', control: true },
    { width: 1024, height: 768, label: 'small, below any downscale', control: true },
];

// Fraction of the frame the disc covers, matched to the reported job: the
// post-processor measured 5.7% of pixels lit, which for a disc is a diameter of
// about 27% of the frame height.
const DISC_FRACTION_OF_HEIGHT = 0.34;

const browser = await chromium.launch({
    args: ['--enable-unsafe-webgpu', '--use-angle=metal', '--enable-features=Vulkan,WebGPU'],
});
const page = await browser.newPage();
page.on('console', (m) => {
    const t = m.text();
    // The worker's own GPU lines carry the chosen factor and the stretch, which
    // are the two numbers this probe is really after.
    if (/\[GPU\]|\[prepareBayerData\]/.test(t)) console.log('  ·', t);
    else if (m.type() === 'error') console.log('  [page error]', t);
});
await page.goto(origin, { waitUntil: 'domcontentloaded' });

const hasGpu = await page.evaluate(async () => {
    if (!navigator.gpu) return false;
    return !!(await navigator.gpu.requestAdapter());
});
if (!hasGpu) {
    console.error('No WebGPU adapter in this browser. Nothing was tested.');
    await browser.close();
    process.exit(1);
}

const limits = await page.evaluate(async () => {
    const adapter = await navigator.gpu.requestAdapter();
    const device = await adapter.requestDevice();
    return {
        maxBufferSize: device.limits.maxBufferSize,
        maxStorageBufferBindingSize: device.limits.maxStorageBufferBindingSize,
    };
});
const MB = 1048576;
console.log(`\nadapter limits: maxBufferSize ${(limits.maxBufferSize / MB).toFixed(0)}MB, ` +
    `maxStorageBufferBindingSize ${(limits.maxStorageBufferBindingSize / MB).toFixed(0)}MB`);
console.log('(the binding cap is what picks the analysis downscale factor)\n');

const results = await page.evaluate(async ({ cases, discFraction }) => {
    // type: 'module' is not optional - the worker has static imports, and
    // without it the browser throws on the first one and never posts 'ready'.
    const worker = new Worker('/webgpu_analyze_worker.js', { type: 'module' });
    let nextId = 0;
    const pending = new Map();
    // Everything here is promise-based off worker messages, so every wait gets
    // a deadline. A silent hang is the least useful failure a probe can have.
    const withTimeout = (promise, ms, what) => Promise.race([
        promise,
        new Promise((_, rej) => setTimeout(() => rej(new Error(`timed out after ${ms}ms: ${what}`)), ms)),
    ]);

    let ready, readyFailed;
    const readyPromise = new Promise((res, rej) => { ready = res; readyFailed = rej; });
    worker.onmessage = (e) => {
        const { type, requestId } = e.data;
        if (type === 'ready') { ready(); return; }
        if (type === 'init-error') { readyFailed(new Error(e.data.error)); return; }
        if (type === 'max-batch-size') {
            const p = pending.get('max-batch');
            if (p) { pending.delete('max-batch'); p.resolve(e.data); }
            return;
        }
        const p = pending.get(requestId);
        if (!p) return;
        pending.delete(requestId);
        if (type === 'analyze-result') p.resolve(e.data.results);
        else if (type === 'analyze-error') p.reject(new Error(e.data.error));
    };
    worker.postMessage({ type: 'init' });
    await withTimeout(readyPromise, 30000, 'worker init');

    // A 16-bit RGGB mosaic: dark sky with a little noise, one bright disc with
    // enough internal texture that Tenengrad has something to score. Values are
    // chosen to match the reported job's measured levels - median 10, p99 about
    // 33700, max about 65200 - so the stretch in prepareBayerData sees the same
    // numbers it saw in the field.
    const makeFrame = (width, height) => {
        const data = new Uint16Array(width * height);
        const cx = width * 0.52, cy = height * 0.46;
        const r = height * discFraction / 2;
        let seed = 12345;
        const rnd = () => {
            seed = (seed * 1103515245 + 12345) & 0x7fffffff;
            return seed / 0x7fffffff;
        };
        for (let y = 0; y < height; y++) {
            for (let x = 0; x < width; x++) {
                const dx = x - cx, dy = y - cy;
                const d = Math.sqrt(dx * dx + dy * dy);
                let v;
                if (d <= r) {
                    // Limb darkening plus coarse "mare" texture.
                    const limb = Math.sqrt(Math.max(0, 1 - (d / r) * (d / r)));
                    const texture = 0.75 + 0.25 * Math.sin(x / 37) * Math.cos(y / 41);
                    v = 20000 + 42000 * limb * texture;
                } else {
                    v = 8 + rnd() * 6;
                }
                data[y * width + x] = Math.min(65535, Math.round(v));
            }
        }
        return data;
    };

    const analyze = (frames, width, height, metadataOnly, lowResCropDetect) => withTimeout(
        new Promise((resolve, reject) => {
            const requestId = ++nextId;
            pending.set(requestId, { resolve, reject });
            worker.postMessage({
                type: 'analyze-batch',
                frames,
                width,
                height,
                bayerPattern: 0,     // RGGB, the GPU index the reported job used
                threshold: 0.1,      // the value useDebayerReader passes for crop detect
                requestId,
                metadataOnly,
                grayOnly: false,
                lowResCropDetect,
            });
        }), 120000, `analyze ${width}x${height} metadataOnly=${metadataOnly}`);

    const maxBatch = (width, height, bitDepth) => withTimeout(new Promise((resolve) => {
        pending.set('max-batch', { resolve });
        worker.postMessage({ type: 'get-max-batch-size', width, height, bitDepth });
    }), 30000, 'get-max-batch-size');

    const out = [];
    for (const c of cases) {
        const expectedDiameter = Math.round(c.height * discFraction);
        const info = await maxBatch(c.width, c.height, 16);
        const lanes = [
            { name: 'cropDetect', metadataOnly: true, lowRes: false },
            { name: 'cropDetectLo', metadataOnly: true, lowRes: true },
        ];
        if (c.control) lanes.push({ name: 'preview', metadataOnly: false, lowRes: false });
        const runs = {};
        for (const lane of lanes) {
            try {
                const data = makeFrame(c.width, c.height);
                const res = await analyze([{ data, index: 0 }], c.width, c.height, lane.metadataOnly, lane.lowRes);
                const r = res[0];
                runs[lane.name] = {
                    bounds: r.bounds
                        ? { x: r.bounds.x, y: r.bounds.y, width: r.bounds.width, height: r.bounds.height }
                        : null,
                    sharpness: r.sharpness,
                    analyzeFactor: r.analyzeFactor,
                };
            } catch (err) {
                runs[lane.name] = { error: err.message };
            }
        }
        out.push({ ...c, expectedDiameter, analyzeFactor: info.analyzeFactor, runs,
            limits: { maxBufferSize: info.maxBufferSize, maxBindingSize: info.maxBindingSize } });
    }

    // Deliberate overrun. Sized off the worker's OWN device limits, because
    // those are what it allocates against and they are not the page's.
    const info = await maxBatch(1024, 768, 16);
    const px = 1024 * 768;
    // moments is the largest buffer at 24 B/px; ask for enough frames that it
    // cannot possibly fit.
    const hugeBatch = Math.ceil(info.maxBufferSize / (px * 24)) + 8;
    let loudFailure;
    try {
        const frame = makeFrame(1024, 768);
        const frames = Array.from({ length: hugeBatch }, (_, i) => ({ data: frame.slice(), index: i }));
        const res = await analyze(frames, 1024, 768, true, false);
        loudFailure = {
            threw: false,
            batch: hugeBatch,
            firstBounds: res[0]?.bounds ? `${res[0].bounds.width}x${res[0].bounds.height}` : 'null',
            firstSharpness: res[0]?.sharpness,
        };
    } catch (err) {
        loudFailure = { threw: true, batch: hugeBatch, message: err.message };
    }

    worker.terminate();
    return { cases: out, loudFailure };
}, { cases: CASES, discFraction: DISC_FRACTION_OF_HEIGHT });

let failures = 0;
for (const r of results.cases) {
    console.log(`${r.width}x${r.height}  ${r.label}`);
    console.log(`  expected disc: about ${r.expectedDiameter}px across, ` +
        `analyze factor ${r.analyzeFactor}`);
    for (const [lane, run] of Object.entries(r.runs)) {
        if (run.error) {
            failures++;
            console.log(`  ${lane.padEnd(13)} ERROR  ${run.error}`);
            continue;
        }
        if (!run.bounds) {
            failures++;
            console.log(`  ${lane.padEnd(13)} FAIL   no bounds at all ` +
                `(factor ${run.analyzeFactor}, sharpness ${run.sharpness})`);
            continue;
        }
        const b = run.bounds;
        const size = Math.max(b.width, b.height);
        // Generous: the box filter and the threshold both move the edge a
        // little, so anything within 25% of the true diameter is a pass. The
        // failure this is hunting is "nothing found", not "found, off by 3px".
        const ok = Math.abs(size - r.expectedDiameter) / r.expectedDiameter < 0.25;
        if (!ok) failures++;
        console.log(`  ${lane.padEnd(13)} ${ok ? 'ok  ' : 'FAIL'}   ` +
            `${b.width}x${b.height} at (${b.x}, ${b.y}), size ${size}px ` +
            `(factor ${run.analyzeFactor}, sharpness ${run.sharpness?.toFixed?.(4) ?? run.sharpness})`);
    }
    console.log('');
}

console.log('a batch too large to allocate must fail, not return zeros');
const lf = results.loudFailure;
if (lf.threw) {
    console.log(`  ok     ${lf.batch} frames threw: ${lf.message.slice(0, 110)}`);
} else {
    failures++;
    console.log(`  FAIL   ${lf.batch} frames returned normally ` +
        `(bounds ${lf.firstBounds}, sharpness ${lf.firstSharpness}) - ` +
        `a frame the GPU never measured came back as data`);
}
console.log('');

await browser.close();

if (failures) {
    console.log(`${failures} failing lane(s). A crop-detect lane that finds nothing while the ` +
        `preview lane finds the disc means the downscale, not the threshold, is at fault.`);
    process.exit(1);
}
console.log('All lanes found the disc.');
