/**
 * WebGPU-accelerated transforms for post-processing
 * Applies affine transforms with bicubic interpolation on float32 data
 */

const alignTransformShader = `
struct Params {
    inWidth: u32,
    inHeight: u32,
    outWidth: u32,
    outHeight: u32,
    dx: f32,
    dy: f32,
    // 2x2 affine matrix (for ellipse correction)
    a00: f32,
    a01: f32,
    a10: f32,
    a11: f32,
    _pad0: u32,
    _pad1: u32,
}

@group(0) @binding(0) var<uniform> params: Params;
@group(0) @binding(1) var<storage, read> input: array<f32>;
@group(0) @binding(2) var<storage, read_write> output: array<f32>;

fn cubicWeight(t: f32) -> f32 {
    let at = abs(t);
    if (at <= 1.0) {
        return (1.5 * at - 2.5) * at * at + 1.0;
    } else if (at < 2.0) {
        return ((-0.5 * at + 2.5) * at - 4.0) * at + 2.0;
    }
    return 0.0;
}

fn sampleBicubic(x: f32, y: f32) -> vec4<f32> {
    let x0 = i32(floor(x));
    let y0 = i32(floor(y));
    let fx = x - f32(x0);
    let fy = y - f32(y0);
    let w = i32(params.inWidth);
    let h = i32(params.inHeight);

    let wx0 = cubicWeight(fx + 1.0);
    let wx1 = cubicWeight(fx);
    let wx2 = cubicWeight(fx - 1.0);
    let wx3 = cubicWeight(fx - 2.0);
    let wy0 = cubicWeight(fy + 1.0);
    let wy1 = cubicWeight(fy);
    let wy2 = cubicWeight(fy - 1.0);
    let wy3 = cubicWeight(fy - 2.0);

    var result = vec4<f32>(0.0);
    var totalWeight: f32 = 0.0;

    for (var j: i32 = -1; j <= 2; j++) {
        // Clamp to edge (BORDER_REPLICATE) instead of skipping
        let cy = clamp(y0 + j, 0, h - 1);
        let wy = select(select(select(wy3, wy2, j == 1), wy1, j == 0), wy0, j == -1);

        for (var i: i32 = -1; i <= 2; i++) {
            // Clamp to edge (BORDER_REPLICATE) instead of skipping
            let cx = clamp(x0 + i, 0, w - 1);
            let wx = select(select(select(wx3, wx2, i == 1), wx1, i == 0), wx0, i == -1);

            let idx = u32(cy * w + cx) * 4u;
            let pixel = vec4<f32>(
                input[idx],
                input[idx + 1u],
                input[idx + 2u],
                input[idx + 3u]
            );
            let weight = wx * wy;
            result += pixel * weight;
            totalWeight += weight;
        }
    }

    if (totalWeight > 0.0) {
        result = result / totalWeight;
    }
    return result;
}

@compute @workgroup_size(16, 16, 1)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
    let ox = gid.x;
    let oy = gid.y;

    if (ox >= params.outWidth || oy >= params.outHeight) {
        return;
    }

    // Output position relative to output center
    let outCenterX = f32(params.outWidth) / 2.0;
    let outCenterY = f32(params.outHeight) / 2.0;
    let px = f32(ox) - outCenterX;
    let py = f32(oy) - outCenterY;

    // Undo translation
    let tx = px - params.dx;
    let ty = py - params.dy;

    // Undo affine transform (apply inverse of 2x2 matrix)
    // A = | a00  a01 |   A^-1 = (1/det) * | a11  -a01 |
    //     | a10  a11 |                     | -a10  a00 |
    let det = params.a00 * params.a11 - params.a01 * params.a10;
    var sx: f32;
    var sy: f32;
    if (abs(det) > 0.0001) {
        let invDet = 1.0 / det;
        sx = invDet * (params.a11 * tx - params.a01 * ty);
        sy = invDet * (-params.a10 * tx + params.a00 * ty);
    } else {
        // Degenerate matrix, fall back to identity
        sx = tx;
        sy = ty;
    }

    // Convert back to input image coordinates
    let inCenterX = f32(params.inWidth) / 2.0;
    let inCenterY = f32(params.inHeight) / 2.0;
    let srcX = sx + inCenterX;
    let srcY = sy + inCenterY;

    let color = sampleBicubic(srcX, srcY);

    let outIdx = (oy * params.outWidth + ox) * 4u;
    output[outIdx] = color.r;
    output[outIdx + 1u] = color.g;
    output[outIdx + 2u] = color.b;
    output[outIdx + 3u] = color.a;
}
`;

// --- Richardson-Lucy deconvolution ------------------------------------------
//
// One RL iteration is
//     e <- e * ( (o / (e (*) P)) (*) P* )
// with o the observed image, e the estimate and P the point spread function.
// We model P as a Gaussian, which is both separable and symmetric. Separable
// means the 2D convolution splits into a horizontal and a vertical 1D pass,
// turning O(k^2) taps per pixel into O(2k): at sigma 5 that is 31 reads per
// pixel instead of 961. Symmetric means P* (the 180-degree flip) IS P, so both
// convolutions in the iteration use the same weights.
//
// Four passes per iteration, with the divide and the multiply folded into the
// vertical passes so they cost no extra dispatch:
//     convH      temp  = Px (*) estimate
//     convVDiv   ratio = observed / (Py (*) temp)
//     convH      temp  = Px (*) ratio
//     convVMul   next  = estimate * (Py (*) temp)
//
// The horizontal pass stages its row in workgroup memory: 128 neighbouring
// threads read overlapping windows, so a cooperative load turns 128*(2k+1)
// global reads into 128+2k. The vertical pass reads globally on purpose. A
// tile tall enough for the kernel would need 32*(8+2k) pixels of workgroup
// memory, which blows the 16KB budget well before the largest sigma we allow,
// and its reads already coalesce across x.
const DECONV_WG = 128;        // threads per workgroup, both passes
const DECONV_MAX_HALF_K = 64; // kernel half-width ceiling, hence sigma <= 21

const deconvShader = `
struct Params {
    width: u32,
    height: u32,
    halfK: u32,
    _pad: u32,
}

@group(0) @binding(0) var<uniform> params: Params;
@group(0) @binding(1) var<storage, read> kern: array<f32>;
@group(0) @binding(2) var<storage, read> src: array<f32>;
@group(0) @binding(3) var<storage, read> aux: array<f32>;
@group(0) @binding(4) var<storage, read> observed: array<f32>;
@group(0) @binding(5) var<storage, read_write> dst: array<f32>;

// Guards the division when the blurred estimate reaches zero. Same value the
// WebGL implementation used, kept so results stay comparable.
const EPS: f32 = 0.0001;

var<workgroup> tile: array<vec4<f32>, ${DECONV_WG + 2 * DECONV_MAX_HALF_K}>;

fn store4(idx: u32, rgb: vec3<f32>, a: f32) {
    dst[idx] = rgb.r;
    dst[idx + 1u] = rgb.g;
    dst[idx + 2u] = rgb.b;
    dst[idx + 3u] = a;
}

// Horizontal half of the separable blur. Alpha is carried through untouched
// rather than convolved: it is a mask, not signal, and blurring it would bleed
// the edge mask into the image.
@compute @workgroup_size(${DECONV_WG}, 1, 1)
fn convH(@builtin(global_invocation_id) gid: vec3<u32>,
         @builtin(local_invocation_id) lid: vec3<u32>,
         @builtin(workgroup_id) wid: vec3<u32>) {
    let w = params.width;
    let halfK = params.halfK;
    let tileW = ${DECONV_WG}u + 2u * halfK;
    let baseX = i32(wid.x * ${DECONV_WG}u) - i32(halfK);
    let rowStart = gid.y * w;

    // Cooperative load, clamped to the edge so the border replicates rather
    // than darkening. Every thread runs this loop: the bounds check below must
    // not skip the barrier.
    var t = lid.x;
    loop {
        if (t >= tileW) { break; }
        let sx = u32(clamp(baseX + i32(t), 0, i32(w) - 1));
        let si = (rowStart + sx) * 4u;
        tile[t] = vec4<f32>(src[si], src[si + 1u], src[si + 2u], src[si + 3u]);
        t += ${DECONV_WG}u;
    }
    workgroupBarrier();

    if (gid.x >= w || gid.y >= params.height) { return; }

    var acc = vec3<f32>(0.0);
    for (var k: u32 = 0u; k <= 2u * halfK; k++) {
        acc += tile[lid.x + k].rgb * kern[k];
    }
    store4((rowStart + gid.x) * 4u, acc, tile[lid.x + halfK].a);
}

// Vertical half, then observed / blurred. aux is unused here but kept bound so
// all three pipelines share one bind group layout.
@compute @workgroup_size(${DECONV_WG}, 1, 1)
fn convVDiv(@builtin(global_invocation_id) gid: vec3<u32>) {
    let w = params.width;
    let h = params.height;
    if (gid.x >= w || gid.y >= h) { return; }

    let halfK = i32(params.halfK);
    var acc = vec3<f32>(0.0);
    for (var k: i32 = -halfK; k <= halfK; k++) {
        let sy = u32(clamp(i32(gid.y) + k, 0, i32(h) - 1));
        let si = (sy * w + gid.x) * 4u;
        acc += vec3<f32>(src[si], src[si + 1u], src[si + 2u]) * kern[u32(k + halfK)];
    }

    let idx = (gid.y * w + gid.x) * 4u;
    let obs = vec3<f32>(observed[idx], observed[idx + 1u], observed[idx + 2u]);
    store4(idx, obs / max(acc, vec3<f32>(EPS)), observed[idx + 3u]);
}

// Vertical half, then estimate * correction. aux holds the current estimate.
@compute @workgroup_size(${DECONV_WG}, 1, 1)
fn convVMul(@builtin(global_invocation_id) gid: vec3<u32>) {
    let w = params.width;
    let h = params.height;
    if (gid.x >= w || gid.y >= h) { return; }

    let halfK = i32(params.halfK);
    var acc = vec3<f32>(0.0);
    for (var k: i32 = -halfK; k <= halfK; k++) {
        let sy = u32(clamp(i32(gid.y) + k, 0, i32(h) - 1));
        let si = (sy * w + gid.x) * 4u;
        acc += vec3<f32>(src[si], src[si + 1u], src[si + 2u]) * kern[u32(k + halfK)];
    }

    let idx = (gid.y * w + gid.x) * 4u;
    let est = vec3<f32>(aux[idx], aux[idx + 1u], aux[idx + 2u]);
    // Every term is non-negative, so the result cannot go below zero. It can
    // go above 1 where RL rings; left unclamped so the caller's own range
    // handling decides, exactly as the old WebGL path did.
    store4(idx, est * acc, observed[idx + 3u]);
}
`;

let device = null;
let pipeline = null;
let deconvPipelines = null;
let initialized = false;

async function initGpu() {
    if (initialized) return true;
    if (!navigator.gpu) return false;

    try {
        const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });
        if (!adapter) return false;

        device = await adapter.requestDevice();
        const shaderModule = device.createShaderModule({ code: alignTransformShader });

        pipeline = device.createComputePipeline({
            layout: 'auto',
            compute: { module: shaderModule, entryPoint: 'main' }
        });

        deconvPipelines = createDeconvPipelines();

        initialized = true;
        console.log('[PostProcessor GPU] Initialized');
        return true;
    } catch (err) {
        console.error('[PostProcessor GPU] Init failed:', err);
        return false;
    }
}

async function applyTransform(inputData, width, height, transform, options = {}) {
    if (!initialized && !await initGpu()) {
        throw new Error('WebGPU not available');
    }

    const { dx = 0, dy = 0 } = transform;
    const outWidth = options.outputWidth || width;
    const outHeight = options.outputHeight || height;

    // Get affine matrix (default to identity if not provided)
    const affine = transform.affine || { a00: 1, a01: 0, a10: 0, a11: 1 };

    // Legacy support: if scale/dTheta provided, build affine from them
    if (!transform.affine && (transform.scale !== undefined || transform.dTheta !== undefined)) {
        const scale = transform.scale || 1;
        const dTheta = transform.dTheta || 0;
        const cos = Math.cos(dTheta);
        const sin = Math.sin(dTheta);
        affine.a00 = scale * cos;
        affine.a01 = -scale * sin;
        affine.a10 = scale * sin;
        affine.a11 = scale * cos;
    }

    const inputBuffer = device.createBuffer({
        size: inputData.byteLength,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
    });
    device.queue.writeBuffer(inputBuffer, 0, inputData);

    const outputSize = outWidth * outHeight * 4 * 4;
    const outputBuffer = device.createBuffer({
        size: outputSize,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC
    });

    const readbackBuffer = device.createBuffer({
        size: outputSize,
        usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST
    });

    // Pack params: 4 u32 + 6 f32 + 2 u32 padding = 48 bytes
    const paramsData = new ArrayBuffer(48);
    const paramsU32 = new Uint32Array(paramsData);
    const paramsF32 = new Float32Array(paramsData);
    paramsU32[0] = width;
    paramsU32[1] = height;
    paramsU32[2] = outWidth;
    paramsU32[3] = outHeight;
    paramsF32[4] = dx;
    paramsF32[5] = dy;
    paramsF32[6] = affine.a00;
    paramsF32[7] = affine.a01;
    paramsF32[8] = affine.a10;
    paramsF32[9] = affine.a11;
    paramsU32[10] = 0;  // padding
    paramsU32[11] = 0;  // padding

    const paramsBuffer = device.createBuffer({
        size: 48,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
    });
    device.queue.writeBuffer(paramsBuffer, 0, paramsData);

    const bindGroup = device.createBindGroup({
        layout: pipeline.getBindGroupLayout(0),
        entries: [
            { binding: 0, resource: { buffer: paramsBuffer } },
            { binding: 1, resource: { buffer: inputBuffer } },
            { binding: 2, resource: { buffer: outputBuffer } }
        ]
    });

    const encoder = device.createCommandEncoder();
    const pass = encoder.beginComputePass();
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, bindGroup);
    pass.dispatchWorkgroups(Math.ceil(outWidth / 16), Math.ceil(outHeight / 16), 1);
    pass.end();

    encoder.copyBufferToBuffer(outputBuffer, 0, readbackBuffer, 0, outputSize);
    device.queue.submit([encoder.finish()]);

    await readbackBuffer.mapAsync(GPUMapMode.READ);
    const result = new Float32Array(readbackBuffer.getMappedRange().slice(0));
    readbackBuffer.unmap();

    inputBuffer.destroy();
    outputBuffer.destroy();
    readbackBuffer.destroy();
    paramsBuffer.destroy();

    return result;
}

// All three deconv entry points share one explicit bind group layout. With
// `layout: 'auto'` each pipeline would get a layout holding only the bindings
// that entry point statically uses, so a bind group carrying all six would be
// rejected by convH, which touches three of them.
function createDeconvPipelines() {
    const module = device.createShaderModule({ code: deconvShader });
    const entry = (binding, type) => ({ binding, visibility: GPUShaderStage.COMPUTE, buffer: { type } });
    const bindGroupLayout = device.createBindGroupLayout({
        entries: [
            entry(0, 'uniform'),
            entry(1, 'read-only-storage'),
            entry(2, 'read-only-storage'),
            entry(3, 'read-only-storage'),
            entry(4, 'read-only-storage'),
            entry(5, 'storage'),
        ]
    });
    const layout = device.createPipelineLayout({ bindGroupLayouts: [bindGroupLayout] });
    const make = (entryPoint) => device.createComputePipeline({ layout, compute: { module, entryPoint } });

    return {
        bindGroupLayout,
        convH: make('convH'),
        convVDiv: make('convVDiv'),
        convVMul: make('convVMul'),
    };
}

// Normalised 1D Gaussian. sigma matches the old WebGL implementation's
// `psfRadius`, and the kernel spans +/-3 sigma, so the 2D PSF formed by
// running this horizontally then vertically is the same Gaussian that code
// built as a full 2D array. Note the WebGL convolution loop stopped at 64
// taps, so it silently truncated anything above sigma ~10; this does not.
function gaussianKernel1D(sigma) {
    const halfK = Math.min(DECONV_MAX_HALF_K, Math.max(1, Math.ceil(sigma * 3)));
    const weights = new Float32Array(2 * halfK + 1);
    let sum = 0;
    for (let i = -halfK; i <= halfK; i++) {
        const v = Math.exp(-(i * i) / (2 * sigma * sigma));
        weights[i + halfK] = v;
        sum += v;
    }
    for (let i = 0; i < weights.length; i++) weights[i] /= sum;
    return { weights, halfK };
}

// Iterations are submitted in groups rather than one giant command buffer.
// A single submission holding 50 iterations is one unbroken stretch of GPU
// work, which is exactly the shape that trips a driver watchdog on slower
// hardware. Grouping also gives the progress callback something to report.
const DECONV_ITERATIONS_PER_SUBMIT = 4;

async function deconvolve(observedData, width, height, sigma, iterations, requestId) {
    if (!initialized && !await initGpu()) {
        throw new Error('WebGPU not available');
    }

    const pixelBytes = width * height * 4 * 4;
    const limit = device.limits.maxStorageBufferBindingSize;
    if (pixelBytes > limit) {
        throw new Error(
            `Image too large for GPU deconvolution: needs ${(pixelBytes / 1048576).toFixed(0)}MB ` +
            `per buffer, device allows ${(limit / 1048576).toFixed(0)}MB`
        );
    }

    const { weights, halfK } = gaussianKernel1D(sigma);

    const storage = (size) => device.createBuffer({
        size, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC
    });

    // Four full-size buffers is the minimum this needs. `estimate` and `work`
    // ping-pong, and `work` doubles as the ratio: it is written by convVDiv,
    // consumed by the convH that follows, and only then overwritten by
    // convVMul as the next estimate.
    const observed = storage(pixelBytes);
    const estimate = storage(pixelBytes);
    const work = storage(pixelBytes);
    const temp = storage(pixelBytes);
    device.queue.writeBuffer(observed, 0, observedData);
    // RL starts from the observed image, the usual choice: it is already the
    // right brightness, so early iterations only have to sharpen.
    device.queue.writeBuffer(estimate, 0, observedData);

    const kernelBuffer = device.createBuffer({
        size: weights.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
    });
    device.queue.writeBuffer(kernelBuffer, 0, weights);

    const paramsBuffer = device.createBuffer({
        size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
    });
    device.queue.writeBuffer(paramsBuffer, 0, new Uint32Array([width, height, halfK, 0]));

    const readback = device.createBuffer({
        size: pixelBytes, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST
    });

    // src/aux/dst are the only slots that move between passes; the rest are
    // constant. Unused slots still have to be filled, so they point at
    // `observed`, which every pass is allowed to read.
    const bindGroup = (src, aux, dst) => device.createBindGroup({
        layout: deconvPipelines.bindGroupLayout,
        entries: [
            { binding: 0, resource: { buffer: paramsBuffer } },
            { binding: 1, resource: { buffer: kernelBuffer } },
            { binding: 2, resource: { buffer: src } },
            { binding: 3, resource: { buffer: aux } },
            { binding: 4, resource: { buffer: observed } },
            { binding: 5, resource: { buffer: dst } },
        ]
    });

    // Estimate and work swap every iteration, so there are exactly two sets of
    // bind groups. Building them once keeps the per-iteration cost to four
    // dispatch calls.
    const phase = (est, nxt) => ({
        blurEstimate: bindGroup(est, observed, temp),   // convH:    temp = Px * estimate
        divide: bindGroup(temp, observed, nxt),         // convVDiv: nxt  = observed / (Py * temp)
        blurRatio: bindGroup(nxt, observed, temp),      // convH:    temp = Px * ratio
        multiply: bindGroup(temp, est, nxt),            // convVMul: nxt  = estimate * (Py * temp)
    });
    const phases = [phase(estimate, work), phase(work, estimate)];

    const groupsX = Math.ceil(width / DECONV_WG);
    const run = (encoder, pipeline, group) => {
        const pass = encoder.beginComputePass();
        pass.setPipeline(pipeline);
        pass.setBindGroup(0, group);
        pass.dispatchWorkgroups(groupsX, height, 1);
        pass.end();
    };

    try {
        for (let i = 0; i < iterations; i += DECONV_ITERATIONS_PER_SUBMIT) {
            const encoder = device.createCommandEncoder();
            const end = Math.min(i + DECONV_ITERATIONS_PER_SUBMIT, iterations);
            for (let j = i; j < end; j++) {
                const p = phases[j % 2];
                run(encoder, deconvPipelines.convH, p.blurEstimate);
                run(encoder, deconvPipelines.convVDiv, p.divide);
                run(encoder, deconvPipelines.convH, p.blurRatio);
                run(encoder, deconvPipelines.convVMul, p.multiply);
            }
            device.queue.submit([encoder.finish()]);
            await device.queue.onSubmittedWorkDone();
            if (requestId !== undefined) {
                self.postMessage({ type: 'deconv-progress', requestId, progress: end / iterations });
            }
        }

        // An even iteration count leaves the result in `estimate`, an odd one
        // in `work`: each iteration writes to whichever buffer it did not read.
        const result = iterations % 2 === 0 ? estimate : work;
        const encoder = device.createCommandEncoder();
        encoder.copyBufferToBuffer(result, 0, readback, 0, pixelBytes);
        device.queue.submit([encoder.finish()]);

        await readback.mapAsync(GPUMapMode.READ);
        const out = new Float32Array(readback.getMappedRange().slice(0));
        readback.unmap();
        return out;
    } finally {
        for (const b of [observed, estimate, work, temp, kernelBuffer, paramsBuffer, readback]) {
            try { b.destroy(); } catch {}
        }
    }
}

self.addEventListener('message', async (e) => {
    const { type, requestId } = e.data;

    if (type === 'init') {
        const ok = await initGpu();
        self.postMessage({ type: ok ? 'ready' : 'init-error', error: ok ? null : 'WebGPU init failed' });
        return;
    }

    if (type === 'apply-transform') {
        try {
            const result = await applyTransform(
                e.data.inputData,
                e.data.width,
                e.data.height,
                e.data.transform,
                e.data.options
            );
            self.postMessage({ type: 'transform-result', requestId, result }, [result.buffer]);
        } catch (err) {
            self.postMessage({ type: 'transform-error', requestId, error: err.message });
        }
        return;
    }

    if (type === 'deconvolve') {
        try {
            const result = await deconvolve(
                e.data.inputData,
                e.data.width,
                e.data.height,
                e.data.sigma,
                e.data.iterations,
                requestId
            );
            self.postMessage({ type: 'deconv-result', requestId, result }, [result.buffer]);
        } catch (err) {
            self.postMessage({ type: 'deconv-error', requestId, error: err.message });
        }
    }
});

console.log('[PostProcessor Worker] Loaded');
