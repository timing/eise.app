// Correctness check for the WebGPU five-band wavelet sharpening.
//
// Usage (dev server must be running):
//   node scripts/wavelet-verify.mjs [http://localhost:3000]
//
// Drives public/webgpu_postprocessor_worker.js in a real browser, same reasons
// as scripts/deconv-verify.mjs: the only thing worth testing is the WGSL, that
// needs a GPU adapter, and navigator.gpu only exists in a secure context so the
// page has to navigate somewhere real first.
//
// The checks, in increasing strength:
//   identity    all gains 1.0 with no floor must return the input EXACTLY.
//               This is the property the whole design rests on: the five bands
//               plus the residual are a decomposition, so they must telescope
//               back. A mis-normalised hat transform or a dropped residual
//               shows up here and nowhere else.
//   alpha       alpha must survive untouched in both colour and luma modes.
//   parity      against a JS port of the a-trous cascade in wasm/wavelet.c,
//               which is what the CPU fallback still runs. The two paths must
//               agree or a browser without WebGPU gets a different picture.
//   suppress    gain 0 on a band must actually remove that scale.
//   floor       a floor with gain 1.0 must change the image. Gain 1.0 is a
//               no-op, so anything that moves can only be the threshold, which
//               is the proof it is a second dimension and not a repackaged gain.
//   luma        luminance-only must leave colour ratios alone.
import { chromium } from 'playwright';

const origin = process.argv[2] || 'http://localhost:3000';

const browser = await chromium.launch({
    args: ['--enable-unsafe-webgpu', '--use-angle=metal', '--enable-features=Vulkan,WebGPU'],
});
const page = await browser.newPage();
page.on('console', (m) => {
    if (m.type() === 'error') console.log('  [page error]', m.text());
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

const results = await page.evaluate(async () => {
    const W = 96, H = 96, N = W * H;

    // ---- reference: a-trous cascade ported from wasm/wavelet.c -------------
    function hatTransform(temp, base, off, st, size, sc) {
        let i = 0;
        for (; i < sc; i++) temp[i] = 2 * base[off + st * i] + base[off + st * (sc - i)] + base[off + st * (i + sc)];
        for (; i + sc < size; i++) temp[i] = 2 * base[off + st * i] + base[off + st * (i - sc)] + base[off + st * (i + sc)];
        for (; i < size; i++) temp[i] = 2 * base[off + st * i] + base[off + st * (i - sc)] + base[off + st * (2 * size - 2 - (i + sc))];
    }
    // One channel, mirroring wavelet_bands() including the on-object mask.
    function refChannel(src, gains, floors) {
        let maxv = 0;
        for (let i = 0; i < N; i++) if (src[i] > maxv) maxv = src[i];
        const cut = maxv * 0.12;
        const mask = new Uint8Array(N);
        let count = 0;
        for (let i = 0; i < N; i++) { mask[i] = src[i] > cut ? 1 : 0; count += mask[i]; }
        const useMask = count >= N / 20;

        let cur = Float32Array.from(src);
        const acc = new Float32Array(N);
        const temp = new Float32Array(Math.max(W, H));
        for (let lev = 0; lev < 5; lev++) {
            const sc = 1 << lev;
            const low = new Float32Array(N);
            for (let row = 0; row < H; row++) {
                hatTransform(temp, cur, row * W, 1, W, sc);
                for (let c = 0; c < W; c++) low[row * W + c] = temp[c] * 0.25;
            }
            for (let col = 0; col < W; col++) {
                hatTransform(temp, low, col, W, H, sc);
                for (let r = 0; r < H; r++) low[r * W + col] = temp[r] * 0.25;
            }
            let thr = 0;
            if (floors[lev] > 0) {
                let s = 0, n = 0;
                for (let i = 0; i < N; i++) {
                    if (useMask && !mask[i]) continue;
                    const d = cur[i] - low[i];
                    s += d * d; n++;
                }
                if (n) thr = floors[lev] * Math.sqrt(s / n);
            }
            for (let i = 0; i < N; i++) {
                let v = cur[i] - low[i];
                if (thr > 0) v = v > thr ? v - thr : (v < -thr ? v + thr : 0);
                acc[i] += gains[lev] * v;
            }
            cur = low;
        }
        for (let i = 0; i < N; i++) acc[i] += cur[i];
        return acc;
    }
    function reference(rgba, gains, floors) {
        const out = new Float32Array(N * 4);
        for (let c = 0; c < 3; c++) {
            const ch = new Float32Array(N);
            for (let i = 0; i < N; i++) ch[i] = rgba[i * 4 + c];
            const r = refChannel(ch, gains, floors);
            for (let i = 0; i < N; i++) out[i * 4 + c] = r[i];
        }
        for (let i = 0; i < N; i++) out[i * 4 + 3] = rgba[i * 4 + 3];
        return out;
    }

    // ---- a planet-ish test frame: disc, bands, grain, dark sky ------------
    let seed = 12345;
    const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return (seed >>> 10) / 2097151; };
    const img = new Float32Array(N * 4);
    for (let y = 0; y < H; y++) {
        for (let x = 0; x < W; x++) {
            const i = (y * W + x) * 4;
            const dx = (x - W / 2) / (W * 0.42), dy = (y - H / 2) / (H * 0.42);
            const inside = dx * dx + dy * dy < 1;
            const base = inside ? 0.55 + 0.18 * Math.sin(y * 0.35) + 0.05 * Math.sin(x * 1.7) : 0.01;
            img[i] = Math.max(0, base + (rnd() - 0.5) * 0.03);
            img[i + 1] = Math.max(0, base * 0.93 + (rnd() - 0.5) * 0.03);
            img[i + 2] = Math.max(0, base * 0.80 + (rnd() - 0.5) * 0.03);
            img[i + 3] = 0.25 + 0.5 * ((x + y) % 3) / 3;  // non-trivial alpha
        }
    }

    // ---- drive the worker -------------------------------------------------
    const worker = new Worker('/webgpu_postprocessor_worker.js');
    let nextId = 0;
    const pending = new Map();
    const ready = new Promise((resolve, reject) => {
        worker.onmessage = (e) => {
            const d = e.data;
            if (d.type === 'ready') return resolve();
            if (d.type === 'init-error') return reject(new Error(d.error));
            const p = pending.get(d.requestId);
            if (!p) return;
            pending.delete(d.requestId);
            if (d.type === 'wavelet-result') p.resolve(d.result);
            else if (d.type === 'wavelet-error') p.reject(new Error(d.error));
        };
    });
    worker.postMessage({ type: 'init' });
    await ready;

    const run = (gains, floors, luminanceOnly = false) => {
        const requestId = ++nextId;
        const copy = new Float32Array(img);
        return new Promise((resolve, reject) => {
            pending.set(requestId, { resolve, reject });
            worker.postMessage({
                type: 'wavelet-bands', requestId, inputData: copy,
                width: W, height: H, gains, floors, luminanceOnly,
            }, [copy.buffer]);
        });
    };

    const maxDiffRGB = (a, b) => {
        let m = 0;
        for (let i = 0; i < N; i++) {
            for (let c = 0; c < 3; c++) m = Math.max(m, Math.abs(a[i * 4 + c] - b[i * 4 + c]));
        }
        return m;
    };
    const maxDiffAlpha = (a, b) => {
        let m = 0;
        for (let i = 0; i < N; i++) m = Math.max(m, Math.abs(a[i * 4 + 3] - b[i * 4 + 3]));
        return m;
    };

    const ONE = [1, 1, 1, 1, 1], ZERO = [0, 0, 0, 0, 0];
    const out = {};

    const identity = await run(ONE, ZERO);
    out.identity = maxDiffRGB(identity, img);
    out.identityAlpha = maxDiffAlpha(identity, img);

    const shaped = [0.6, 0.9, 1.3, 3.2, 2.6];
    const floors = [1.1, 0.5, 0, 0, 0];
    const gpuShaped = await run(shaped, ZERO);
    out.parityGains = maxDiffRGB(gpuShaped, reference(img, shaped, ZERO));

    const gpuFloored = await run(shaped, floors);
    out.parityFloors = maxDiffRGB(gpuFloored, reference(img, shaped, floors));

    const killBand0 = await run([0, 1, 1, 1, 1], ZERO);
    out.suppress = maxDiffRGB(killBand0, img);

    const floorOnly = await run(ONE, [1.2, 0, 0, 0, 0]);
    out.floorOnly = maxDiffRGB(floorOnly, img);

    // Luminance-only must shift all three channels by the same delta, so the
    // differences between channels are preserved exactly.
    const luma = await run(shaped, ZERO, true);
    out.lumaAlpha = maxDiffAlpha(luma, img);
    let ratioDrift = 0;
    for (let i = 0; i < N; i++) {
        const dIn = img[i * 4] - img[i * 4 + 1];
        const dOut = luma[i * 4] - luma[i * 4 + 1];
        // Clamped pixels legitimately break the invariant; skip them.
        if (luma[i * 4] <= 0 || luma[i * 4] >= 1 || luma[i * 4 + 1] <= 0 || luma[i * 4 + 1] >= 1) continue;
        ratioDrift = Math.max(ratioDrift, Math.abs(dIn - dOut));
    }
    out.lumaRatio = ratioDrift;

    worker.terminate();
    return out;
});

await browser.close();

const checks = [
    ['identity reconstructs the input', results.identity, (v) => v < 1e-5],
    ['identity preserves alpha', results.identityAlpha, (v) => v < 1e-6],
    ['matches the CPU cascade, gains', results.parityGains, (v) => v < 1e-4],
    ['matches the CPU cascade, floors', results.parityFloors, (v) => v < 1e-4],
    ['gain 0 removes a scale', results.suppress, (v) => v > 1e-3],
    ['floor alone changes the image', results.floorOnly, (v) => v > 1e-4],
    ['luminance mode preserves alpha', results.lumaAlpha, (v) => v < 1e-6],
    ['luminance mode preserves colour', results.lumaRatio, (v) => v < 1e-5],
];

let failed = 0;
for (const [name, value, ok] of checks) {
    const pass = ok(value);
    if (!pass) failed++;
    console.log(`${pass ? 'PASS' : 'FAIL'}  ${name.padEnd(36)} ${value.toExponential(3)}`);
}
console.log(failed ? `\n${failed} check(s) failed.` : '\nAll checks passed.');
process.exit(failed ? 1 : 0);
