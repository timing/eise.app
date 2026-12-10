// Correctness check for the WebGPU Richardson-Lucy deconvolution.
//
// Usage (dev server must be running):
//   node scripts/deconv-verify.mjs [http://localhost:3000]
//
// Drives public/webgpu_postprocessor_worker.js in a real browser, because the
// only thing worth testing is the WGSL, and that needs a GPU adapter. Headless
// Chromium returns null from requestAdapter() without the launch flags below,
// and the page must navigate somewhere real first: navigator.gpu only exists
// in a secure context, so about:blank looks like a missing GPU and is not.
//
// Three checks, in increasing strength:
//   flat field  a constant image must come back unchanged. Fails loudly on a
//               mis-normalised kernel or a border that does not replicate.
//   alpha       alpha must survive untouched, including under an edge mask.
//   recovery    blur a known image with the same Gaussian the shader uses,
//               deconvolve, and require the error against the original to
//               drop well below the blurred image's error.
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
    const worker = new Worker('/webgpu_postprocessor_worker.js');
    let nextId = 0;
    const pending = new Map();
    worker.onmessage = (e) => {
        const { type, requestId, result, error } = e.data;
        if (type === 'ready' || type === 'deconv-progress') return;
        const p = pending.get(requestId);
        if (!p) return;
        pending.delete(requestId);
        if (type === 'deconv-result') p.resolve(result);
        else p.reject(new Error(error || type));
    };
    worker.postMessage({ type: 'init' });

    const deconv = (data, width, height, sigma, iterations) => new Promise((resolve, reject) => {
        const requestId = ++nextId;
        pending.set(requestId, { resolve, reject });
        const copy = new Float32Array(data);
        worker.postMessage({ type: 'deconvolve', requestId, inputData: copy, width, height, sigma, iterations }, [copy.buffer]);
    });

    // Must match gaussianKernel1D in the worker, or the recovery test is
    // measuring kernel disagreement instead of deconvolution.
    const kernel1D = (sigma) => {
        const halfK = Math.min(64, Math.max(1, Math.ceil(sigma * 3)));
        const w = new Float32Array(2 * halfK + 1);
        let sum = 0;
        for (let i = -halfK; i <= halfK; i++) {
            const v = Math.exp(-(i * i) / (2 * sigma * sigma));
            w[i + halfK] = v;
            sum += v;
        }
        for (let i = 0; i < w.length; i++) w[i] /= sum;
        return { w, halfK };
    };

    // Separable blur with clamp-to-edge, the CPU twin of the shader's PSF.
    const blur = (src, width, height, sigma) => {
        const { w, halfK } = kernel1D(sigma);
        const tmp = new Float32Array(src.length);
        const out = new Float32Array(src.length);
        const clamp = (v, hi) => Math.min(Math.max(v, 0), hi);
        for (let y = 0; y < height; y++) {
            for (let x = 0; x < width; x++) {
                const di = (y * width + x) * 4;
                for (let c = 0; c < 3; c++) {
                    let acc = 0;
                    for (let k = -halfK; k <= halfK; k++) acc += src[(y * width + clamp(x + k, width - 1)) * 4 + c] * w[k + halfK];
                    tmp[di + c] = acc;
                }
                tmp[di + 3] = src[di + 3];
            }
        }
        for (let y = 0; y < height; y++) {
            for (let x = 0; x < width; x++) {
                const di = (y * width + x) * 4;
                for (let c = 0; c < 3; c++) {
                    let acc = 0;
                    for (let k = -halfK; k <= halfK; k++) acc += tmp[(clamp(y + k, height - 1) * width + x) * 4 + c] * w[k + halfK];
                    out[di + c] = acc;
                }
                out[di + 3] = tmp[di + 3];
            }
        }
        return out;
    };

    const rgbRmse = (a, b) => {
        let sum = 0, n = 0;
        for (let i = 0; i < a.length; i += 4) {
            for (let c = 0; c < 3; c++) { const d = a[i + c] - b[i + c]; sum += d * d; n++; }
        }
        return Math.sqrt(sum / n);
    };

    const out = {};
    const W = 192, H = 128;

    // 1. Flat field.
    {
        const flat = new Float32Array(W * H * 4);
        for (let i = 0; i < flat.length; i += 4) { flat[i] = flat[i + 1] = flat[i + 2] = 0.5; flat[i + 3] = 1; }
        const r = await deconv(flat, W, H, 2.5, 15);
        let maxDev = 0;
        for (let i = 0; i < r.length; i += 4) {
            for (let c = 0; c < 3; c++) maxDev = Math.max(maxDev, Math.abs(r[i + c] - 0.5));
        }
        out.flatMaxDeviation = maxDev;
    }

    // 2. Alpha passthrough, with a varying alpha so a blur would show up.
    {
        const img = new Float32Array(W * H * 4);
        for (let y = 0; y < H; y++) {
            for (let x = 0; x < W; x++) {
                const i = (y * W + x) * 4;
                img[i] = img[i + 1] = img[i + 2] = 0.2 + 0.6 * ((x / W + y / H) / 2);
                img[i + 3] = x < W / 2 ? 0 : 1;
            }
        }
        const r = await deconv(img, W, H, 2, 8);
        let alphaErr = 0;
        for (let i = 3; i < r.length; i += 4) alphaErr = Math.max(alphaErr, Math.abs(r[i] - img[i]));
        out.alphaMaxError = alphaErr;
    }

    // 3. Recovery: a synthetic planetary-ish scene, blurred then deconvolved.
    {
        const truth = new Float32Array(W * H * 4);
        for (let y = 0; y < H; y++) {
            for (let x = 0; x < W; x++) {
                const i = (y * W + x) * 4;
                const dx = x - W / 2, dy = y - H / 2;
                const r = Math.sqrt(dx * dx + dy * dy);
                // A disc with limb darkening and a few hard bands, so there is
                // both smooth and sharp structure to recover.
                let v = 0.02;
                if (r < 45) {
                    v = 0.75 * Math.sqrt(Math.max(0, 1 - (r / 45) ** 2)) + 0.1;
                    if (Math.floor(y / 6) % 2 === 0) v *= 0.72;
                }
                truth[i] = v; truth[i + 1] = v * 0.93; truth[i + 2] = v * 0.8; truth[i + 3] = 1;
            }
        }
        const sigma = 2.0;
        const blurred = blur(truth, W, H, sigma);
        const restored = await deconv(blurred, W, H, sigma, 30);
        out.rmseBlurred = rgbRmse(blurred, truth);
        out.rmseRestored = rgbRmse(restored, truth);
        let negatives = 0, maxValue = 0;
        for (let i = 0; i < restored.length; i += 4) {
            for (let c = 0; c < 3; c++) {
                if (restored[i + c] < 0) negatives++;
                maxValue = Math.max(maxValue, restored[i + c]);
            }
        }
        out.negatives = negatives;
        out.maxValue = maxValue;

        // RL converges slowly and never fully undoes a blur, so the absolute
        // error reduction is not a fixed number to assert against. What IS
        // characteristic is the shape: more iterations must keep reducing the
        // error, every step of the way. A sweep that stalls or turns around
        // means the iteration is wrong, not merely weak.
        out.sweep = [];
        for (const n of [1, 2, 5, 10, 20, 40, 80]) {
            out.sweep.push([n, rgbRmse(await deconv(blurred, W, H, sigma, n), truth)]);
        }

        // Same blur on a purely smooth target. RL recovers this far better
        // than the banded disc, which is the expected split: the shortfall
        // above is hard edges, not a broken solver.
        const smooth = new Float32Array(W * H * 4);
        for (let y = 0; y < H; y++) {
            for (let x = 0; x < W; x++) {
                const i = (y * W + x) * 4;
                const dx = (x - W / 2) / 18, dy = (y - H / 2) / 18;
                const v = 0.05 + 0.8 * Math.exp(-(dx * dx + dy * dy) / 2);
                smooth[i] = smooth[i + 1] = smooth[i + 2] = v;
                smooth[i + 3] = 1;
            }
        }
        const smoothBlurred = blur(smooth, W, H, sigma);
        const smoothRestored = await deconv(smoothBlurred, W, H, sigma, 30);
        out.rmseSmoothBlurred = rgbRmse(smoothBlurred, smooth);
        out.rmseSmoothRestored = rgbRmse(smoothRestored, smooth);
    }

    // 4. Timing on a realistic size, to check the claimed speedup is real.
    {
        const big = new Float32Array(1024 * 1024 * 4).fill(0.4);
        for (let i = 3; i < big.length; i += 4) big[i] = 1;
        const t0 = performance.now();
        await deconv(big, 1024, 1024, 3, 20);
        out.ms1024x1024x20iter = Math.round(performance.now() - t0);
    }

    worker.terminate();
    return out;
});

await browser.close();

const checks = [
    ['flat field unchanged', results.flatMaxDeviation < 1e-4, `max deviation ${results.flatMaxDeviation.toExponential(2)}`],
    ['alpha preserved', results.alphaMaxError === 0, `max error ${results.alphaMaxError}`],
    ['no negative output', results.negatives === 0, `${results.negatives} negative samples`],
    ['recovers banded disc', results.rmseRestored < results.rmseBlurred * 0.8,
        `RMSE ${results.rmseBlurred.toFixed(5)} blurred -> ${results.rmseRestored.toFixed(5)} restored ` +
        `(${(100 * (1 - results.rmseRestored / results.rmseBlurred)).toFixed(1)}% better)`],
    ['recovers smooth target', results.rmseSmoothRestored < results.rmseSmoothBlurred * 0.4,
        `RMSE ${results.rmseSmoothBlurred.toFixed(5)} -> ${results.rmseSmoothRestored.toFixed(5)} ` +
        `(${(100 * (1 - results.rmseSmoothRestored / results.rmseSmoothBlurred)).toFixed(1)}% better)`],
    ['error falls monotonically', results.sweep.every(([, e], i) => i === 0 || e < results.sweep[i - 1][1]),
        results.sweep.map(([n, e]) => `${n}:${e.toFixed(4)}`).join('  ')],
];

console.log();
let failed = 0;
for (const [name, ok, detail] of checks) {
    console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name.padEnd(24)} ${detail}`);
    if (!ok) failed++;
}
console.log(`\n  1024x1024, sigma 3, 20 iterations: ${results.ms1024x1024x20iter}ms`);
console.log(`  peak output value: ${results.maxValue.toFixed(3)}\n`);
process.exit(failed ? 1 : 0);
