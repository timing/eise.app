// WebGPU Batched Frame Analysis Worker
// Handles: Demosaic, Sharpness (Tenengrad), Circularity (Moments)

// Import WGSL shaders from separate module
import {
    demosaicBilinearShader,
    grayscaleShader,
    grayscaleFloat32Shader,
    tenengradShader,
    reductionShader,
    sharpnessFinalShader,
    blurShader,
    boundsShader,
    boundsReductionShader,
    centroidShader,
    momentsShader,
    momentsReductionShader,
    circularityFinalShader,
    demosaicGrayOnlyShader,
    offsetTenengradShader,
    rgbaCropShader,
    mono16CropFloat32Shader,
    demosaicCropShader,
    demosaicGrayShader,
    rgbaDownscaleShader
} from './gpu/shaders.js';

import {
    createBindGroup,
    addComputePass,
    imageWorkgroups,
    reductionDispatch,
    MAX_WORKGROUPS_PER_DIMENSION,
    createPipeline,
    storageBuffer,
    uniformBuffer,
    readbackBuffer,
    assertBufferFits
} from './gpu/helpers.js';

import {
    ANALYZE_SIZE_FLOOR,
    calcLargestPerFrameBufferBytes,
    chooseAnalyzeFactor,
    decimateBayerFrames
} from './gpu/analyzeScale.js';

console.log('webgpu_analyze_worker.js loaded (v4)');

let device = null;
let queue = null;
let isReady = false;
let deviceLost = false; // Track if GPU device was lost
let reinitializing = false; // Prevent concurrent reinit attempts
let reinitAttempts = 0;
const MAX_REINIT_ATTEMPTS = 3;

// Promise that rejects when GPU device is lost - raced against mapAsync to unblock hangs.
// Shared across all concurrent mapAsync calls for the same device lifetime.
// Reset on successful device recovery.
let deviceLostSignal = null;
let fireDeviceLost = null;
function resetDeviceLostSignal() {
    const signal = new Promise((_, reject) => { fireDeviceLost = reject; });
    signal.catch(() => {}); // Prevent unhandled rejection warning
    deviceLostSignal = signal;
}
resetDeviceLostSignal();

// Concurrency control for detectCropAnalyzeBatch (limit to match double-buffering)
const MAX_CONCURRENT_BATCHES = 2;
let activeBatchCount = 0;
let batchWaiters = [];

// Calculate circularity and tilt angle from image moments using eigenvalue ratio
// Returns object { circularity: 0-1 where 1 = perfect circle, tiltAngle: radians }
function calculateCircularityFromMoments(m00, m10, m01, m20, m11, m02) {
    if (m00 <= 0) return { circularity: 0, tiltAngle: 0 };

    const cx = m10 / m00;
    const cy = m01 / m00;

    // Central moments
    const mu20 = m20 / m00 - cx * cx;
    const mu02 = m02 / m00 - cy * cy;
    const mu11 = m11 / m00 - cx * cy;

    // Eigenvalues of covariance matrix
    const trace = mu20 + mu02;
    const det = mu20 * mu02 - mu11 * mu11;
    const discriminant = Math.sqrt(Math.max(0, trace * trace - 4 * det));
    const lambda1 = (trace + discriminant) / 2;
    const lambda2 = (trace - discriminant) / 2;

    // Tilt angle from principal axis orientation (radians)
    const tiltAngle = 0.5 * Math.atan2(2 * mu11, mu20 - mu02);

    // Circularity = ratio of eigenvalues (1 = perfect circle)
    if (lambda1 > 0) {
        return {
            circularity: Math.min(lambda2, lambda1) / Math.max(lambda2, lambda1),
            tiltAngle
        };
    }
    return { circularity: 0, tiltAngle };
}

// Forward declaration - will be set after init() is defined
let reinitializeGpu = null;

// Helper function to safely map GPU buffer with device lost detection and auto-recovery
async function safeMapAsync(buffer, mode) {
    if (deviceLost && !reinitializing) {
        // Try to recover
        if (reinitializeGpu && reinitAttempts < MAX_REINIT_ATTEMPTS) {
            console.log('GPU device lost, attempting auto-recovery...');
            const recovered = await reinitializeGpu();
            if (!recovered) {
                throw new Error('GPU device was lost and could not be recovered. Please reload the page.');
            }
            // Buffer is now invalid after reinit, caller needs to retry the operation
            throw new Error('GPU_DEVICE_RECOVERED');
        }
        throw new Error('GPU device was lost. Please reload the page to continue.');
    }
    try {
        // Race mapAsync against device-lost signal to unblock if GPU hangs on device loss
        await Promise.race([
            buffer.mapAsync(mode),
            deviceLostSignal
        ]);
    } catch (err) {
        // Detect device loss via any known error message shape.
        // "invalid due to a previous error" / "Invalid Buffer" appear on drivers where the
        // device-lost event never fired but the buffer was already invalidated by a prior GPU error.
        const msg = err && err.message || '';
        // Case-INSENSITIVE, which is not cosmetic. The rejection raced here by
        // deviceLostSignal carries OUR OWN message, "GPU device was lost during
        // operation." — lowercase `device`, so the old `includes('Device')`
        // never matched it. The one error shape guaranteed to arrive here was
        // the one shape we failed to recognise: it fell through to `throw err`,
        // no recovery was attempted, no GPU_DEVICE_RECOVERED sentinel was
        // raised, and withDeviceRecoveryRetry never got the chance to retry.
        const lower = msg.toLowerCase();
        const looksLikeDeviceLost =
            lower.includes('instance reference') ||
            (lower.includes('device') && lower.includes('lost')) ||
            lower.includes('invalid due to a previous error') ||
            lower.includes('invalid buffer');
        if (looksLikeDeviceLost) {
            deviceLost = true;
            device = null;
            queue = null;
            isReady = false;

            // Try to recover
            if (reinitializeGpu && reinitAttempts < MAX_REINIT_ATTEMPTS) {
                console.log('GPU device lost during buffer operation, attempting auto-recovery...');
                const recovered = await reinitializeGpu();
                if (recovered) {
                    throw new Error('GPU_DEVICE_RECOVERED');
                }
            }
            throw new Error('GPU device was lost during buffer operation. Please reload the page.');
        }
        throw err;
    }
}

/**
 * Run a GPU batch operation, retrying once if safeMapAsync recovered the device
 * mid-flight.
 *
 * GPU_DEVICE_RECOVERED is a control-flow sentinel, not a failure: the device was
 * lost, re-initialised successfully, and the caller is expected to redo the work
 * on the fresh device. webgpu_template_match.js already does this, but the
 * analyze handlers did not, so a recoverable device loss surfaced to the user as
 * a hard stack failure and to Sentry as an "error" named GPU_DEVICE_RECOVERED
 * (EISE-N1, 32 events). Inputs are plain frame data owned by the worker, so
 * replaying the same call is safe; only the GPU-side buffers were destroyed.
 */
async function withDeviceRecoveryRetry(label, fn) {
    try {
        return await fn();
    } catch (err) {
        if (((err && err.message) || '') !== 'GPU_DEVICE_RECOVERED') throw err;
        console.warn(`[GPU] ${label}: device recovered mid-batch, retrying once`);
        return await fn();
    }
}

/**
 * Largest analyze chunk this worker will attempt, in frames. Starts unbounded —
 * the caller has already sized the batch via 'get-max-batch-size' — and only
 * ever ratchets DOWN, when a dispatch costs us the device.
 *
 * It persists for the worker's lifetime rather than resetting per call because
 * what a device loss teaches us is a property of the MACHINE, not of that
 * batch. Re-discovering it on the next batch would cost another device loss,
 * and MAX_REINIT_ATTEMPTS only allows three per worker lifetime.
 */
let analyzeBatchCeiling = Infinity;

/**
 * Run analyzeBatch over `frames`, halving the chunk size each time a dispatch
 * loses (and recovers) the device.
 *
 * This is the net under calcPerFrameBufferBytes. That number is now honest, but
 * the budget it is checked against is still device.limits.maxBufferSize, which
 * is a per-allocation cap standing in for free VRAM — on a machine whose GPU
 * memory is shared with the system, the real budget moves with whatever else is
 * resident, so no static calculation can be right every time. Evidence it
 * moves: one session retried the same file at the same size four times and got
 * four different failure points, from "died on the first dispatch" to "analysed
 * 1500 frames first".
 *
 * Halving on the FIRST loss rather than replaying at the same size (what
 * withDeviceRecoveryRetry does) is deliberate: a same-size replay into a
 * too-small memory budget just spends another of the three recovery attempts to
 * learn nothing.
 *
 * The validation scope is per chunk so it is pushed and popped on the device
 * that actually ran the work; a scope spanning a recovery would be popped on a
 * device that no longer exists.
 */
async function analyzeBatchWithCeiling(frames, width, height, bayerPattern, threshold, metadataOnly, grayOnly, lowResCropDetect) {
    const out = [];
    let start = 0;
    let singleFrameRetried = false;
    while (start < frames.length) {
        const size = Math.max(1, Math.min(analyzeBatchCeiling, frames.length - start));
        const chunk = frames.slice(start, start + size);
        try {
            const res = await withGpuValidation('analyze-batch', () =>
                analyzeBatch(chunk, width, height, bayerPattern, threshold, metadataOnly, grayOnly, lowResCropDetect));
            out.push(...res);
            start += chunk.length;
        } catch (err) {
            if (((err && err.message) || '') !== 'GPU_DEVICE_RECOVERED') throw err;
            if (size > 1) {
                analyzeBatchCeiling = Math.max(1, Math.floor(size / 2));
                self.postMessage({
                    type: 'log', level: 'warn',
                    message: `GPU analyze: device lost at ${size} frames per dispatch, retrying at ${analyzeBatchCeiling}`
                });
                // Structured twin of the log line above. The log alone is not
                // enough to grade this: logs_tail keeps 50 lines and a silent
                // job never delivers its pings, so the runs we most want to
                // know about are exactly the ones whose logs do not arrive.
                self.postMessage({
                    type: 'analyze-batch-reduced',
                    from: size, to: analyzeBatchCeiling, width, height,
                });
                continue;
            }
            // Already down to one frame, so there is no smaller request to make.
            // Allow a single replay (what withDeviceRecoveryRetry used to give
            // this path) in case the loss was transient rather than about size.
            if (!singleFrameRetried) { singleFrameRetried = true; continue; }
            throw err;
        }
    }
    return out;
}

/**
 * Release readback buffers on every exit path, including throws.
 *
 * Readback buffers are CACHED and reused across batches (cachedAnalyzeBuffers,
 * cachedCropBuffers), so a buffer left mapped by a failed batch poisons every
 * later batch in the session: the next mapAsync on it fails with
 * "[Buffer] is already mapped" (EISE-PX 529 events, EISE-NA 373). That is why
 * every map/read block below sits in a try/finally that calls this.
 *
 * Buffers in the 'pending' state are unmapped deliberately. safeMapAsync races
 * mapAsync against deviceLostSignal, so when the device-lost signal wins the
 * mapAsync is still in flight and WOULD map the buffer moments later. unmap()
 * aborts that pending map, which is exactly what we want. The resulting
 * AbortError rejection is already observed by the caller's await / Promise.all,
 * so it does not surface as an unhandled rejection.
 *
 * Only ever pass buffers THIS call mapped. Crop buffers are N-buffered for
 * concurrent batches, and unmapping another batch's buffer would break it.
 */
function unmapAll(buffers) {
    for (const buf of buffers) {
        if (!buf) continue;
        // Tested POSITIVELY on purpose. GPUBuffer.mapState landed in Chrome 121
        // but WebGPU itself shipped in 113, so on a 113-120 browser mapState is
        // undefined. A `!== 'unmapped'` check would then be true for every
        // buffer and call unmap() on unmapped ones, which is a validation error
        // that lands in onuncapturederror and goes to Sentry. On those browsers
        // we skip instead: no fix, but no new noise either.
        const state = buf.mapState;
        if (state !== 'mapped' && state !== 'pending') continue;
        try {
            buf.unmap();
        } catch (_) {
            // Buffer was destroyed along with a lost device. Nothing to release.
        }
    }
}

// Acquire a batch slot (waits if max concurrent batches reached)
async function acquireBatchSlot() {
    if (activeBatchCount < MAX_CONCURRENT_BATCHES) {
        activeBatchCount++;
        return;
    }
    // Max batches in flight - wait for one to complete
    return new Promise(resolve => {
        batchWaiters.push(resolve);
    });
}

// Release a batch slot
function releaseBatchSlot() {
    activeBatchCount--;
    // If someone is waiting, let them proceed
    if (batchWaiters.length > 0 && activeBatchCount < MAX_CONCURRENT_BATCHES) {
        activeBatchCount++;
        const resolve = batchWaiters.shift();
        resolve();
    }
}

// Separate semaphore for analyzeBatch (only allows 1 at a time since buffers aren't double-buffered)
let analyzeInProgress = false;
let analyzeWaiters = [];

async function acquireAnalyzeSlot() {
    if (!analyzeInProgress) {
        analyzeInProgress = true;
        return;
    }
    return new Promise(resolve => {
        analyzeWaiters.push(resolve);
    });
}

function releaseAnalyzeSlot() {
    if (analyzeWaiters.length > 0) {
        const resolve = analyzeWaiters.shift();
        resolve();
    } else {
        analyzeInProgress = false;
    }
}

// Wait for all batches to complete (for cleanup)
function waitForAllBatchesComplete() {
    if (activeBatchCount === 0) {
        return Promise.resolve();
    }
    return new Promise(resolve => {
        // Add a special waiter that fires when count reaches 0
        const checkComplete = () => {
            if (activeBatchCount === 0) {
                resolve();
            } else {
                batchWaiters.push(checkComplete);
            }
        };
        batchWaiters.push(checkComplete);
    });
}

// ===== GPU TIMING INSTRUMENTATION =====
// Tracks time between GPU submissions to identify CPU bottlenecks
let gpuTimingEnabled = true;  // Set to false to disable logging
let lastGpuSubmit = 0;
let lastGpuPhase = '';
let gpuTimingStats = {
    submits: [],
    phases: {}
};

function logGpuSubmit(label) {
    if (!gpuTimingEnabled) return;
    const now = performance.now();
    if (lastGpuSubmit > 0) {
        const gap = now - lastGpuSubmit;
        console.log(`[GPU] ${label}: ${gap.toFixed(1)}ms since "${lastGpuPhase}"`);
        gpuTimingStats.submits.push({ from: lastGpuPhase, to: label, gap });
    }
    lastGpuSubmit = now;
    lastGpuPhase = label;
}

function logGpuPhase(phase, duration) {
    if (!gpuTimingEnabled) return;
    if (!gpuTimingStats.phases[phase]) {
        gpuTimingStats.phases[phase] = { count: 0, total: 0, max: 0 };
    }
    const stats = gpuTimingStats.phases[phase];
    stats.count++;
    stats.total += duration;
    stats.max = Math.max(stats.max, duration);
}

function printGpuTimingSummary() {
    if (!gpuTimingEnabled) return;
    console.log('\n===== GPU TIMING SUMMARY =====');

    // Analyze gaps (CPU bottlenecks)
    if (gpuTimingStats.submits.length > 0) {
        const gaps = gpuTimingStats.submits.map(s => s.gap);
        const avgGap = gaps.reduce((a, b) => a + b, 0) / gaps.length;
        const maxGap = Math.max(...gaps);
        console.log(`Submit gaps: avg=${avgGap.toFixed(1)}ms, max=${maxGap.toFixed(1)}ms, count=${gaps.length}`);

        // Show worst offenders
        const sorted = [...gpuTimingStats.submits].sort((a, b) => b.gap - a.gap).slice(0, 3);
        console.log('Longest gaps:');
        sorted.forEach(s => console.log(`  ${s.gap.toFixed(1)}ms: ${s.from} → ${s.to}`));
    }

    // Show phase durations
    console.log('\nPhase durations:');
    for (const [phase, stats] of Object.entries(gpuTimingStats.phases)) {
        console.log(`  ${phase}: avg=${(stats.total/stats.count).toFixed(1)}ms, max=${stats.max.toFixed(1)}ms, count=${stats.count}`);
    }
    console.log('==============================\n');

    // Reset for next run
    gpuTimingStats = { submits: [], phases: {} };
    lastGpuSubmit = 0;
    lastGpuPhase = '';
}

// Helper to detect bit depth from frame data (fast check, no processing)
function detectBitDepth(frames) {
    const data = frames[0]?.data;
    const is16bit = data instanceof Uint16Array;
    // Debug logging for 16-bit detection issues
    if (data && !is16bit) {
        console.log(`[GPU] detectBitDepth: data type=${data.constructor?.name}, length=${data.length || data.byteLength}, instanceof Uint16Array=${is16bit}`);
    }
    return is16bit ? 16 : 8;
}

// Helper function to prepare Bayer data for GPU upload with auto-stretch for 16-bit
let prepareBayerDataTime = 0;
let prepareBayerDataCount = 0;

function prepareBayerData(frames, pixelCount, skipStretch = false, srcWidth = 0) {
    const t0 = performance.now();
    const batchSize = frames.length;
    const is16bit = frames[0]?.data instanceof Uint16Array;

    let bayerData;

    if (is16bit) {
        // 16-bit: pack 2 pixels per u32 for fast copying
        const totalPixels = batchSize * pixelCount;
        const u32Count = Math.ceil(totalPixels / 2);
        bayerData = new Uint32Array(u32Count);

        // Calculate stretch scale (GPU will apply it during demosaic)
        // Conservative: only stretch if data is in lower half of 16-bit range
        let scale16bit = 1.0;
        if (!skipStretch) {
            const sampleSize = Math.min(10000, frames[0].data.length);
            const sample = [];

            // Sample whole 2x2 CFA blocks, so all four phases are weighted
            // equally.
            //
            // This used to walk the frame with step = length / sampleSize and
            // take one pixel per step. On a Bayer mosaic that is a trap: the
            // step is usually EVEN, and with an even frame width an even step
            // from index 0 only ever lands on even columns, so HALF THE PHASES
            // WERE NEVER SAMPLED. A 5784x4344 RAW (step 2512) measured its p99
            // from red and one green and never saw blue; at odd widths it saw
            // red and blue and never green. Worse, the step is derived from
            // the batch size, so the same footage measured in batches of 5
            // (step 153, odd) sampled all four phases and got a different
            // stretch from the same data in batches of 1.
            //
            // The stretch is one scalar applied to every pixel, so nothing was
            // ever stretched unevenly — but the scalar was derived from half
            // the sensor, and raw green runs about 2x raw red, so it depended
            // on CFA phase and frame width parity instead of on the image.
            const width = srcWidth > 1 ? srcWidth : 0;
            if (width && (width & 1) === 0) {
                const blocksPerFrame = Math.max(1, Math.floor(sampleSize / 4 / batchSize));
                for (let i = 0; i < batchSize && sample.length < sampleSize; i++) {
                    const data = frames[i].data;
                    const rows = Math.floor(data.length / width);
                    const blocksX = width >> 1;
                    const blocksY = rows >> 1;
                    const totalBlocks = blocksX * blocksY;
                    if (totalBlocks < 1) continue;
                    const blockStep = Math.max(1, Math.floor(totalBlocks / blocksPerFrame));
                    for (let b = 0; b < totalBlocks && sample.length < sampleSize; b += blockStep) {
                        const bx = (b % blocksX) * 2;
                        const by = Math.floor(b / blocksX) * 2;
                        const o = by * width + bx;
                        sample.push(data[o], data[o + 1], data[o + width], data[o + width + 1]);
                    }
                }
            } else {
                // No width known (or an odd width, where there is no consistent
                // 2x2 grid to walk): force an ODD stride so consecutive samples
                // at least alternate column parity instead of locking onto one.
                for (let i = 0; i < batchSize && sample.length < sampleSize; i++) {
                    const data = frames[i].data;
                    const step = Math.max(1, Math.floor(data.length / (sampleSize / batchSize))) | 1;
                    for (let j = 0; j < data.length && sample.length < sampleSize; j += step) {
                        sample.push(data[j]);
                    }
                }
            }
            sample.sort((a, b) => a - b);
            const p99 = sample[Math.floor(sample.length * 0.99)];
            // Conservative stretch: only if data is in lower half of 16-bit range, cap at 2x
            if (p99 > 0 && p99 < 32768) {
                scale16bit = Math.min(32768 / p99, 2.0);
            }
            // Debug: log stretch for first batch
            if (batchSize > 0) {
                const effectiveBits = p99 > 0 ? Math.ceil(Math.log2(p99 + 1)) : 0;
                console.log(`[GPU] 16-bit analyze stretch: p99=${p99}, effectiveBits=${effectiveBits}, scale=${scale16bit.toFixed(2)}`);
            }
        }

        // Always use fast path - GPU will apply scale
        const u16View = new Uint16Array(bayerData.buffer);
        for (let i = 0; i < batchSize; i++) {
            const frame = frames[i];
            const u16Offset = i * pixelCount;
            u16View.set(frame.data, u16Offset);
        }

        prepareBayerDataTime += performance.now() - t0;
        prepareBayerDataCount++;
        if (prepareBayerDataCount % 10 === 0) {
            console.log(`[prepareBayerData] avg: ${(prepareBayerDataTime/prepareBayerDataCount).toFixed(1)}ms`);
        }
        return { data: bayerData, bitDepth: 16, scale: scale16bit };
    } else {
        // 8-bit: pack 4 pixels per u32, use fast TypedArray.set()
        const totalPixels = batchSize * pixelCount;
        const u32Count = Math.ceil(totalPixels / 4);
        bayerData = new Uint32Array(u32Count);

        // Create a Uint8Array view of the Uint32Array buffer for fast copying
        const byteView = new Uint8Array(bayerData.buffer);

        for (let i = 0; i < batchSize; i++) {
            const frame = frames[i];
            const byteOffset = i * pixelCount;
            // Fast native copy using TypedArray.set()
            byteView.set(frame.data, byteOffset);
        }

        prepareBayerDataTime += performance.now() - t0;
        prepareBayerDataCount++;
        if (prepareBayerDataCount % 10 === 0) {
            console.log(`[prepareBayerData] avg: ${(prepareBayerDataTime/prepareBayerDataCount).toFixed(1)}ms`);
        }
        return { data: bayerData, bitDepth: 8, scale: 1.0 };
    }
}

// Pipelines
let demosaicPipeline = null;
let demosaicCropPipeline = null;
let demosaicGrayPipeline = null;  // Fused demosaic + grayscale
let demosaicGrayOnlyPipeline = null;  // Grayscale-only demosaic (fast, for analysis)
let rgbaCropPipeline = null;
let mono16CropFloat32Pipeline = null;  // 16-bit mono crop → Float32 RGBA output
let grayscalePipeline = null;
let grayscaleFloat32Pipeline = null;  // Grayscale for 16-bit Float32 RGBA input
let tenengradPipeline = null;
let offsetTenengradPipeline = null;  // Reads from full-frame with per-frame offsets (no crop needed)
let reductionPipeline = null;
let momentsPipeline = null;
let momentsReductionPipeline = null;
let circularityFinalPipeline = null;
let boundsPipeline = null;
let boundsReductionPipeline = null;
let centroidPipeline = null;
let blurPipeline = null;  // Gaussian blur for noise reduction before bounds detection
let sharpnessFinalPipeline = null;  // Final reduction: workgroup sums → 2 floats per frame
// f×f box-filter downscale for the reduced-resolution analysis path, where f
// is chosen per device by chooseAnalyzeFactor. Serves the already-RGB 8-bit
// lanes; Bayer input is shrunk before upload instead (decimateBayerFrames),
// because this pipeline runs after demosaic and the buffer it would read is
// the one that overflowed.
let rgbaDownscalePipeline = null;
// Downsampled RGBA output buffer (packed u8, 4 B/px, sized for downsampled
// dimensions × batchSize). Reused across analyzeBatch calls when dimensions
// haven't changed. Nulled when analyzeBuffers cache invalidates.
let cachedDownscaleBuffer = null;
let cachedDownscaleConfig = null;  // { dsWidth, dsHeight, batchSize }

// Cached buffers for reuse across batches
let cachedAnalyzeBuffers = null;
let cachedAnalyzeConfig = null;

// Pipelined upload state - allows uploading next batch while GPU processes current
let pipelinedUpload = {
    ready: false,           // True if data is pre-uploaded in buffer
    bufferIndex: 0,         // Which buffer index has the pre-uploaded data (cycles 0 to N-1)
    bayerData: null,        // The prepared Bayer data (already packed)
    scale: 1.0,             // Scale factor for the pre-uploaded data
    batchSize: 0,           // Batch size of pre-uploaded data
};

// ============================================================
// INITIALIZATION
// ============================================================

async function init() {
    if (!navigator.gpu) {
        throw new Error('WebGPU not available');
    }

    const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });
    if (!adapter) {
        throw new Error('No WebGPU adapter found');
    }

    // Request higher buffer size limit for large frames/batches
    // Default is 256MB, but large SER files may need more
    const adapterLimits = adapter.limits;
    device = await adapter.requestDevice({
        requiredLimits: {
            maxBufferSize: adapterLimits.maxBufferSize,  // Use adapter's max (typically 4GB)
            maxStorageBufferBindingSize: adapterLimits.maxStorageBufferBindingSize
        }
    });
    queue = device.queue;

    // Surface WebGPU validation errors to the main thread. Without this, allocations
    // that exceed maxBufferSize (or any other validation failure) return an invalid
    // buffer silently — downstream dispatches then no-op and readbacks come back as
    // zeros. See Sentry EISE-M2: on a Mac with maxBufferSize=2GB a 50-frame 1080p
    // batch requested a 2.98GB moments buffer, so every frame was reported as a
    // 1px "planet" at (0, 0).
    device.onuncapturederror = (event) => {
        const msg = event.error?.message || String(event.error);
        console.error('[GPU] Uncaptured WebGPU error:', msg);
        self.postMessage({ type: 'log', level: 'error', message: `WebGPU validation error: ${msg}` });
    };

    // The handler above reports; it does not stop anything. That is the gap
    // that let job 011qlq02 finish "successfully" on a frame the GPU never
    // measured: an over-wide reduction dispatch invalidated the encoder, the
    // submit was dropped, and the readback came back as zeros, which every
    // consumer downstream read as a legitimately black frame — no crop, no
    // per-frame centre, sharpness 0, errors=0 in telemetry.
    //
    // withGpuValidation closes it. An error scope captures the same failures
    // and hands them back as a value, so the batch can throw instead of
    // returning measurements it never made. Scoped errors no longer reach
    // onuncapturederror, which is the point: they are handled now.

    // Handle GPU device lost (tab suspended, driver crash, etc.)
    device.lost.then(async (info) => {
        console.error('WebGPU device lost:', info.message);
        deviceLost = true;
        device = null;
        queue = null;
        isReady = false;

        // Drop every cached buffer set. They belong to the dead device, so
        // reusing one after recovery hands the fresh device a stale (and
        // possibly still-mapped) buffer. Null rather than destroy: the driver
        // already reclaimed these, and destroy() on them can throw.
        cachedAnalyzeBuffers = null;
        cachedAnalyzeConfig = null;
        cachedCropBuffers = null;
        cachedCropConfig = null;
        cachedDownscaleBuffer = null;
        cachedDownscaleConfig = null;

        // Unblock any in-flight mapAsync calls that may be hung
        if (fireDeviceLost) {
            fireDeviceLost(new Error('GPU device was lost during operation. Please reload the page.'));
        }

        // Attempt automatic recovery
        if (reinitAttempts < MAX_REINIT_ATTEMPTS) {
            console.log(`Attempting GPU recovery (attempt ${reinitAttempts + 1}/${MAX_REINIT_ATTEMPTS})...`);
            self.postMessage({ type: 'device-lost-recovering', message: info.message });

            // Wait a moment for the GPU to stabilize
            await new Promise(resolve => setTimeout(resolve, 500));

            try {
                reinitializing = true;
                reinitAttempts++;
                await init();
                console.log('GPU device recovered successfully');
                self.postMessage({ type: 'device-recovered' });
            } catch (err) {
                console.error('GPU recovery failed:', err.message);
                const message = `GPU device lost and recovery failed: ${err.message}. Please reload the page.`;
                self.postMessage({ type: 'log', level: 'error', message });
                self.postMessage({ type: 'error', error: message });
            } finally {
                reinitializing = false;
            }
        } else {
            const message = `GPU device lost: ${info.message}. Max recovery attempts reached. Please reload the page.`;
            self.postMessage({ type: 'log', level: 'error', message });
            self.postMessage({ type: 'error', error: message });
        }
    });

    // Create all compute pipelines
    demosaicPipeline = await createPipeline(device, demosaicBilinearShader, 'demosaic');
    demosaicCropPipeline = await createPipeline(device, demosaicCropShader, 'demosaicCrop');
    demosaicGrayPipeline = await createPipeline(device, demosaicGrayShader, 'demosaicGray');
    demosaicGrayOnlyPipeline = await createPipeline(device, demosaicGrayOnlyShader, 'demosaicGrayOnly');
    rgbaCropPipeline = await createPipeline(device, rgbaCropShader, 'rgbaCrop');
    mono16CropFloat32Pipeline = await createPipeline(device, mono16CropFloat32Shader, 'mono16CropFloat32');
    grayscalePipeline = await createPipeline(device, grayscaleShader, 'grayscale');
    grayscaleFloat32Pipeline = await createPipeline(device, grayscaleFloat32Shader, 'grayscaleFloat32');
    tenengradPipeline = await createPipeline(device, tenengradShader, 'tenengrad');
    offsetTenengradPipeline = await createPipeline(device, offsetTenengradShader, 'offsetTenengrad');
    reductionPipeline = await createPipeline(device, reductionShader, 'reduction');
    momentsPipeline = await createPipeline(device, momentsShader, 'moments');
    momentsReductionPipeline = await createPipeline(device, momentsReductionShader, 'momentsReduction');
    circularityFinalPipeline = await createPipeline(device, circularityFinalShader, 'circularityFinal');
    boundsPipeline = await createPipeline(device, boundsShader, 'bounds');
    boundsReductionPipeline = await createPipeline(device, boundsReductionShader, 'boundsReduction');
    centroidPipeline = await createPipeline(device, centroidShader, 'centroid');
    blurPipeline = await createPipeline(device, blurShader, 'blur');
    sharpnessFinalPipeline = await createPipeline(device, sharpnessFinalShader, 'sharpnessFinal');
    rgbaDownscalePipeline = await createPipeline(device, rgbaDownscaleShader, 'rgbaDownscale');

    isReady = true;
    deviceLost = false;
    resetDeviceLostSignal(); // Fresh signal for the new device
    console.log('WebGPU analyze worker initialized');
}

// Set up the reinitialize function for auto-recovery
reinitializeGpu = async function() {
    if (reinitializing) return false;
    reinitializing = true;
    try {
        await init();
        return true;
    } catch (err) {
        console.error('GPU reinitialization failed:', err);
        return false;
    } finally {
        reinitializing = false;
    }
};

// ============================================================
// ANALYSIS FUNCTIONS
// ============================================================

/**
 * Get or create cached buffers for frame analysis
 * Reuses buffers across batches to avoid allocation overhead
 */
/**
 * Get or create cached buffers for frame analysis.
 *
 * IMPORTANT: 16-bit SER files require 4x larger RGBA buffers.
 *
 * Why we preserve 16-bit through demosaic:
 * - 8-bit SER: demosaic outputs 8-bit packed RGBA (4 bytes/pixel) → stack in Float32 → 16-bit output
 * - 16-bit SER: demosaic outputs Float32 RGBA (16 bytes/pixel) → stack in Float32 → 16-bit output
 *
 * If we converted 16-bit to 8-bit at demosaic, we'd lose precision BEFORE stacking,
 * which defeats the purpose of capturing in 16-bit. The stacker accumulates in Float32,
 * so feeding it Float32 data preserves the full dynamic range from 16-bit sensors.
 *
 * @param {number} bitDepth - 8 or 16, determines RGBA buffer size
 */
/**
 * Calculate total GPU buffer bytes needed for a single frame at given dimensions/bitDepth.
 * Used by both the memory check and getAnalyzeBuffers to stay in sync.
 */
/**
 * Total bytes getAnalyzeBuffers() will allocate per frame, BEFORE its 1.2
 * headroom (the caller applies that).
 *
 * This must enumerate every buffer getAnalyzeBuffers creates. It used to list
 * only four of them — 48 B/px against the 72 B/px actually allocated — which
 * made the batch gate in 'get-max-batch-size' about 1.5x optimistic. That was
 * survivable while the real backstop was a throw from createBuffer(), which is
 * what the original comment here assumed. It isn't: exceeding the per-buffer
 * LIMITS throws and is caught, but exceeding physical VRAM does not. The
 * allocation succeeds and the driver fails later at residency time, arriving as
 * an uncatchable device loss ("MakeResident has failed due to excessive video
 * memory usage"). So this number is the only gate standing between a 50-sample
 * crop-detection batch and a dead device on a low-VRAM machine, and it has to
 * be honest.
 *
 * Sized off SOURCE dimensions on purpose. The analysis buffers shrink when
 * chooseAnalyzeFactor downsamples, so assuming no downsample over-estimates,
 * and over-estimating is the safe direction here.
 *
 * KEEP IN SYNC with getAnalyzeBuffers(). Omitted as negligible: the 16-byte
 * downscaledRgbaBuffer placeholder and the 16 B/frame circularity pair.
 */
function calcPerFrameBufferBytes(width, height, bitDepth = 8) {
    const pixelCount = width * height;
    const numWorkgroups = Math.ceil(pixelCount / 256);
    const rgbaBpp = bitDepth === 16 ? 16 : 4;
    return (
        // inputBuffers is an ARRAY of MAX_CONCURRENT_BATCHES buffers, not one.
        pixelCount * 4 * MAX_CONCURRENT_BATCHES +
        pixelCount * rgbaBpp +              // rgbaBuffer
        pixelCount * rgbaBpp +              // rgbaReadback
        pixelCount * 4 +                    // grayBuffer
        pixelCount * 4 +                    // grayReadback
        pixelCount * 4 +                    // blurredGrayBuffer
        pixelCount * 4 +                    // tenengradBuffer
        pixelCount * 6 * 4 +                // momentsBuffer
        pixelCount * 4 * 4 +                // boundsBuffer
        numWorkgroups * 4 * 2 +             // reductionBuffer + reductionReadback
        numWorkgroups * 6 * 4 * 2 +         // momentsReductionBuffer + momentsReadback
        numWorkgroups * 4 * 4 * 2           // boundsReductionBuffer + boundsReadback
    );
}

/**
 * The cap that actually bites. maxStorageBufferBindingSize is a per-BINDING
 * limit, not a memory budget: devices refusing a 211MB binding routinely report
 * maxBufferSize of 2-4GB. Take the smaller of the two, because a buffer has to
 * satisfy both. Falls back to the WebGPU spec floors when there is no device.
 */
/**
 * Run GPU work under a validation error scope and throw if it reports one.
 *
 * Zeros are indistinguishable from a black frame, so silence is the one thing
 * this must never do. Anything the scope catches is a bug in our dispatch or
 * allocation sizing, not something the user can act on, so the message names
 * the operation and lets it surface as an analyze-error.
 */
async function withGpuValidation(label, fn) {
    // Pin the device: a device-lost recovery mid-call swaps the module-level
    // one, and popping a scope on a device that never had it pushed is itself
    // an error. If this device is gone by the end, its scope died with it.
    const d = device;
    if (!d) return fn();
    d.pushErrorScope('validation');
    let popped = false;
    try {
        const out = await fn();
        popped = true;
        const err = await d.popErrorScope();
        if (err) {
            throw new Error(`GPU validation failed during ${label}: ${err.message}`);
        }
        return out;
    } finally {
        // An exception from fn() leaves the scope open; drain it so the stack
        // does not grow a stale entry that swallows a later batch's error.
        if (!popped) {
            try { d.popErrorScope().catch(() => {}); } catch { /* device gone */ }
        }
    }
}

/**
 * Total bytes one analyze dispatch may allocate across ALL its buffers.
 *
 * maxBufferSize is a PER-ALLOCATION cap — 2-4GB on desktop — and using it as
 * the total working-set budget is what let a 50-sample crop-detection batch ask
 * for 2.2GB on a machine with 4GB shared between CPU and GPU. Fitting the
 * limits is not the same as fitting in physical memory, and WebGPU exposes no
 * free-VRAM query, so the closest portable signal we have is
 * navigator.deviceMemory: system RAM in GB, which on an integrated GPU is the
 * pool its memory is carved out of.
 *
 * 256MB per GB is a heuristic, picked so it only bites where the evidence says
 * it should: 8GB or more keeps exactly today's budget and only low-memory
 * devices are pulled down. This is a better STARTING point, not a guarantee —
 * analyzeBatchWithCeiling still discovers the real limit if this one is wrong.
 *
 * Two limits worth knowing before trusting it:
 *  - deviceMemory is Chromium-only. Safari and Firefox report nothing, so we
 *    fall through to maxBufferSize and this does NOTHING on iOS — which is a
 *    platform that needs it more than most, not less.
 *  - The value is not capped at 8 as the fingerprinting guidance suggests: a
 *    32GB Mac reported 32 through this very path. So do not read a large
 *    number as "saturated"; it may be the real figure.
 */
function analyzeMemoryBudgetBytes(maxBufferSize) {
    const gb = (typeof navigator !== 'undefined' && navigator.deviceMemory) || 0;
    if (!gb) return maxBufferSize;
    return Math.max(256 * 1024 * 1024, Math.min(maxBufferSize, gb * 256 * 1024 * 1024));
}

function analyzeBindingLimitBytes() {
    if (!device) return 128 * 1024 * 1024;
    return Math.min(device.limits.maxBufferSize, device.limits.maxStorageBufferBindingSize);
}

/**
 * The per-dimension workgroup cap. Worth keeping separate from the buffer
 * limits above, because it behaves in the opposite way: a desktop reports huge
 * buffer limits and the SAME 65535 here, so the roomier the GPU, the less the
 * analysis downscale engages and the more likely a big frame is to overrun this
 * instead. See reductionDispatch in gpu/helpers.js.
 */
function maxWorkgroupsPerDimension() {
    return device?.limits?.maxComputeWorkgroupsPerDimension || MAX_WORKGROUPS_PER_DIMENSION;
}

function getAnalyzeBuffers(batchSize, width, height, bitDepth = 8, analyzeWidth = width, analyzeHeight = height) {
    // Input dimensions (used for pixelBuffer / rgbaBuffer sizing — the raw
    // frame we uploaded from the reader always lives at source resolution).
    const pixelCount = width * height;
    // Analysis dimensions (used for every downstream buffer — grayscale onward).
    // When lowResCropDetect is off, analyze* == src*, so behavior is unchanged.
    // When on, analyze* is src/2 so momentsPixelBuffer at 24 B/px fits under
    // maxStorageBufferBindingSize on constrained mobile GPUs.
    const analyzePixelCount = analyzeWidth * analyzeHeight;
    const numWorkgroups = Math.ceil(analyzePixelCount / 256);
    const rgbaBytesPerPixel = bitDepth === 16 ? 16 : 4;

    const requiredSizes = {
        batchSize,
        pixelCount,
        analyzePixelCount,
        numWorkgroups,
        bitDepth,
        paramsSize: 16,
        // Input container: full source resolution.
        pixelBufferSize: batchSize * pixelCount * 4,
        rgbaBufferSize: batchSize * pixelCount * rgbaBytesPerPixel,
        // Downscaled RGBA staging — only allocated at real size when analyze
        // dims differ from source. Otherwise a 16-byte placeholder so bind
        // groups can still reference the buffer without conditional plumbing.
        // WebGPU requires storage buffers to be non-empty.
        downscaledRgbaSize: (analyzeWidth < width) ? batchSize * analyzePixelCount * 4 : 16,
        // Analysis buffers: sized off analyze dims so moments fits when downsampling.
        analyzeBufferSize: batchSize * analyzePixelCount * 4,
        momentsPixelSize: batchSize * analyzePixelCount * 6 * 4,
        boundsPixelSize: batchSize * analyzePixelCount * 4 * 4,
        reductionSize: batchSize * numWorkgroups * 4,
        momentsReductionSize: batchSize * numWorkgroups * 6 * 4,
        boundsReductionSize: batchSize * numWorkgroups * 4 * 4,
        // 4 floats/frame for circularity (circ, cx, cy, tiltAngle). Untracked in
        // the cache-hit check previously — a later call with a larger batchSize
        // would reuse a too-small buffer and the copyBufferToBuffer readback
        // overflows (Sentry EISE-MS).
        circularitySize: batchSize * 4 * 4
    };

    // Check if we can reuse cached buffers
    // Note: rgbaBufferSize check ensures we have enough space for 16-bit Float32 output
    if (cachedAnalyzeBuffers && cachedAnalyzeConfig &&
        cachedAnalyzeConfig.pixelBufferSize >= requiredSizes.pixelBufferSize &&
        cachedAnalyzeConfig.rgbaBufferSize >= requiredSizes.rgbaBufferSize &&
        cachedAnalyzeConfig.analyzeBufferSize >= requiredSizes.analyzeBufferSize &&
        cachedAnalyzeConfig.downscaledRgbaSize >= requiredSizes.downscaledRgbaSize &&
        cachedAnalyzeConfig.momentsPixelSize >= requiredSizes.momentsPixelSize &&
        cachedAnalyzeConfig.boundsPixelSize >= requiredSizes.boundsPixelSize &&
        cachedAnalyzeConfig.reductionSize >= requiredSizes.reductionSize &&
        cachedAnalyzeConfig.momentsReductionSize >= requiredSizes.momentsReductionSize &&
        cachedAnalyzeConfig.boundsReductionSize >= requiredSizes.boundsReductionSize &&
        cachedAnalyzeConfig.circularitySize >= requiredSizes.circularitySize) {
        // Update config with current batch params
        cachedAnalyzeConfig.batchSize = batchSize;
        cachedAnalyzeConfig.pixelCount = pixelCount;
        cachedAnalyzeConfig.analyzePixelCount = analyzePixelCount;
        cachedAnalyzeConfig.numWorkgroups = numWorkgroups;
        cachedAnalyzeConfig.bitDepth = bitDepth;
        return cachedAnalyzeBuffers;
    }

    // Create new buffers with some headroom for slight size variations
    const headroom = 1.2; // 20% extra
    // Helper to align buffer sizes to multiple of 4 (WebGPU requirement)
    const align4 = (size) => Math.ceil(size / 4) * 4;
    const pixelBufferSize = align4(Math.ceil(requiredSizes.pixelBufferSize * headroom));
    const rgbaBufferSize = align4(Math.ceil(requiredSizes.rgbaBufferSize * headroom));  // 4x larger for 16-bit
    const analyzeBufferSize = align4(Math.ceil(requiredSizes.analyzeBufferSize * headroom));
    const downscaledRgbaSize = align4(Math.ceil(requiredSizes.downscaledRgbaSize * headroom));
    const momentsPixelSize = align4(Math.ceil(requiredSizes.momentsPixelSize * headroom));
    const boundsPixelSize = align4(Math.ceil(requiredSizes.boundsPixelSize * headroom));
    const reductionSize = align4(Math.ceil(requiredSizes.reductionSize * headroom));
    const momentsReductionSize = align4(Math.ceil(requiredSizes.momentsReductionSize * headroom));
    const boundsReductionSize = align4(Math.ceil(requiredSizes.boundsReductionSize * headroom));
    const circularitySize = align4(Math.ceil(requiredSizes.circularitySize * headroom));

    // Fail loudly if any scaling buffer would exceed the device's per-buffer caps.
    // WebGPU's own failure mode is silent (invalid buffer + cascade of validation
    // errors), which masqueraded as "planet detected as 1px at (0,0)". See Sentry
    // EISE-M2 / EISE-MT / EISE-NJ. Callers should use 'get-max-batch-size' to size
    // batches; this is the guardrail. Shared helper is in gpu/helpers.js so
    // stacking/template-match workers can use the same guard.
    //
    // Assert BEFORE destroying old cached buffers so a throw leaves state intact
    // (a subsequent call with valid dims can still reuse the previous cache).
    const extra = `batchSize=${batchSize}, src=${width}x${height}, analyze=${analyzeWidth}x${analyzeHeight}, bitDepth=${bitDepth}. Query 'get-max-batch-size' before calling analyzeBatch`;
    for (const [name, size] of [
        ['momentsPixelBuffer', momentsPixelSize],
        ['boundsPixelBuffer', boundsPixelSize],
        ['rgbaBuffer', rgbaBufferSize],
        ['pixelBuffer', pixelBufferSize]
    ]) {
        assertBufferFits(device, size, name, { extra });
    }

    // Destroy old buffers if they exist
    if (cachedAnalyzeBuffers) {
        Object.values(cachedAnalyzeBuffers).flat().forEach(buf => {
            if (buf && buf.destroy) buf.destroy();
        });
        cachedAnalyzeBuffers = null;
    }

    // Helper to create array of N identical buffers for concurrent batch support
    const createBufferArray = (size, usage) =>
        Array.from({ length: MAX_CONCURRENT_BATCHES }, () =>
            device.createBuffer({ size, usage })
        );

    cachedAnalyzeBuffers = {
        paramsBuffer: uniformBuffer(device, 32),  // 8 u32 values for demosaic params
        // Input container: full source resolution. This is where the reader's
        // uploaded frame data lands before demosaic (Bayer) or before downscale
        // (low-res crop-detect). Size scales with source, not analyze dims.
        inputBuffers: createBufferArray(pixelBufferSize, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST),
        // RGBA buffer: 4x larger for 16-bit to hold Float32 output (preserves precision for stacking).
        // Always at source resolution — input container for RGBA-input paths.
        rgbaBuffer: storageBuffer(device, rgbaBufferSize, { copySrc: true, copyDst: true }),
        // Downscaled RGBA staging (packed u8, 4 B/px). See requiredSizes above:
        // 16-byte placeholder when downsample is off, real size when on.
        downscaledRgbaBuffer: storageBuffer(device, downscaledRgbaSize, { copyDst: true, copySrc: true }),
        // Analysis-scale buffers (grayscale onward). Sized off analyze dims —
        // half source when downsampling, full source otherwise.
        grayBuffer: storageBuffer(device, analyzeBufferSize, { copySrc: true, copyDst: true }),
        grayReadback: readbackBuffer(device, analyzeBufferSize),
        blurredGrayBuffer: storageBuffer(device, analyzeBufferSize),
        tenengradBuffer: storageBuffer(device, analyzeBufferSize),
        reductionBuffer: storageBuffer(device, reductionSize, { copySrc: true }),
        momentsBuffer: storageBuffer(device, momentsPixelSize),
        momentsReductionBuffer: storageBuffer(device, momentsReductionSize, { copySrc: true }),
        reductionParamsBuffer: uniformBuffer(device, 32),
        momentsParamsBuffer: uniformBuffer(device, 16),
        reductionReadback: readbackBuffer(device, reductionSize),
        momentsReadback: readbackBuffer(device, momentsReductionSize),
        // Circularity + centroid + tilt: computed on GPU from moments (4 floats per frame: circ, cx, cy, tiltAngle)
        circularityBuffer: storageBuffer(device, circularitySize, { copySrc: true }),
        circularityParamsBuffer: uniformBuffer(device, 16),
        circularityReadback: readbackBuffer(device, circularitySize),
        // RGBA readback: matches rgbaBuffer size for 16-bit Float32 support (always at source resolution).
        rgbaReadback: readbackBuffer(device, rgbaBufferSize),
        // Uniform buffer for the downscale shader (srcW/H, dstW/H, batchSize + padding).
        downscaleParamsBuffer: uniformBuffer(device, 32),
        boundsBuffer: storageBuffer(device, boundsPixelSize),
        boundsReductionBuffer: storageBuffer(device, boundsReductionSize, { copySrc: true }),
        boundsParamsBuffer: uniformBuffer(device, 16),
        boundsReadback: readbackBuffer(device, boundsReductionSize)
    };

    cachedAnalyzeConfig = {
        batchSize,
        pixelCount,
        analyzePixelCount,
        numWorkgroups,
        bitDepth,
        pixelBufferSize,
        rgbaBufferSize,
        analyzeBufferSize,
        downscaledRgbaSize,
        momentsPixelSize,
        boundsPixelSize,
        reductionSize,
        momentsReductionSize,
        boundsReductionSize,
        circularitySize
    };

    return cachedAnalyzeBuffers;
}

/**
 * Cleanup cached analysis buffers
 */
function cleanupAnalyzeBuffers() {
    if (cachedAnalyzeBuffers) {
        Object.values(cachedAnalyzeBuffers).forEach(buf => {
            if (buf && buf.destroy) buf.destroy();
        });
        cachedAnalyzeBuffers = null;
        cachedAnalyzeConfig = null;
    }
}

// The reduction factor the most recent analyzeBatch ran at. 1 means full
// resolution; 2 means half in each axis, a quarter of the pixels.
let lastAnalyzeFactor = 1;

async function analyzeBatch(frames, width, height, bayerPattern, threshold, metadataOnly = false, grayOnly = false, lowResCropDetect = false) {
    if (!device || !queue) {
        throw new Error('WebGPU not initialized or device lost');
    }
    const batchSize = frames.length;

    // Dimensions as the CALLER sees them. Whatever we do to the data on the way
    // through, the result reports this space: result.width/height, and bounds
    // and centroid once scaled back up by `factor`.
    const srcWidth = width;
    const srcHeight = height;

    // Determine if we need demosaic (bayerPattern >= 0 means Bayer data)
    const needsDemosaic = bayerPattern >= 0;

    // Detect bit depth early so we allocate correct buffer sizes
    // 16-bit SER: needs 4x larger RGBA buffer for Float32 output (preserves precision)
    const bitDepth = needsDemosaic ? detectBitDepth(frames) : 8;

    // Pick the analysis resolution for THIS device.
    //
    // This used to be a fixed 2x, gated to 8-bit non-Bayer input, and applied
    // only when the user ticked the box. That left the two cases that actually
    // fail in the wild unserved: a 24MP frame still overflows a 128MB binding
    // at half resolution and needs a quarter, and camera RAW never qualified at
    // all because it is Bayer and 16-bit. So the factor is now chosen from the
    // device's own limit, and the manual setting only raises the floor.
    //
    // Only the pure analysis passes downscale. The preview path asks for full
    // demosaiced colour (grayOnly=false, metadataOnly=false) and must keep
    // source resolution, so it is excluded.
    const analysisOnly = grayOnly || metadataOnly;
    const bigEnough = width >= ANALYZE_SIZE_FLOOR && height >= ANALYZE_SIZE_FLOOR;
    let factor = (analysisOnly && bigEnough)
        ? chooseAnalyzeFactor(width, height, bitDepth, analyzeBindingLimitBytes(), lowResCropDetect ? 2 : 1)
        : 1;
    // Reported back with the results. Without it a log line can say what was
    // REQUESTED (lowResCropDetect on or off) but never what happened: the
    // device's own buffer limit can reduce further, or the size floor can mean
    // no reduction at all, and both look identical from the outside.
    lastAnalyzeFactor = factor;

    // Two different mechanisms, because they have to act at different points:
    //   Bayer  -> shrink the mosaic BEFORE upload. The RGBA downscale shader
    //             runs after demosaic, by which time the 16 B/px rgbaBuffer it
    //             reads is itself over the limit (201MB for a 12.6MP RAW).
    //   8-bit RGBA -> shrink on the GPU after upload, as before, but now by a
    //             device-chosen factor instead of always 2.
    // 16-bit non-Bayer (mono16) has no downscale path yet and stays full-res.
    let decimated = false;
    let shaderDownscale = false;
    if (factor > 1) {
        if (needsDemosaic) {
            const dec = decimateBayerFrames(frames, width, height, factor);
            if (dec.width < width) {
                frames = dec.frames;
                width = dec.width;
                height = dec.height;
                decimated = true;
            } else {
                factor = 1;
            }
        } else if (bitDepth === 8) {
            shaderDownscale = true;
        } else {
            factor = 1;
        }
    }

    // After decimation `width`/`height` ARE the analysis dimensions, so every
    // buffer below sizes off them and nothing else needs to know.
    const pixelCount = width * height;
    const analyzeWidth = shaderDownscale ? Math.ceil(width / factor) : width;
    const analyzeHeight = shaderDownscale ? Math.ceil(height / factor) : height;
    const analyzePixelCount = analyzeWidth * analyzeHeight;
    const numWorkgroups = Math.ceil(analyzePixelCount / 256);

    // A decimated run produces rgba/gray at the reduced size, which would not
    // match the source-space width/height the result reports. Nothing consumes
    // them on that path (the decimating callers read bounds and sharpness), so
    // skip the readback rather than hand back a mislabelled buffer.
    const skipPixelReadback = grayOnly || decimated;

    console.log(`[GPU] analyzeBatch: bitDepth=${bitDepth}, batchSize=${batchSize}, needsDemosaic=${needsDemosaic}, factor=${factor}${factor > 1 ? ` via ${decimated ? 'bayer-decimate' : 'rgba-shader'} (${srcWidth}×${srcHeight}→${analyzeWidth}×${analyzeHeight})` : ''}`);

    // Wait for analyze slot BEFORE getting buffers (only 1 analyzeBatch at a time since buffers aren't double-buffered)
    await acquireAnalyzeSlot();

    try {

    // Get cached buffers (creates if needed, reuses if possible)
    const buffers = getAnalyzeBuffers(batchSize, width, height, bitDepth, analyzeWidth, analyzeHeight);
    let grayAlreadyComputed = false;

    if (needsDemosaic) {
        // Upload Bayer data to input buffer (auto-stretch for 16-bit to handle dark data)
        const { data: bayerData, scale } = prepareBayerData(frames, pixelCount, false, width);
        queue.writeBuffer(buffers.inputBuffers[0], 0, bayerData);

        // Demosaic params (mixed u32/f32 for scale)
        // Note: bitDepth already determined above via detectBitDepth()
        // Always use bilinear (useVng=0) for analysis - VNG is done in stacking worker
        const paramsData = new ArrayBuffer(32);
        new Uint32Array(paramsData).set([width, height, batchSize, bayerPattern, 0, bitDepth, 0, 0]);
        new Float32Array(paramsData)[6] = scale;
        queue.writeBuffer(buffers.paramsBuffer, 0, paramsData);

        if (grayOnly) {
            // Grayscale-only demosaic (fast, no RGBA output)
            const demosaicGrayOnlyBindGroup = createBindGroup(device, demosaicGrayOnlyPipeline, [
                buffers.paramsBuffer, buffers.inputBuffers[0], buffers.grayBuffer
            ]);
            const encoder = device.createCommandEncoder();
            addComputePass(encoder, demosaicGrayOnlyPipeline, demosaicGrayOnlyBindGroup, imageWorkgroups(width, height, batchSize));
            logGpuSubmit('analyzeBatch:demosaic-grayOnly');
            queue.submit([encoder.finish()]);
        } else {
            // Run fused demosaic + grayscale (outputs both RGBA and grayscale in one pass)
            const demosaicGrayBindGroup = createBindGroup(device, demosaicGrayPipeline, [
                buffers.paramsBuffer, buffers.inputBuffers[0], buffers.rgbaBuffer, buffers.grayBuffer
            ]);
            const encoder = device.createCommandEncoder();
            addComputePass(encoder, demosaicGrayPipeline, demosaicGrayBindGroup, imageWorkgroups(width, height, batchSize));
            logGpuSubmit('analyzeBatch:demosaic+gray');
            queue.submit([encoder.finish()]);
        }
        grayAlreadyComputed = true;
    } else {
        // Input is RGBA (4 bytes/pixel), 8-bit mono (1 byte/pixel), or 16-bit mono (2 bytes/pixel)
        // Check first frame to determine format
        const firstFrame = frames[0];
        const isMono16 = firstFrame.data instanceof Uint16Array;
        let firstSrc;
        if (!isMono16) {
            if (firstFrame.data instanceof Uint8Array || firstFrame.data instanceof Uint8ClampedArray) {
                firstSrc = firstFrame.data;
            } else if (firstFrame.data instanceof ArrayBuffer) {
                firstSrc = new Uint8Array(firstFrame.data);
            } else if (firstFrame.data.buffer instanceof ArrayBuffer) {
                firstSrc = new Uint8Array(firstFrame.data.buffer, firstFrame.data.byteOffset, firstFrame.data.byteLength);
            }
        }
        const isMono8 = !isMono16 && firstSrc && firstSrc.length === pixelCount;
        const isMonoInput = isMono8 || isMono16;

        if (isMonoInput) {
            // Mono grayscale input - expand to Uint8 RGBA for GPU processing
            // Note: 16-bit mono is scaled to 8-bit here. The GPU shaders (grayscale, crop)
            // only support packed u32 (8-bit RGBA) for non-Bayer input. Full 16-bit precision
            // for mono would require Float32 RGBA shaders (like the Bayer demosaic path has).

            // For 16-bit mono, find max value for auto-stretch scaling
            let scale16 = 1;
            if (isMono16) {
                let maxVal = 0;
                for (let i = 0; i < batchSize; i++) {
                    const src16 = frames[i].data;
                    const step = Math.max(1, Math.floor(pixelCount / 5000));
                    for (let j = 0; j < pixelCount; j += step) {
                        if (src16[j] > maxVal) maxVal = src16[j];
                    }
                }
                scale16 = maxVal > 0 ? 255 / maxVal : 1;
            }

            for (let i = 0; i < batchSize; i++) {
                const frame = frames[i];
                const rgba = new Uint8Array(pixelCount * 4);

                if (isMono16) {
                    const src16 = frame.data;
                    for (let j = 0; j < pixelCount; j++) {
                        const v = Math.min(255, Math.round(src16[j] * scale16));
                        rgba[j * 4] = v;
                        rgba[j * 4 + 1] = v;
                        rgba[j * 4 + 2] = v;
                        rgba[j * 4 + 3] = 255;
                    }
                } else {
                    let src;
                    if (frame.data instanceof Uint8Array || frame.data instanceof Uint8ClampedArray) {
                        src = frame.data;
                    } else if (frame.data instanceof ArrayBuffer) {
                        src = new Uint8Array(frame.data);
                    } else if (frame.data.buffer instanceof ArrayBuffer) {
                        src = new Uint8Array(frame.data.buffer, frame.data.byteOffset, frame.data.byteLength);
                    } else {
                        console.error('Unknown frame data type:', typeof frame.data, frame.data);
                        continue;
                    }
                    for (let j = 0; j < pixelCount; j++) {
                        const v = src[j];
                        rgba[j * 4] = v;
                        rgba[j * 4 + 1] = v;
                        rgba[j * 4 + 2] = v;
                        rgba[j * 4 + 3] = 255;
                    }
                }

                const byteOffset = i * pixelCount * 4;
                queue.writeBuffer(buffers.rgbaBuffer, byteOffset, rgba);
            }
            // Let grayscale shader convert RGBA to float32 grayscale
            // (don't set grayAlreadyComputed - we need the shader to run)
        } else {
            // Input is already RGBA - write each frame directly to GPU buffer (no staging buffer)
            for (let i = 0; i < batchSize; i++) {
                const frame = frames[i];
                const byteOffset = i * pixelCount * 4;  // 4 bytes per RGBA pixel
                // Handle both Uint8Array and ArrayBuffer inputs
                let src;
                if (frame.data instanceof Uint8Array || frame.data instanceof Uint8ClampedArray) {
                    src = frame.data;
                } else if (frame.data instanceof ArrayBuffer) {
                    src = new Uint8Array(frame.data);
                } else if (frame.data.buffer instanceof ArrayBuffer) {
                    // TypedArray - create Uint8Array view at correct offset
                    src = new Uint8Array(frame.data.buffer, frame.data.byteOffset, frame.data.byteLength);
                } else {
                    console.error('Unknown frame data type:', typeof frame.data, frame.data);
                    continue;
                }

                if (src.length !== pixelCount * 4) {
                    console.error(`Frame ${i}: RGBA data size mismatch. Expected ${pixelCount * 4}, got ${src.length}`);
                    continue;
                }

                // Write directly to GPU buffer at offset
                queue.writeBuffer(buffers.rgbaBuffer, byteOffset, src);
            }
        }
    }

    // Low-res crop-detect: run the 2× box-filter downscale before grayscale.
    // Reads rgbaBuffer (full source), writes downscaledRgbaBuffer at half dims.
    // Its own submit so the driver sees a clear boundary (also gives TDR a
    // fresh window; same reasoning as the analyzeBatch split above).
    if (shaderDownscale) {
        const dsParams = new ArrayBuffer(32);
        new Uint32Array(dsParams, 0, 6).set([width, height, analyzeWidth, analyzeHeight, batchSize, factor]);
        queue.writeBuffer(buffers.downscaleParamsBuffer, 0, dsParams);
        const dsBindGroup = createBindGroup(device, rgbaDownscalePipeline, [
            buffers.downscaleParamsBuffer, buffers.rgbaBuffer, buffers.downscaledRgbaBuffer
        ]);
        const encoder = device.createCommandEncoder();
        addComputePass(encoder, rgbaDownscalePipeline, dsBindGroup,
            [Math.ceil(analyzeWidth / 16), Math.ceil(analyzeHeight / 16), batchSize]);
        logGpuSubmit('analyzeBatch:rgba-downscale-2x');
        queue.submit([encoder.finish()]);
    }

    // Update params for grayscale/tenengrad. Dimensions here (and for every
    // shader below) are ANALYZE dims — half source when downsampling, full
    // source otherwise. Only the downscale shader above sees source dims.
    queue.writeBuffer(buffers.paramsBuffer, 0, new Uint32Array([analyzeWidth, analyzeHeight, batchSize, 0]));

    // Update reduction params
    // One split for all three reductions: they share this params buffer and all
    // run over the same per-pixel extent.
    const reduce = reductionDispatch(numWorkgroups, batchSize, maxWorkgroupsPerDimension());
    queue.writeBuffer(buffers.reductionParamsBuffer, 0,
        new Uint32Array([analyzeWidth, analyzeHeight, batchSize, analyzePixelCount, reduce.dispatchWidth]));

    // Update moments params (with threshold)
    const momentsParamsData = new ArrayBuffer(16);
    new Uint32Array(momentsParamsData, 0, 3).set([analyzeWidth, analyzeHeight, batchSize]);
    new Float32Array(momentsParamsData, 12, 1).set([threshold]);
    queue.writeBuffer(buffers.momentsParamsBuffer, 0, momentsParamsData);

    // Create bind groups (must recreate each time)
    // Use Float32 shader for 16-bit RGBA (4 floats per pixel), regular shader for 8-bit (packed u32).
    // Grayscale reads from downscaledRgbaBuffer when downsampling, rgbaBuffer otherwise.
    const grayPipeline = bitDepth === 16 ? grayscaleFloat32Pipeline : grayscalePipeline;
    const grayInputBuffer = shaderDownscale ? buffers.downscaledRgbaBuffer : buffers.rgbaBuffer;
    const grayBindGroup = createBindGroup(device, grayPipeline, [
        buffers.paramsBuffer, grayInputBuffer, buffers.grayBuffer
    ]);
    const sharpnessBindGroup = createBindGroup(device, tenengradPipeline, [
        buffers.paramsBuffer, buffers.grayBuffer, buffers.tenengradBuffer
    ]);
    const reductionBindGroup = createBindGroup(device, reductionPipeline, [
        buffers.reductionParamsBuffer, buffers.tenengradBuffer, buffers.reductionBuffer
    ]);
    const momentsBindGroup = createBindGroup(device, momentsPipeline, [
        buffers.momentsParamsBuffer, buffers.grayBuffer, buffers.momentsBuffer
    ]);
    const momentsReductionBindGroup = createBindGroup(device, momentsReductionPipeline, [
        buffers.reductionParamsBuffer, buffers.momentsBuffer, buffers.momentsReductionBuffer
    ]);

    // Circularity final pass: compute circularity from summed moments on GPU.
    // Default centroid used when moments come back as all-zero (fallback for
    // low-signal frames) — must be in analyze coord space since the shader
    // outputs coordinates that the JS below will scale back to source.
    const circularityParamsData = new ArrayBuffer(16);
    new Uint32Array(circularityParamsData, 0, 2).set([numWorkgroups, batchSize]);
    new Float32Array(circularityParamsData, 8, 2).set([analyzeWidth / 2, analyzeHeight / 2]);
    queue.writeBuffer(buffers.circularityParamsBuffer, 0, circularityParamsData);
    const circularityBindGroup = createBindGroup(device, circularityFinalPipeline, [
        buffers.circularityParamsBuffer, buffers.momentsReductionBuffer, buffers.circularityBuffer
    ]);

    // Update bounds params (same threshold as moments)
    const boundsParamsData = new ArrayBuffer(16);
    new Uint32Array(boundsParamsData, 0, 3).set([analyzeWidth, analyzeHeight, batchSize]);
    new Float32Array(boundsParamsData, 12, 1).set([threshold]);
    queue.writeBuffer(buffers.boundsParamsBuffer, 0, boundsParamsData);

    const boundsBindGroup = createBindGroup(device, boundsPipeline, [
        buffers.boundsParamsBuffer, buffers.grayBuffer, buffers.boundsBuffer
    ]);
    const boundsReductionBindGroup = createBindGroup(device, boundsReductionPipeline, [
        buffers.reductionParamsBuffer, buffers.boundsBuffer, buffers.boundsReductionBuffer
    ]);

    // Split the analyze pipeline across three queue.submit calls so the Windows
    // graphics driver's Timeout Detection & Recovery (TDR, default ~2s per
    // submit) doesn't kill the device on big images. Windows Chrome/Edge/Opera
    // GPU-device-lost errors on 4000×3000+ frames traced back to a single 12MP
    // moments dispatch pushing the whole encoder past TDR. Buffers persist
    // across submits, so no data resend needed. Overhead per extra submit is a
    // few µs; the compute we're breaking up is orders of magnitude larger.
    let pass;
    let encoder;

    // Submit 1: grayscale (skip if fused demosaic+gray already produced it above).
    // Workgroup counts here (and the tenengrad/moments/bounds pass below) are
    // ANALYZE-sized so the shaders never step past the analyze buffer bounds.
    if (!grayAlreadyComputed) {
        encoder = device.createCommandEncoder();
        pass = encoder.beginComputePass();
        pass.setPipeline(grayPipeline);
        pass.setBindGroup(0, grayBindGroup);
        pass.dispatchWorkgroups(Math.ceil(analyzeWidth / 16), Math.ceil(analyzeHeight / 16), batchSize);
        pass.end();
        logGpuSubmit(grayOnly ? 'analyzeBatch:grayscale(grayOnly)' : 'analyzeBatch:grayscale');
        queue.submit([encoder.finish()]);
    }

    // Submit 2: heavy per-pixel work (tenengrad + moments + bounds). All three
    // read from grayBuffer with independent outputs, so still cheap to bundle
    // into one compute pass — but isolating them in their own submit is what
    // gives the TDR watchdog a fresh window. Moments (24 B/px write) is the
    // hot loop; putting it here on its own gives the most TDR headroom.
    encoder = device.createCommandEncoder();
    pass = encoder.beginComputePass();
    pass.setPipeline(tenengradPipeline);
    pass.setBindGroup(0, sharpnessBindGroup);
    pass.dispatchWorkgroups(Math.ceil(analyzeWidth / 16), Math.ceil(analyzeHeight / 16), batchSize);
    pass.setPipeline(momentsPipeline);
    pass.setBindGroup(0, momentsBindGroup);
    pass.dispatchWorkgroups(Math.ceil(analyzeWidth / 16), Math.ceil(analyzeHeight / 16), batchSize);
    pass.setPipeline(boundsPipeline);
    pass.setBindGroup(0, boundsBindGroup);
    pass.dispatchWorkgroups(Math.ceil(analyzeWidth / 16), Math.ceil(analyzeHeight / 16), batchSize);
    pass.end();
    logGpuSubmit('analyzeBatch:tenengrad+moments+bounds');
    queue.submit([encoder.finish()]);

    // Submit 3: reductions + circularity + readback copies. Reduction shaders
    // are workgroup-count sized (tiny compared to per-pixel work), circularity
    // is a single batchSize/64 dispatch — total cost here is orders of
    // magnitude below the heavy pass, but keeping them in a separate submit
    // means the mapAsync we await below fences on THIS submit, not the heavy
    // one, so the GPU can start the readback copies as soon as reductions
    // finish while the driver is done with the heavy pass.
    encoder = device.createCommandEncoder();
    pass = encoder.beginComputePass();
    pass.setPipeline(reductionPipeline);
    pass.setBindGroup(0, reductionBindGroup);
    pass.dispatchWorkgroups(...reduce.dispatch);
    pass.setPipeline(momentsReductionPipeline);
    pass.setBindGroup(0, momentsReductionBindGroup);
    pass.dispatchWorkgroups(...reduce.dispatch);
    pass.setPipeline(boundsReductionPipeline);
    pass.setBindGroup(0, boundsReductionBindGroup);
    pass.dispatchWorkgroups(...reduce.dispatch);
    pass.end();

    // Circularity final pass: must run after moments reduction completes.
    pass = encoder.beginComputePass();
    pass.setPipeline(circularityFinalPipeline);
    pass.setBindGroup(0, circularityBindGroup);
    pass.dispatchWorkgroups(Math.ceil(batchSize / 64), 1, 1);
    pass.end();

    // Copy results for readback.
    const reductionCopySize = batchSize * numWorkgroups * 4;
    const circularityCopySize = batchSize * 4 * 4;  // 4 floats per frame: circ, cx, cy, tiltAngle (computed on GPU)
    const boundsCopySize = batchSize * numWorkgroups * 4 * 4;
    // RGBA copy size: 4x larger for 16-bit (Float32 output vs packed Uint8).
    // rgbaBuffer stays at SOURCE resolution regardless of downsample, so the
    // reader always gets full-res preview pixels back.
    const rgbaBytesPerPixel = bitDepth === 16 ? 16 : 4;
    const rgbaCopySize = batchSize * pixelCount * rgbaBytesPerPixel;

    encoder.copyBufferToBuffer(buffers.reductionBuffer, 0, buffers.reductionReadback, 0, reductionCopySize);
    encoder.copyBufferToBuffer(buffers.circularityBuffer, 0, buffers.circularityReadback, 0, circularityCopySize);
    encoder.copyBufferToBuffer(buffers.boundsReductionBuffer, 0, buffers.boundsReadback, 0, boundsCopySize);
    // Skip RGBA and grayscale readback in grayOnly mode (saves significant bandwidth).
    // Grayscale buffer is float32 at ANALYZE resolution (half source when
    // downsampling), so the copy size follows analyzePixelCount, not pixelCount.
    const grayCopySize = batchSize * analyzePixelCount * 4;
    if (!grayOnly) {
        encoder.copyBufferToBuffer(buffers.rgbaBuffer, 0, buffers.rgbaReadback, 0, rgbaCopySize);
        encoder.copyBufferToBuffer(buffers.grayBuffer, 0, buffers.grayReadback, 0, grayCopySize);
    }

    logGpuSubmit(grayOnly ? 'analyzeBatch:reductions+readback(grayOnly)' : 'analyzeBatch:reductions+readback');
    queue.submit([encoder.finish()]);

    // Read back results.
    // The map/read/unmap sequence is wrapped so a throw part-way through cannot
    // leave an earlier buffer mapped — these are cached and reused, see unmapAll.
    let reductionData, circularityData, boundsData;
    // RGBA and grayscale readback only when not in grayOnly mode
    let rgbaData = null;
    let grayData = null;
    const mappedReadbacks = [
        buffers.reductionReadback,
        buffers.circularityReadback,
        buffers.boundsReadback,
    ];
    if (!skipPixelReadback) mappedReadbacks.push(buffers.rgbaReadback, buffers.grayReadback);
    try {
        await safeMapAsync(buffers.reductionReadback, GPUMapMode.READ);
        await safeMapAsync(buffers.circularityReadback, GPUMapMode.READ);
        await safeMapAsync(buffers.boundsReadback, GPUMapMode.READ);

        reductionData = new Float32Array(buffers.reductionReadback.getMappedRange().slice(0, reductionCopySize));
        circularityData = new Float32Array(buffers.circularityReadback.getMappedRange().slice(0, circularityCopySize));
        boundsData = new Uint32Array(buffers.boundsReadback.getMappedRange().slice(0, boundsCopySize));

        if (!skipPixelReadback) {
            await safeMapAsync(buffers.rgbaReadback, GPUMapMode.READ);
            await safeMapAsync(buffers.grayReadback, GPUMapMode.READ);
            // RGBA data type depends on bit depth:
            // - 8-bit: Uint8Array (packed RGBA, 4 bytes/pixel)
            // - 16-bit: Float32Array (4 floats/pixel, values in 0-1 range)
            const rgbaRawBuffer = buffers.rgbaReadback.getMappedRange().slice(0, rgbaCopySize);
            rgbaData = bitDepth === 16 ? new Float32Array(rgbaRawBuffer) : new Uint8Array(rgbaRawBuffer);
            // Grayscale is always Float32 (sharpness values in 0-1 range)
            const grayRawBuffer = buffers.grayReadback.getMappedRange().slice(0, grayCopySize);
            grayData = new Float32Array(grayRawBuffer);
        }
    } finally {
        unmapAll(mappedReadbacks);
    }

    // Process results for each frame
    const results = [];

    for (let i = 0; i < batchSize; i++) {
        // Sum up partial Tenengrad reductions
        let tenengradSum = 0;
        for (let w = 0; w < numWorkgroups; w++) {
            tenengradSum += reductionData[i * numWorkgroups + w];
        }

        // Sharpness is a normalized per-pixel intensity metric — scale-invariant
        // enough that computing the mean over analyzePixelCount (matching what
        // the shader actually processed) keeps the values comparable to the
        // non-downsampled path. Scale by 255² to match CPU 0-255 convention.
        const sharpness = (tenengradSum / analyzePixelCount) * 65025;

        // Get circularity, centroid, and tilt angle from GPU (computed in
        // circularityFinalShader). These are in ANALYZE-coordinate space when
        // downsampling — scale back to source coordinates below.
        const circIdx = i * 4;
        const circularity = circularityData[circIdx];
        const rawCentroidX = circularityData[circIdx + 1];
        const rawCentroidY = circularityData[circIdx + 2];
        const tiltAngle = circularityData[circIdx + 3];
        const centroidX = rawCentroidX * factor;
        const centroidY = rawCentroidY * factor;

        // Calculate bounds from partial reductions. Bounds come back in
        // analyze-coord space; clamp against analyze dims here, then scale
        // to source coords when building the bounds object.
        let minX = analyzeWidth, minY = analyzeHeight, maxX = 0, maxY = 0;
        for (let w = 0; w < numWorkgroups; w++) {
            const idx = (i * numWorkgroups + w) * 4;
            const wMinX = boundsData[idx];
            const wMinY = boundsData[idx + 1];
            const wMaxX = boundsData[idx + 2];
            const wMaxY = boundsData[idx + 3];
            if (wMinX < minX) minX = wMinX;
            if (wMinY < minY) minY = wMinY;
            if (wMaxX > maxX) maxX = wMaxX;
            if (wMaxY > maxY) maxY = wMaxY;
        }

        // Build bounds object (null if no bright pixels detected). x/y/width/
        // height are scaled to source coords so downstream code (crop selection
        // in useImageReader) doesn't need to know about the downsample factor.
        let bounds = null;
        if (maxX >= minX && maxY >= minY && minX < analyzeWidth && minY < analyzeHeight) {
            bounds = {
                x: minX * factor,
                y: minY * factor,
                width: (maxX - minX + 1) * factor,
                height: (maxY - minY + 1) * factor,
                centroidX,
                centroidY
            };
        }

        // Build result object
        const result = {
            sharpness,
            circularity,
            tiltAngle,
            bounds,
            width: srcWidth,
            height: srcHeight,
            analyzeFactor: factor,
            index: frames[i].index
        };

        // Extract RGBA and grayscale for this frame (skip in grayOnly mode)
        if (!skipPixelReadback && rgbaData) {
            // Size depends on bit depth: 4 bytes/pixel (8-bit) or 16 bytes/pixel (16-bit Float32)
            const elementsPerPixel = bitDepth === 16 ? 4 : 4;  // 4 floats or 4 bytes
            const frameRgba = rgbaData.slice(i * pixelCount * elementsPerPixel, (i + 1) * pixelCount * elementsPerPixel);

            // Return buffer in appropriate format for stacking
            // - 8-bit: uint8Buffer (packed RGBA) - GPU stacker converts to float32 on GPU
            // - 16-bit: float32Buffer (4 floats/pixel, 0-1 range) - preserves full precision for stacking
            if (bitDepth === 16) {
                // 16-bit: return Float32 buffer (preserves precision through stacking)
                result.float32Buffer = frameRgba.buffer.slice(frameRgba.byteOffset, frameRgba.byteOffset + frameRgba.byteLength);
            } else {
                // 8-bit: return Uint8 buffer (GPU stacker converts to float32 on GPU)
                result.uint8Buffer = frameRgba.buffer.slice(frameRgba.byteOffset, frameRgba.byteOffset + frameRgba.byteLength);
            }

            // Also extract grayscale for side-by-side preview
            if (grayData) {
                const frameGray = grayData.slice(i * pixelCount, (i + 1) * pixelCount);
                result.grayBuffer = frameGray.buffer.slice(frameGray.byteOffset, frameGray.byteOffset + frameGray.byteLength);
            }
        }

        results.push(result);
    }

    // Buffers are cached and reused - no cleanup here
    return results;

    } finally {
        // Release analyze slot to allow next analyzeBatch to proceed (even on error)
        releaseAnalyzeSlot();
    }
}

// Cached buffers for crop+analyze
let cachedCropBuffers = null;
let cachedCropConfig = null;

/**
 * Get or create buffers for crop+analyze operation.
 *
 * IMPORTANT: Like getAnalyzeBuffers, 16-bit SER files need 4x larger RGBA buffers
 * to hold Float32 output and preserve precision through stacking.
 *
 * @param {number} bitDepth - 8 or 16, determines cropped RGBA buffer size
 */
async function getCropAnalyzeBuffers(batchSize, srcWidth, srcHeight, cropWidth, cropHeight, bitDepth = 8) {
    const srcPixelCount = srcWidth * srcHeight;
    const cropPixelCount = cropWidth * cropHeight;
    const numWorkgroups = Math.ceil(cropPixelCount / 256);

    // Cropped RGBA size: 4x larger for 16-bit (Float32 output)
    const croppedRgbaBytesPerPixel = bitDepth === 16 ? 16 : 4;

    // Packed grayscale for template matching: 4 pixels per u32
    const packedGraySize = Math.ceil(batchSize * cropPixelCount / 4) * 4;

    const requiredSizes = {
        inputSize: batchSize * srcPixelCount * 4,       // Raw Bayer (u32 per pixel)
        centersSize: batchSize * 8,                     // 2 floats per frame (x, y)
        boundsOutputSize: batchSize * 16,               // 4 u32 per frame (minX, minY, maxX, maxY)
        croppedRgbaSize: batchSize * cropPixelCount * croppedRgbaBytesPerPixel, // Cropped RGBA output (16-bit = 4x)
        packedGraySize: packedGraySize,                 // Packed u8 grayscale for template matching (4 pixels per u32)
        graySize: batchSize * cropPixelCount * 4,       // Grayscale float (always f32)
        tenengradSize: batchSize * cropPixelCount * 4,
        reductionSize: batchSize * numWorkgroups * 4,   // 1 float per workgroup (tenengrad)
        momentsSize: batchSize * cropPixelCount * 6 * 4,      // 6 floats per pixel
        momentsReductionSize: batchSize * numWorkgroups * 6 * 4,  // 6 floats per workgroup
        sharpnessFinalSize: batchSize * 4,              // 1 float per frame (tenengrad)
        bitDepth,
        numWorkgroups  // Store for use in shader params
    };

    // Validate cache - EVERY batch-sized buffer must be checked. Missing checks
    // caused Sentry EISE-MS: a later call with a larger batchSize reused an
    // too-small buffer and the readback copyBufferToBuffer overflowed.
    if (cachedCropBuffers && cachedCropConfig &&
        cachedCropConfig.inputSize >= requiredSizes.inputSize &&
        cachedCropConfig.centersSize >= requiredSizes.centersSize &&
        cachedCropConfig.croppedRgbaSize >= requiredSizes.croppedRgbaSize &&
        cachedCropConfig.packedGraySize >= requiredSizes.packedGraySize &&
        cachedCropConfig.graySize >= requiredSizes.graySize &&
        cachedCropConfig.tenengradSize >= requiredSizes.tenengradSize &&
        cachedCropConfig.momentsSize >= requiredSizes.momentsSize &&
        cachedCropConfig.reductionSize >= requiredSizes.reductionSize &&
        cachedCropConfig.momentsReductionSize >= requiredSizes.momentsReductionSize &&
        cachedCropConfig.boundsOutputSize >= requiredSizes.boundsOutputSize &&
        cachedCropConfig.sharpnessFinalSize >= requiredSizes.sharpnessFinalSize) {
        cachedCropConfig.bitDepth = bitDepth;
        return cachedCropBuffers;
    }

    // Need to recreate buffers - wait for other batches to finish first
    // (current batch already has a slot, so activeBatchCount >= 1)
    while (activeBatchCount > 1) {
        await new Promise(resolve => setTimeout(resolve, 10));
    }

    // Cleanup old buffers (safe now - only current batch is active)
    if (cachedCropBuffers) {
        Object.values(cachedCropBuffers).flat().forEach(buf => {
            if (buf && buf.destroy) buf.destroy();
        });
        // Keep activeBatchCount at 1 (current batch still has its slot)
        batchWaiters = [];
    }

    // Helper to create array of N identical buffers for concurrent batch support
    const createBufferArray = (size, usage) =>
        Array.from({ length: MAX_CONCURRENT_BATCHES }, () =>
            device.createBuffer({ size, usage })
        );

    cachedCropBuffers = {
        // 48 B, not 32: demosaicCropShader carries 9 u32/f32 (srcW, srcH, cropW,
        // cropH, bayerPattern, batchSize, useVng, bitDepth, scale) = 36 B, which a
        // uniform binding rounds up to 48. The rgba/mono16 crop shaders use fewer.
        paramsBuffer: uniformBuffer(device, 48),
        inputBuffers: createBufferArray(requiredSizes.inputSize, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST),
        centersBuffer: storageBuffer(device, requiredSizes.centersSize, { copyDst: true }),
        boundsOutputBuffer: storageBuffer(device, requiredSizes.boundsOutputSize, { copySrc: true }),
        // N-buffering for readback (matches MAX_CONCURRENT_BATCHES)
        boundsOutputReadbacks: createBufferArray(requiredSizes.boundsOutputSize, GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST),
        centroidParamsBuffer: uniformBuffer(device, 16),  // 4 u32s: srcWidth, srcHeight, batchSize, numWorkgroups
        croppedRgbaBuffer: storageBuffer(device, requiredSizes.croppedRgbaSize, { copySrc: true }),
        // Packed grayscale for template matching (output by demosaic shader)
        packedGrayBuffer: storageBuffer(device, requiredSizes.packedGraySize, { copySrc: true, copyDst: true }),
        packedGrayReadbacks: createBufferArray(requiredSizes.packedGraySize, GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST),
        grayBuffer: storageBuffer(device, requiredSizes.graySize, { copySrc: true }),
        grayReadbacks: createBufferArray(requiredSizes.graySize, GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST),
        tenengradBuffer: storageBuffer(device, requiredSizes.tenengradSize),
        reductionBuffer: storageBuffer(device, requiredSizes.reductionSize, { copySrc: true }),
        readbackBuffers: createBufferArray(requiredSizes.reductionSize, GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST),
        momentsBuffer: storageBuffer(device, requiredSizes.momentsSize),
        momentsReductionBuffer: storageBuffer(device, requiredSizes.momentsReductionSize, { copySrc: true }),
        momentsReadbackBuffers: createBufferArray(requiredSizes.momentsReductionSize, GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST),
        croppedReadbackBuffers: createBufferArray(requiredSizes.croppedRgbaSize, GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST),
        grayParamsBuffer: uniformBuffer(device, 16),
        reductionParamsBuffer: uniformBuffer(device, 32),
        momentsParamsBuffer: uniformBuffer(device, 16),
        // Final sharpness reduction: 1 float per frame (tenengrad)
        sharpnessFinalBuffer: storageBuffer(device, requiredSizes.sharpnessFinalSize, { copySrc: true }),
        sharpnessFinalReadbacks: createBufferArray(requiredSizes.sharpnessFinalSize, GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST),
        sharpnessFinalParamsBuffer: uniformBuffer(device, 16)
    };

    cachedCropConfig = { ...requiredSizes, bufferGen: 0 };
    return cachedCropBuffers;
}

// Toggle buffer generation for double-buffering
function rotateCropBuffers() {
    if (cachedCropConfig) {
        cachedCropConfig.bufferGen = (cachedCropConfig.bufferGen || 0) + 1;
    }
}

/**
 * Crop + Analyze batch: demosaic+crop raw frames, then analyze cropped output
 * @param {Array} frames - Array of {data: Uint8Array|Uint16Array, index: number}
 * @param {number} srcWidth - Source frame width
 * @param {number} srcHeight - Source frame height
 * @param {number} cropWidth - Output width (== srcWidth when not cropping)
 * @param {number} cropHeight - Output height (== srcHeight when not cropping)
 * @param {Array} centers - Array of {x, y} per-frame centers
 * @param {number} bayerPattern - Bayer pattern (0-3, or -1 for mono)
 * @param {number} threshold - Threshold for moments (default 0.1)
 * @param {boolean} metadataOnly - If true, skip float32 buffer readback
 */
async function cropAndAnalyzeBatch(frames, srcWidth, srcHeight, cropWidth, cropHeight, centers, bayerPattern, threshold = 0.1, metadataOnly = false) {
    if (!device || !queue) {
        throw new Error('WebGPU not initialized or device lost');
    }
    const batchSize = frames.length;
    const srcPixelCount = srcWidth * srcHeight;
    const cropPixelCount = cropWidth * cropHeight;
    const numWorkgroups = Math.ceil(cropPixelCount / 256);

    const needsDemosaic = bayerPattern >= 0;

    // Detect bitDepth FIRST so we allocate correct buffer sizes
    // 16-bit sources (Bayer or mono) need 4x larger RGBA buffers for Float32 output
    const bitDepth = detectBitDepth(frames);
    console.log(`[GPU] cropAndAnalyzeBatch: bitDepth=${bitDepth}, batchSize=${batchSize}, needsDemosaic=${needsDemosaic}`);

    // Wait for a batch slot BEFORE getting buffers (prevents buffer destruction while in use)
    await acquireBatchSlot();

    try {

    const buffers = await getCropAnalyzeBuffers(batchSize, srcWidth, srcHeight, cropWidth, cropHeight, bitDepth);

    // Upload centers
    const centersData = new Float32Array(batchSize * 2);
    for (let i = 0; i < batchSize; i++) {
        centersData[i * 2] = centers[i].x;
        centersData[i * 2 + 1] = centers[i].y;
    }
    queue.writeBuffer(buffers.centersBuffer, 0, centersData);

    // Prepare Bayer data (we already know bitDepth)
    let bayerData = null;
    let scale = 1.0;
    if (needsDemosaic) {
        // DEBUG: Check raw input values
        if (frames[0]?.data) {
            const rawData = frames[0].data;
            const midIdx = Math.floor(rawData.length / 2);
            console.log(`[GPU] cropAndAnalyzeBatch raw input: type=${rawData.constructor?.name}, midValue=${rawData[midIdx]}, sample=[${rawData[midIdx]}, ${rawData[midIdx+1]}, ${rawData[midIdx+2]}]`);
        }
        const prepared = prepareBayerData(frames, srcPixelCount, false, srcWidth);
        bayerData = prepared.data;
        scale = prepared.scale;
    }

    // Set crop params (always bilinear demosaic - VNG is done in stacking worker)
    // 48 B to match the 9-slot demosaicCropShader Params struct.
    const cropParams = new ArrayBuffer(48);
    new Uint32Array(cropParams).set([srcWidth, srcHeight, cropWidth, cropHeight, bayerPattern >= 0 ? bayerPattern : 0, batchSize, 0, bitDepth, 0]);
    new Float32Array(cropParams)[8] = scale;
    queue.writeBuffer(buffers.paramsBuffer, 0, cropParams);

    // DEBUG: Log shader params
    console.log(`[GPU] cropAndAnalyzeBatch shader params: srcWidth=${srcWidth}, srcHeight=${srcHeight}, crop=${cropWidth}x${cropHeight}, bayerPattern=${bayerPattern}, batchSize=${batchSize}, bitDepth=${bitDepth}, scale=${scale}`);

    // Prepare all bind groups and parameters upfront
    queue.writeBuffer(buffers.grayParamsBuffer, 0, new Uint32Array([cropWidth, cropHeight, batchSize, 0]));
    const reduce = reductionDispatch(numWorkgroups, batchSize, maxWorkgroupsPerDimension());
    queue.writeBuffer(buffers.reductionParamsBuffer, 0,
        new Uint32Array([cropWidth, cropHeight, batchSize, cropPixelCount, reduce.dispatchWidth]));

    const momentsParamsData = new ArrayBuffer(16);
    new Uint32Array(momentsParamsData, 0, 3).set([cropWidth, cropHeight, batchSize]);
    new Float32Array(momentsParamsData, 12, 1).set([threshold]);
    queue.writeBuffer(buffers.momentsParamsBuffer, 0, momentsParamsData);

    // Create bind groups for analysis passes
    // Use Float32 shader for 16-bit RGBA (4 floats per pixel), regular shader for 8-bit (packed u32)
    const grayPipeline = bitDepth === 16 ? grayscaleFloat32Pipeline : grayscalePipeline;
    const grayBindGroup = createBindGroup(device, grayPipeline, [
        buffers.grayParamsBuffer, buffers.croppedRgbaBuffer, buffers.grayBuffer
    ]);
    const sharpnessBindGroup = createBindGroup(device, tenengradPipeline, [
        buffers.grayParamsBuffer, buffers.grayBuffer, buffers.tenengradBuffer
    ]);
    const reduceBindGroup = createBindGroup(device, reductionPipeline, [
        buffers.reductionParamsBuffer, buffers.tenengradBuffer, buffers.reductionBuffer
    ]);
    const momentsBindGroup = createBindGroup(device, momentsPipeline, [
        buffers.momentsParamsBuffer, buffers.grayBuffer, buffers.momentsBuffer
    ]);
    const momentsReduceBindGroup = createBindGroup(device, momentsReductionPipeline, [
        buffers.reductionParamsBuffer, buffers.momentsBuffer, buffers.momentsReductionBuffer
    ]);

    // Split the crop+analyze pipeline across two queue.submit calls: the
    // first covers the crop/demosaic pass that reads at full source resolution
    // (TDR risk on Windows for large frames); the second covers the
    // crop-sized grayscale/tenengrad/moments/reductions that follow. See
    // analyzeBatch for the equivalent split — same TDR reasoning.
    let encoder = device.createCommandEncoder();

    // Clear packed gray buffer before demosaic (atomicOr needs zeros)
    const packedGraySize = Math.ceil(batchSize * cropPixelCount / 4) * 4;
    encoder.clearBuffer(buffers.packedGrayBuffer, 0, packedGraySize);

    if (needsDemosaic) {
        // Upload Bayer data (already prepared above)
        queue.writeBuffer(buffers.inputBuffers[0], 0, bayerData);

        const demosaicCropBindGroup = createBindGroup(device, demosaicCropPipeline, [
            buffers.paramsBuffer, buffers.inputBuffers[0], buffers.centersBuffer,
            buffers.croppedRgbaBuffer, buffers.packedGrayBuffer
        ]);

        // Demosaic + crop pass (also outputs packed grayscale)
        let pass = encoder.beginComputePass();
        pass.setPipeline(demosaicCropPipeline);
        pass.setBindGroup(0, demosaicCropBindGroup);
        pass.dispatchWorkgroups(Math.ceil(cropWidth / 16), Math.ceil(cropHeight / 16), batchSize);
        pass.end();
    } else if (bitDepth === 16) {
        // 16-bit mono: upload raw u16 data, GPU shader crops and outputs Float32 RGBA
        // Pack all frames into a single buffer (2 bytes/pixel, same as Bayer 16-bit input layout)
        const bytesPerPixel = 2;
        const mono16Data = new Uint8Array(batchSize * srcPixelCount * bytesPerPixel);
        let maxVal = 0;
        for (let i = 0; i < batchSize; i++) {
            const src16 = frames[i].data;
            const srcBytes = new Uint8Array(src16.buffer, src16.byteOffset, src16.byteLength);
            mono16Data.set(srcBytes, i * srcPixelCount * bytesPerPixel);
            // Sample max for auto-stretch
            const step = Math.max(1, Math.floor(srcPixelCount / 5000));
            for (let j = 0; j < srcPixelCount; j += step) {
                if (src16[j] > maxVal) maxVal = src16[j];
            }
        }
        const scale = maxVal > 0 ? 1.0 / maxVal : 1.0;
        queue.writeBuffer(buffers.inputBuffers[0], 0, mono16Data);

        // mono16CropFloat32Shader has its own layout (batchSize slot 4, scale slot 5)
        // and, unlike the 8-bit RGBA branch, rewrites the buffer here rather than
        // reusing the demosaic-layout write from the top of this function.
        const paramsData = new ArrayBuffer(32);
        new Uint32Array(paramsData).set([srcWidth, srcHeight, cropWidth, cropHeight, batchSize, 0, 0, 0]);
        new Float32Array(paramsData)[5] = scale;
        queue.writeBuffer(buffers.paramsBuffer, 0, paramsData);

        const mono16CropBindGroup = createBindGroup(device, mono16CropFloat32Pipeline, [
            buffers.paramsBuffer, buffers.inputBuffers[0], buffers.centersBuffer,
            buffers.croppedRgbaBuffer, buffers.packedGrayBuffer
        ]);

        // Mono16 crop pass: reads packed u16, outputs Float32 RGBA + packed grayscale
        let pass = encoder.beginComputePass();
        pass.setPipeline(mono16CropFloat32Pipeline);
        pass.setBindGroup(0, mono16CropBindGroup);
        pass.dispatchWorkgroups(Math.ceil(cropWidth / 16), Math.ceil(cropHeight / 16), batchSize);
        pass.end();
    } else {
        // 8-bit input: RGBA (4 bytes/pixel) or 8-bit mono (1 byte/pixel)
        const firstFrame = frames[0];
        let firstSrc;
        if (firstFrame.data instanceof Uint8Array || firstFrame.data instanceof Uint8ClampedArray) {
            firstSrc = firstFrame.data;
        } else if (firstFrame.data instanceof ArrayBuffer) {
            firstSrc = new Uint8Array(firstFrame.data);
        } else if (firstFrame.data.buffer instanceof ArrayBuffer) {
            firstSrc = new Uint8Array(firstFrame.data.buffer, firstFrame.data.byteOffset, firstFrame.data.byteLength);
        }
        const isMonoInput = firstSrc && firstSrc.length === srcPixelCount;

        // Write each frame to GPU buffer (expand mono to RGBA if needed)
        for (let i = 0; i < batchSize; i++) {
            const frame = frames[i];
            const byteOffset = i * srcPixelCount * 4;

            if (isMonoInput) {
                let src;
                if (frame.data instanceof Uint8Array || frame.data instanceof Uint8ClampedArray) {
                    src = frame.data;
                } else if (frame.data instanceof ArrayBuffer) {
                    src = new Uint8Array(frame.data);
                } else if (frame.data.buffer instanceof ArrayBuffer) {
                    src = new Uint8Array(frame.data.buffer, frame.data.byteOffset, frame.data.byteLength);
                } else {
                    console.error('Unknown frame data type:', typeof frame.data);
                    continue;
                }
                const rgba = new Uint8Array(srcPixelCount * 4);
                for (let j = 0; j < srcPixelCount; j++) {
                    const v = src[j];
                    rgba[j * 4] = v;
                    rgba[j * 4 + 1] = v;
                    rgba[j * 4 + 2] = v;
                    rgba[j * 4 + 3] = 255;
                }
                queue.writeBuffer(buffers.inputBuffers[0], byteOffset, rgba);
            } else {
                // RGBA input - write directly
                let src;
                if (frame.data instanceof Uint8Array || frame.data instanceof Uint8ClampedArray) {
                    src = frame.data;
                } else if (frame.data instanceof ArrayBuffer) {
                    src = new Uint8Array(frame.data);
                } else if (frame.data.buffer instanceof ArrayBuffer) {
                    src = new Uint8Array(frame.data.buffer, frame.data.byteOffset, frame.data.byteLength);
                } else {
                    console.error('Unknown frame data type:', typeof frame.data);
                    continue;
                }
                queue.writeBuffer(buffers.inputBuffers[0], byteOffset, src);
            }
        }

        const rgbaCropBindGroup = createBindGroup(device, rgbaCropPipeline, [
            buffers.paramsBuffer, buffers.inputBuffers[0], buffers.centersBuffer,
            buffers.croppedRgbaBuffer, buffers.packedGrayBuffer
        ]);

        // RGBA crop pass (also outputs packed grayscale)
        let pass = encoder.beginComputePass();
        pass.setPipeline(rgbaCropPipeline);
        pass.setBindGroup(0, rgbaCropBindGroup);
        pass.dispatchWorkgroups(Math.ceil(cropWidth / 16), Math.ceil(cropHeight / 16), batchSize);
        pass.end();
    }

    // Submit 1: initial crop / demosaic. This pass reads srcW×srcH input per
    // frame (full source resolution) even though it writes to a cropWidth×cropHeight
    // output — that per-frame read work is what puts this dispatch
    // at TDR risk on Windows for big images (source is the same 4000×3000+
    // that trips the analyzeBatch heavy pass). Everything AFTER this runs at
    // cropWidth×cropHeight, orders of magnitude smaller, so we only need to
    // isolate this one for TDR mitigation.
    logGpuSubmit('cropAnalyzeBatch:crop-demosaic');
    queue.submit([encoder.finish()]);

    // Rebuild the encoder for the crop-sized work that follows. Buffers
    // persist across submits, so no state is lost.
    let pass;
    encoder = device.createCommandEncoder();

    // Grayscale pass
    pass = encoder.beginComputePass();
    pass.setPipeline(grayPipeline);
    pass.setBindGroup(0, grayBindGroup);
    pass.dispatchWorkgroups(Math.ceil(cropWidth / 16), Math.ceil(cropHeight / 16), batchSize);
    pass.end();

    // Combined pass: Tenengrad + Moments (both read from grayBuffer, independent outputs)
    pass = encoder.beginComputePass();
    pass.setPipeline(tenengradPipeline);
    pass.setBindGroup(0, sharpnessBindGroup);
    pass.dispatchWorkgroups(Math.ceil(cropWidth / 16), Math.ceil(cropHeight / 16), batchSize);
    pass.setPipeline(momentsPipeline);
    pass.setBindGroup(0, momentsBindGroup);
    pass.dispatchWorkgroups(Math.ceil(cropWidth / 16), Math.ceil(cropHeight / 16), batchSize);
    pass.end();

    // Combined pass: Both reductions (independent of each other)
    pass = encoder.beginComputePass();
    pass.setPipeline(reductionPipeline);
    pass.setBindGroup(0, reduceBindGroup);
    pass.dispatchWorkgroups(...reduce.dispatch);
    pass.setPipeline(momentsReductionPipeline);
    pass.setBindGroup(0, momentsReduceBindGroup);
    pass.dispatchWorkgroups(...reduce.dispatch);
    pass.end();

    // Select readback buffers based on generation (N-buffering for concurrent batches)
    const bufferIdx = (cachedCropConfig?.bufferGen || 0) % MAX_CONCURRENT_BATCHES;
    const readbackBuf = buffers.readbackBuffers[bufferIdx];
    const momentsReadbackBuf = buffers.momentsReadbackBuffers[bufferIdx];
    const croppedReadbackBuf = buffers.croppedReadbackBuffers[bufferIdx];
    const packedGrayReadbackBuf = buffers.packedGrayReadbacks[bufferIdx];

    // Copy results to readback buffers
    // 16-bit needs 4x more bytes per pixel (4 floats vs 1 packed u32)
    const croppedRgbaCopySize = batchSize * cropPixelCount * (bitDepth === 16 ? 16 : 4);
    encoder.copyBufferToBuffer(buffers.reductionBuffer, 0, readbackBuf, 0, batchSize * numWorkgroups * 4);
    encoder.copyBufferToBuffer(buffers.momentsReductionBuffer, 0, momentsReadbackBuf, 0, batchSize * numWorkgroups * 6 * 4);
    encoder.copyBufferToBuffer(buffers.croppedRgbaBuffer, 0, croppedReadbackBuf, 0, croppedRgbaCopySize);
    encoder.copyBufferToBuffer(buffers.packedGrayBuffer, 0, packedGrayReadbackBuf, 0, packedGraySize);

    // Submit 2: crop-sized grayscale/tenengrad/moments/reductions + readbacks.
    // All at cropWidth×cropHeight (typically 300-800 px), so this whole submit
    // is orders of magnitude smaller than Submit 1 — no TDR concern.
    logGpuSubmit('cropAnalyzeBatch:analysis+readback');
    queue.submit([encoder.finish()]);

    // Rotate buffers for next batch (so next batch uses alternate set)
    rotateCropBuffers();

    // Map all readback buffers in parallel for better throughput.
    // Promise.all rejects on the FIRST failure while the other three still
    // resolve and map their buffers, so without the finally below a single
    // device hiccup leaves up to three cached buffers mapped. See unmapAll.
    let reductionData, momentsData, croppedData, packedGrayData;
    const mappedReadbacks = [readbackBuf, momentsReadbackBuf, croppedReadbackBuf, packedGrayReadbackBuf];
    try {
        await Promise.all([
            safeMapAsync(readbackBuf, GPUMapMode.READ),
            safeMapAsync(momentsReadbackBuf, GPUMapMode.READ),
            safeMapAsync(croppedReadbackBuf, GPUMapMode.READ),
            safeMapAsync(packedGrayReadbackBuf, GPUMapMode.READ)
        ]);

        // Read data from mapped buffers
        reductionData = new Float32Array(readbackBuf.getMappedRange().slice(0));
        momentsData = new Float32Array(momentsReadbackBuf.getMappedRange().slice(0));

        // Cropped RGBA data type depends on bit depth:
        // - 8-bit: Uint8Array (packed RGBA, 4 bytes/pixel)
        // - 16-bit: Float32Array (4 floats/pixel, 0-1 range)
        const croppedRawBuffer = croppedReadbackBuf.getMappedRange().slice(0);
        croppedData = bitDepth === 16 ? new Float32Array(croppedRawBuffer) : new Uint8Array(croppedRawBuffer);

        // Packed grayscale for template matching and preview (8-bit, 1 byte per pixel)
        packedGrayData = new Uint8Array(packedGrayReadbackBuf.getMappedRange().slice(0));
    } finally {
        unmapAll(mappedReadbacks);
    }

    // DEBUG: Sample cropped data with full statistics
    if (bitDepth === 16 && batchSize > 0) {
        const framePixels = cropPixelCount;
        const centerIdx = Math.floor(framePixels / 2) * 4;

        // Calculate statistics for first frame
        let maxR = 0, maxG = 0, maxB = 0, sumR = 0, count = 0;
        for (let i = 0; i < framePixels * 4; i += 4) {
            if (croppedData[i] > 0.01 || croppedData[i+1] > 0.01 || croppedData[i+2] > 0.01) {
                sumR += croppedData[i];
                count++;
            }
            if (croppedData[i] > maxR) maxR = croppedData[i];
            if (croppedData[i+1] > maxG) maxG = croppedData[i+1];
            if (croppedData[i+2] > maxB) maxB = croppedData[i+2];
        }
        const avgR = count > 0 ? sumR / count : 0;

        console.log(`[GPU] Demosaic output stats: maxR=${maxR.toFixed(4)}, maxG=${maxG.toFixed(4)}, maxB=${maxB.toFixed(4)}, avgR=${avgR.toFixed(4)}`);
        console.log(`[GPU] Center pixel: R=${croppedData[centerIdx].toFixed(4)}, G=${croppedData[centerIdx+1].toFixed(4)}, B=${croppedData[centerIdx+2].toFixed(4)}`);
    }

    // Process results
    const results = [];
    for (let i = 0; i < batchSize; i++) {
        // Sum Tenengrad partials from workgroups
        let tenengradSum = 0;
        for (let w = 0; w < numWorkgroups; w++) {
            tenengradSum += reductionData[i * numWorkgroups + w];
        }
        // Scale by 255² = 65025 to match CPU which uses 0-255 grayscale (GPU uses 0-1)
        const sharpness = (tenengradSum / cropPixelCount) * 65025;

        // Sum moments for circularity (6 values per workgroup: m00, m10, m01, m20, m11, m02)
        let m00 = 0, m10 = 0, m01 = 0, m20 = 0, m11 = 0, m02 = 0;
        for (let w = 0; w < numWorkgroups; w++) {
            const idx = (i * numWorkgroups + w) * 6;
            m00 += momentsData[idx];
            m10 += momentsData[idx + 1];
            m01 += momentsData[idx + 2];
            m20 += momentsData[idx + 3];
            m11 += momentsData[idx + 4];
            m02 += momentsData[idx + 5];
        }

        let circularity = 0;
        if (m00 > 0) {
            const cx = m10 / m00;
            const cy = m01 / m00;

            // Central moments
            const mu20 = m20 / m00 - cx * cx;
            const mu02 = m02 / m00 - cy * cy;
            const mu11 = m11 / m00 - cx * cy;

            // Eigenvalues of covariance matrix
            const trace = mu20 + mu02;
            const det = mu20 * mu02 - mu11 * mu11;
            const discriminant = Math.sqrt(Math.max(0, trace * trace - 4 * det));
            const lambda1 = (trace + discriminant) / 2;
            const lambda2 = (trace - discriminant) / 2;

            // Circularity = ratio of eigenvalues (1 = perfect circle)
            if (lambda1 > 0) {
                circularity = Math.min(lambda2, lambda1) / Math.max(lambda2, lambda1);
            }
        }

        // Return buffer in appropriate format for stacking
        // - 8-bit: uint8Buffer (packed RGBA) - stacker converts to Float32 on GPU
        // - 16-bit: float32Buffer (4 floats/pixel) - preserves precision
        const elementsPerPixel = bitDepth === 16 ? 4 : 4;  // 4 floats or 4 bytes
        const frameRgba = croppedData.slice(i * cropPixelCount * elementsPerPixel, (i + 1) * cropPixelCount * elementsPerPixel);

        // Extract packed grayscale for this frame (8-bit, 1 byte per pixel)
        const grayBytesPerFrame = cropPixelCount;
        const framePackedGray = packedGrayData.slice(i * grayBytesPerFrame, (i + 1) * grayBytesPerFrame);

        const result = {
            sharpness,
            circularity,
            index: frames[i].index,
            width: cropWidth,
            height: cropHeight,
            // 8-bit grayscale for template matching and preview
            packedGrayBuffer: framePackedGray.buffer.slice(framePackedGray.byteOffset, framePackedGray.byteOffset + framePackedGray.byteLength)
        };

        if (bitDepth === 16) {
            result.float32Buffer = frameRgba.buffer.slice(frameRgba.byteOffset, frameRgba.byteOffset + frameRgba.byteLength);
        } else {
            result.uint8Buffer = frameRgba.buffer.slice(frameRgba.byteOffset, frameRgba.byteOffset + frameRgba.byteLength);
        }

        results.push(result);
    }

    return results;

    } finally {
        releaseBatchSlot();  // Allow next batch to proceed (even on error)
    }
}

/**
 * Combined detect + crop + analyze in ONE pass (single demosaic)
 * This is 2x faster than separate analyzeBatch + cropAndAnalyzeBatch
 *
 * Flow:
 * 1. Demosaic full frame to RGBA
 * 2. Detect bounds on full frame
 * 3. Read bounds to get centers
 * 4. Crop from already-demosaiced RGBA
 * 5. Calculate sharpness on cropped
 */
// Timing stats for detectCropAnalyzeBatch
let dcaBatchCount = 0;
let dcaPrepTime = 0;
let dcaGpuSubmitTime = 0;
let dcaMapAsyncTime = 0;
let dcaResultBuildTime = 0;
// Detailed per-step timing
let dcaUploadTime = 0;      // prepareBayerData + writeBuffer
let dcaDemosaicTime = 0;    // demosaic shader submit
let dcaBlurTime = 0;        // Gaussian blur for noise reduction
let dcaBoundsTime = 0;      // bounds detection + centroid submit
let dcaCropTime = 0;        // crop submit (non-grayOnly)
let dcaSharpnessTime = 0;   // sharpness + reduction submit

async function detectCropAnalyzeBatch(frames, srcWidth, srcHeight, cropSize, bayerPattern, threshold = 0.1, metadataOnly = false, grayOnly = false, nextBatchFrames = null) {
    if (!device || !queue) {
        throw new Error('WebGPU not initialized or device lost');
    }
    const t0 = performance.now();
    const batchSize = frames.length;
    const srcPixelCount = srcWidth * srcHeight;
    const cropPixelCount = cropSize * cropSize;
    const numWorkgroupsFull = Math.ceil(srcPixelCount / 256);
    const numWorkgroupsCrop = Math.ceil(cropPixelCount / 256);

    const needsDemosaic = bayerPattern >= 0;

    // Detect bit depth early for correct buffer allocation
    // 16-bit SER: needs 4x larger RGBA buffer for Float32 output (preserves precision)
    const bitDepth = needsDemosaic ? detectBitDepth(frames) : 8;
    console.log(`[GPU] detectCropAnalyzeBatch: bitDepth=${bitDepth}, batchSize=${batchSize}, needsDemosaic=${needsDemosaic}, grayOnly=${grayOnly}, threshold=${threshold}`);

    // Wait for a batch slot BEFORE getting buffers (prevents buffer destruction while in use)
    await acquireBatchSlot();

    try {

    // Get buffers for full-frame analysis
    const analyzeBuffers = getAnalyzeBuffers(batchSize, srcWidth, srcHeight, bitDepth);

    // Get buffers for cropped analysis (reuses some, creates others)
    // Planetary auto-crop is always square, so both crop dims are cropSize here.
    const cropBuffers = await getCropAnalyzeBuffers(batchSize, srcWidth, srcHeight, cropSize, cropSize, bitDepth);

    // ===== STEP 1: Upload raw data and demosaic =====
    // When grayOnly: demosaic directly to grayscale (fast path)
    // When !grayOnly: demosaic to RGBA (need color for stacking)
    const tUploadStart = performance.now();

    // Check if we have pre-uploaded data from previous batch's pipeline
    const usePipelinedData = pipelinedUpload.ready && pipelinedUpload.batchSize === batchSize && needsDemosaic;
    const currentInputBuffer = usePipelinedData
        ? analyzeBuffers.inputBuffers[pipelinedUpload.bufferIndex]
        : analyzeBuffers.inputBuffers[0];

    if (needsDemosaic) {
        let scale;
        if (usePipelinedData) {
            // Data already uploaded to alternate buffer - just use it
            scale = pipelinedUpload.scale;
            pipelinedUpload.ready = false;  // Consume the pre-uploaded data
        } else {
            // Normal path: prepare and upload data
            const prepared = prepareBayerData(frames, srcPixelCount, false, srcWidth);
            scale = prepared.scale;
            queue.writeBuffer(currentInputBuffer, 0, prepared.data);
        }

        // Always use bilinear (useVng=0) for analysis - VNG is done in stacking worker
        const paramsData = new ArrayBuffer(32);
        new Uint32Array(paramsData).set([srcWidth, srcHeight, batchSize, bayerPattern, 0, bitDepth, 0, 0]);
        new Float32Array(paramsData)[6] = scale;
        queue.writeBuffer(analyzeBuffers.paramsBuffer, 0, paramsData);
        dcaUploadTime += (performance.now() - tUploadStart);

        const tDemosaicStart = performance.now();
        if (grayOnly) {
            // Fast path: demosaic directly to grayscale (no RGBA)
            const demosaicGrayOnlyBindGroup = createBindGroup(device, demosaicGrayOnlyPipeline, [
                analyzeBuffers.paramsBuffer, currentInputBuffer, analyzeBuffers.grayBuffer
            ]);
            const encoder = device.createCommandEncoder();
            addComputePass(encoder, demosaicGrayOnlyPipeline, demosaicGrayOnlyBindGroup, imageWorkgroups(srcWidth, srcHeight, batchSize));
            logGpuSubmit('detectCropAnalyze:demosaic-grayOnly');
            queue.submit([encoder.finish()]);
            dcaDemosaicTime += (performance.now() - tDemosaicStart);
        } else {
            // Full path: demosaic to RGBA (for cropping and stacking)
            const demosaicBindGroup = createBindGroup(device, demosaicPipeline, [
                analyzeBuffers.paramsBuffer, currentInputBuffer, analyzeBuffers.rgbaBuffer
            ]);
            const encoder = device.createCommandEncoder();
            addComputePass(encoder, demosaicPipeline, demosaicBindGroup, imageWorkgroups(srcWidth, srcHeight, batchSize));
            logGpuSubmit('detectCropAnalyze:demosaic');
            queue.submit([encoder.finish()]);
            dcaDemosaicTime += (performance.now() - tDemosaicStart);
        }
    } else {
        // Input is RGBA (4 bytes/pixel), 8-bit mono (1 byte/pixel), or 16-bit mono (Uint16Array)
        // Note: 16-bit mono is scaled to 8-bit — GPU shaders only support packed u32 for non-Bayer input.
        const firstFrame = frames[0];
        const isMono16 = firstFrame.data instanceof Uint16Array;
        let firstSrc;
        if (!isMono16) {
            firstSrc = firstFrame.data instanceof Uint8Array || firstFrame.data instanceof Uint8ClampedArray
                ? firstFrame.data
                : new Uint8Array(firstFrame.data.buffer || firstFrame.data);
        }
        const isMono8 = !isMono16 && firstSrc && firstSrc.length === srcPixelCount;
        const isMonoInput = isMono8 || isMono16;

        // For 16-bit mono, find max value for auto-stretch scaling
        let scale16 = 1;
        if (isMono16) {
            let maxVal = 0;
            for (let i = 0; i < batchSize; i++) {
                const src16 = frames[i].data;
                const step = Math.max(1, Math.floor(srcPixelCount / 5000));
                for (let j = 0; j < srcPixelCount; j += step) {
                    if (src16[j] > maxVal) maxVal = src16[j];
                }
            }
            scale16 = maxVal > 0 ? 255 / maxVal : 1;
        }

        for (let i = 0; i < batchSize; i++) {
            const frame = frames[i];
            const byteOffset = i * srcPixelCount * 4;

            if (isMono16) {
                const src16 = frame.data;
                const rgba = new Uint8Array(srcPixelCount * 4);
                for (let j = 0; j < srcPixelCount; j++) {
                    const v = Math.min(255, Math.round(src16[j] * scale16));
                    rgba[j * 4] = v;
                    rgba[j * 4 + 1] = v;
                    rgba[j * 4 + 2] = v;
                    rgba[j * 4 + 3] = 255;
                }
                queue.writeBuffer(analyzeBuffers.rgbaBuffer, byteOffset, rgba);
            } else if (isMono8) {
                let src = frame.data instanceof Uint8Array || frame.data instanceof Uint8ClampedArray
                    ? frame.data
                    : new Uint8Array(frame.data.buffer || frame.data);
                const rgba = new Uint8Array(srcPixelCount * 4);
                for (let j = 0; j < srcPixelCount; j++) {
                    const v = src[j];
                    rgba[j * 4] = v;
                    rgba[j * 4 + 1] = v;
                    rgba[j * 4 + 2] = v;
                    rgba[j * 4 + 3] = 255;
                }
                queue.writeBuffer(analyzeBuffers.rgbaBuffer, byteOffset, rgba);
            } else {
                let src = frame.data instanceof Uint8Array || frame.data instanceof Uint8ClampedArray
                    ? frame.data
                    : new Uint8Array(frame.data.buffer || frame.data);
                queue.writeBuffer(analyzeBuffers.rgbaBuffer, byteOffset, src);
            }
        }
        dcaUploadTime += (performance.now() - tUploadStart);
    }

    // ===== STEP 2a: Grayscale conversion =====
    const tBoundsStart = performance.now();
    // When grayOnly AND needsDemosaic: grayscale already computed by demosaic shader
    // Otherwise: need to compute grayscale from RGBA (includes mono input expanded to RGBA)
    queue.writeBuffer(analyzeBuffers.paramsBuffer, 0, new Uint32Array([srcWidth, srcHeight, batchSize, 0]));
    const reduceFull = reductionDispatch(numWorkgroupsFull, batchSize, maxWorkgroupsPerDimension());
    queue.writeBuffer(analyzeBuffers.reductionParamsBuffer, 0,
        new Uint32Array([srcWidth, srcHeight, batchSize, srcPixelCount, reduceFull.dispatchWidth]));

    let encoder = device.createCommandEncoder();

    // Run grayscale pass unless demosaic shader already computed it (grayOnly + needsDemosaic)
    const needsGrayscalePass = !grayOnly || !needsDemosaic;
    if (needsGrayscalePass) {
        // Use Float32 shader for 16-bit RGBA (4 floats per pixel), regular shader for 8-bit (packed u32)
        const grayPipeline = bitDepth === 16 ? grayscaleFloat32Pipeline : grayscalePipeline;
        const grayBindGroup = createBindGroup(device, grayPipeline, [
            analyzeBuffers.paramsBuffer, analyzeBuffers.rgbaBuffer, analyzeBuffers.grayBuffer
        ]);
        addComputePass(encoder, grayPipeline, grayBindGroup, imageWorkgroups(srcWidth, srcHeight, batchSize));
    }

    // ===== STEP 2b: Gaussian blur for noise reduction (matches CPU GaussianBlur) =====
    const tBlurStart = performance.now();
    const blurBindGroup = createBindGroup(device, blurPipeline, [
        analyzeBuffers.paramsBuffer, analyzeBuffers.grayBuffer, analyzeBuffers.blurredGrayBuffer
    ]);
    addComputePass(encoder, blurPipeline, blurBindGroup, imageWorkgroups(srcWidth, srcHeight, batchSize));
    dcaBlurTime += (performance.now() - tBlurStart);

    // ===== STEP 2c: Bounds detection on blurred grayscale =====
    const boundsParamsData = new ArrayBuffer(16);
    new Uint32Array(boundsParamsData, 0, 3).set([srcWidth, srcHeight, batchSize]);
    new Float32Array(boundsParamsData, 12, 1).set([threshold]);
    queue.writeBuffer(analyzeBuffers.boundsParamsBuffer, 0, boundsParamsData);

    const boundsBindGroup = createBindGroup(device, boundsPipeline, [
        analyzeBuffers.boundsParamsBuffer, analyzeBuffers.blurredGrayBuffer, analyzeBuffers.boundsBuffer
    ]);
    const boundsReductionBindGroup = createBindGroup(device, boundsReductionPipeline, [
        analyzeBuffers.reductionParamsBuffer, analyzeBuffers.boundsBuffer, analyzeBuffers.boundsReductionBuffer
    ]);

    addComputePass(encoder, boundsPipeline, boundsBindGroup, imageWorkgroups(srcWidth, srcHeight, batchSize));
    addComputePass(encoder, boundsReductionPipeline, boundsReductionBindGroup, reduceFull.dispatch);

    // ===== STEP 3: Compute centroids on GPU (no CPU sync) =====
    queue.writeBuffer(cropBuffers.centroidParamsBuffer, 0, new Uint32Array([srcWidth, srcHeight, batchSize, numWorkgroupsFull]));

    const centroidBindGroup = createBindGroup(device, centroidPipeline, [
        cropBuffers.centroidParamsBuffer, analyzeBuffers.boundsReductionBuffer,
        cropBuffers.centersBuffer, cropBuffers.boundsOutputBuffer
    ]);
    addComputePass(encoder, centroidPipeline, centroidBindGroup, [Math.ceil(batchSize / 64), 1, 1]);

    logGpuSubmit('detectCropAnalyze:centroid');
    queue.submit([encoder.finish()]);
    dcaBoundsTime += (performance.now() - tBoundsStart);

    // ===== STEP 4: Crop from demosaiced RGBA using GPU-computed centers =====
    const tCropStart = performance.now();
    // Skip crop when grayOnly - offset Tenengrad reads directly from full-frame grayscale
    if (!grayOnly) {
        // Slot 4 is bayerPattern in the shared demosaic layout rgbaCropShader mirrors;
        // batchSize lives in slot 5. See the note on rgbaCropShader.
        const cropParams = new Uint32Array([srcWidth, srcHeight, cropSize, cropSize, 0, batchSize, 0, 0]);
        queue.writeBuffer(cropBuffers.paramsBuffer, 0, cropParams);

        // Clear packed gray buffer before crop (atomicOr requires zeroed memory)
        const packedGraySize = Math.ceil(batchSize * cropPixelCount / 4) * 4;
        encoder = device.createCommandEncoder();
        encoder.clearBuffer(cropBuffers.packedGrayBuffer, 0, packedGraySize);

        // Crop from the already-demosaiced rgbaBuffer
        const rgbaCropBindGroup = createBindGroup(device, rgbaCropPipeline, [
            cropBuffers.paramsBuffer, analyzeBuffers.rgbaBuffer, cropBuffers.centersBuffer,
            cropBuffers.croppedRgbaBuffer, cropBuffers.packedGrayBuffer
        ]);
        addComputePass(encoder, rgbaCropPipeline, rgbaCropBindGroup, imageWorkgroups(cropSize, cropSize, batchSize));
        logGpuSubmit('detectCropAnalyze:crop');
        queue.submit([encoder.finish()]);
        dcaCropTime += (performance.now() - tCropStart);
    }

    // ===== STEP 5: Sharpness calculation =====
    const tSharpnessStart = performance.now();
    // grayOnly: offset Tenengrad reads directly from full-frame grayscale with per-frame centers
    // !grayOnly: grayscale from cropped RGBA + tenengrad on cropped
    const reduceCrop = reductionDispatch(numWorkgroupsCrop, batchSize, maxWorkgroupsPerDimension());
    queue.writeBuffer(cropBuffers.reductionParamsBuffer, 0,
        new Uint32Array([cropSize, cropSize, batchSize, cropPixelCount, reduceCrop.dispatchWidth]));

    encoder = device.createCommandEncoder();

    if (grayOnly) {
        // Offset Tenengrad: reads from full-frame grayscale with per-frame center offsets
        queue.writeBuffer(cropBuffers.paramsBuffer, 0, new Uint32Array([srcWidth, srcHeight, cropSize, batchSize]));
        const offsetSharpnessBindGroup = createBindGroup(device, offsetTenengradPipeline, [
            cropBuffers.paramsBuffer, analyzeBuffers.grayBuffer, cropBuffers.centersBuffer,
            cropBuffers.tenengradBuffer
        ]);
        addComputePass(encoder, offsetTenengradPipeline, offsetSharpnessBindGroup, imageWorkgroups(cropSize, cropSize, batchSize));
    } else {
        // Standard path: grayscale from cropped RGBA + tenengrad on cropped
        // Use Float32 shader for 16-bit RGBA (4 floats per pixel), regular shader for 8-bit (packed u32)
        const cropGrayPipeline = bitDepth === 16 ? grayscaleFloat32Pipeline : grayscalePipeline;
        queue.writeBuffer(cropBuffers.grayParamsBuffer, 0, new Uint32Array([cropSize, cropSize, batchSize, 0]));
        const cropGrayBindGroup = createBindGroup(device, cropGrayPipeline, [
            cropBuffers.grayParamsBuffer, cropBuffers.croppedRgbaBuffer, cropBuffers.grayBuffer
        ]);
        const sharpnessBindGroup = createBindGroup(device, tenengradPipeline, [
            cropBuffers.grayParamsBuffer, cropBuffers.grayBuffer, cropBuffers.tenengradBuffer
        ]);
        addComputePass(encoder, cropGrayPipeline, cropGrayBindGroup, imageWorkgroups(cropSize, cropSize, batchSize));
        addComputePass(encoder, tenengradPipeline, sharpnessBindGroup, imageWorkgroups(cropSize, cropSize, batchSize));
    }

    // Reduction is the same for both paths (reads from tenengradBuffer)
    const reductionBindGroup = createBindGroup(device, reductionPipeline, [
        cropBuffers.reductionParamsBuffer, cropBuffers.tenengradBuffer, cropBuffers.reductionBuffer
    ]);
    addComputePass(encoder, reductionPipeline, reductionBindGroup, reduceCrop.dispatch);

    // Final sharpness reduction: sum all workgroup partials into 1 float per frame
    // This reduces readback from ~1.1MB to a few hundred bytes per batch
    queue.writeBuffer(cropBuffers.sharpnessFinalParamsBuffer, 0, new Uint32Array([numWorkgroupsCrop, batchSize, cropPixelCount, 0]));
    const sharpnessFinalBindGroup = createBindGroup(device, sharpnessFinalPipeline, [
        cropBuffers.sharpnessFinalParamsBuffer, cropBuffers.reductionBuffer, cropBuffers.sharpnessFinalBuffer
    ]);
    addComputePass(encoder, sharpnessFinalPipeline, sharpnessFinalBindGroup, [Math.ceil(batchSize / 64), 1, 1]);

    // Select readback buffers based on generation (N-buffering for concurrent batches)
    const bufferGen = cachedCropConfig?.bufferGen || 0;
    const bufferIdx = bufferGen % MAX_CONCURRENT_BATCHES;
    const sharpnessReadbackBuf = cropBuffers.sharpnessFinalReadbacks[bufferIdx];
    const croppedReadbackBuf = cropBuffers.croppedReadbackBuffers[bufferIdx];
    const boundsReadbackBuf = cropBuffers.boundsOutputReadbacks[bufferIdx];
    const grayReadbackBuf = cropBuffers.grayReadbacks[bufferIdx];

    // Copy results for readback (sharpnessFinal is a few hundred bytes vs 1.1MB for partial sums)
    encoder.copyBufferToBuffer(cropBuffers.sharpnessFinalBuffer, 0, sharpnessReadbackBuf, 0, batchSize * 4);
    encoder.copyBufferToBuffer(cropBuffers.boundsOutputBuffer, 0, boundsReadbackBuf, 0, batchSize * 16);
    // Copy cropped RGBA and grayscale only when not in grayOnly mode (saves significant bandwidth)
    if (!grayOnly) {
        const croppedRgbaBytesPerPixel = bitDepth === 16 ? 16 : 4;
        const grayCopySize = batchSize * cropPixelCount * 4;  // Float32 grayscale
        encoder.copyBufferToBuffer(cropBuffers.croppedRgbaBuffer, 0, croppedReadbackBuf, 0, batchSize * cropPixelCount * croppedRgbaBytesPerPixel);
        encoder.copyBufferToBuffer(cropBuffers.grayBuffer, 0, grayReadbackBuf, 0, grayCopySize);
    }
    logGpuSubmit('detectCropAnalyze:sharpness+readback');
    queue.submit([encoder.finish()]);
    dcaSharpnessTime += (performance.now() - tSharpnessStart);
    const tAfterSubmit = performance.now();
    dcaPrepTime += (tAfterSubmit - t0);

    // Rotate buffers for next batch
    rotateCropBuffers();

    // ===== STEP 6: Read back results (including bounds from GPU centroid shader) =====
    // Skip cropped RGBA and grayscale readback in grayOnly mode (saves significant bandwidth)
    const mapPromises = [
        safeMapAsync(sharpnessReadbackBuf, GPUMapMode.READ),
        safeMapAsync(boundsReadbackBuf, GPUMapMode.READ)
    ];
    if (!grayOnly) {
        mapPromises.push(safeMapAsync(croppedReadbackBuf, GPUMapMode.READ));
        mapPromises.push(safeMapAsync(grayReadbackBuf, GPUMapMode.READ));
    }

    // Only the buffers this call actually mapped may be unmapped below: crop
    // buffers are N-buffered across concurrent batches, so touching one we did
    // not map would break the batch that owns it.
    const mappedReadbacks = [sharpnessReadbackBuf, boundsReadbackBuf];
    if (!grayOnly) mappedReadbacks.push(croppedReadbackBuf, grayReadbackBuf);

    let sharpnessData, boundsData;
    // Cropped RGBA and grayscale readback only when not in grayOnly mode
    let croppedData = null;
    let grayData = null;
    // Declared out here: the timing summary at the end of this function reads it.
    let tAfterMapAsync;

    // The try opens BEFORE the pipelining block, not after. mapPromises are
    // already in flight at this point, so anything that throws in between
    // (prepareBayerData, queue.writeBuffer) would otherwise leave those maps
    // unawaited: unhandled rejections plus buffers left mapped in the cache.
    try {
        // ===== PIPELINING: Prepare next batch while waiting for GPU =====
        // While GPU processes current batch, prepare and upload next batch to next buffer
        if (nextBatchFrames && nextBatchFrames.length > 0 && needsDemosaic) {
            const nextSrcPixelCount = srcWidth * srcHeight;  // Same dimensions
            const nextPrepared = prepareBayerData(nextBatchFrames, nextSrcPixelCount, false, srcWidth);

            // Upload to the next buffer in rotation
            const nextBufferIndex = (pipelinedUpload.bufferIndex + 1) % MAX_CONCURRENT_BATCHES;
            const nextInputBuffer = analyzeBuffers.inputBuffers[nextBufferIndex];

            queue.writeBuffer(nextInputBuffer, 0, nextPrepared.data);

            // Mark as ready for next batch
            pipelinedUpload.ready = true;
            pipelinedUpload.bufferIndex = nextBufferIndex;
            pipelinedUpload.scale = nextPrepared.scale;
            pipelinedUpload.batchSize = nextBatchFrames.length;
        }

        await Promise.all(mapPromises);
        tAfterMapAsync = performance.now();
        dcaMapAsyncTime += (tAfterMapAsync - tAfterSubmit);

        // Read final sharpness values (1 float per frame: tenengrad)
        sharpnessData = new Float32Array(sharpnessReadbackBuf.getMappedRange().slice(0));
        // Read bounds computed by GPU centroid shader
        boundsData = new Uint32Array(boundsReadbackBuf.getMappedRange().slice(0));

        if (!grayOnly) {
            // Cropped RGBA type depends on bit depth:
            // - 8-bit: Uint8Array (packed RGBA)
            // - 16-bit: Float32Array (4 floats/pixel, 0-1 range)
            const croppedRawBuffer = croppedReadbackBuf.getMappedRange().slice(0);
            croppedData = bitDepth === 16 ? new Float32Array(croppedRawBuffer) : new Uint8Array(croppedRawBuffer);
            // Grayscale is always Float32
            grayData = new Float32Array(grayReadbackBuf.getMappedRange().slice(0));
        }
    } finally {
        unmapAll(mappedReadbacks);
    }

    // Build bounds and centers arrays from GPU output
    // Check for cut-off frames (object touching edge) - matches CPU behavior
    const edgeMargin = Math.max(srcWidth, srcHeight) * 0.01;
    const bounds = [];
    const centers = [];
    for (let i = 0; i < batchSize; i++) {
        const minX = boundsData[i * 4];
        const minY = boundsData[i * 4 + 1];
        const maxX = boundsData[i * 4 + 2];
        const maxY = boundsData[i * 4 + 3];

        // DEBUG: Log bounds for first frame
        if (i === 0) {
            const centroidX = (minX + maxX) / 2;
            const centroidY = (minY + maxY) / 2;
            console.log(`[GPU] detectCropAnalyzeBatch bounds[0]: minX=${minX}, minY=${minY}, maxX=${maxX}, maxY=${maxY}, centroid=(${centroidX}, ${centroidY}), srcSize=${srcWidth}x${srcHeight}`);
        }

        if (maxX > minX && maxY > minY) {
            // Check if object is cut off at the edges (1% margin like CPU)
            const isCutOff = minX < edgeMargin || minY < edgeMargin ||
                             maxX > srcWidth - edgeMargin || maxY > srcHeight - edgeMargin;

            if (isCutOff) {
                // Object is cut off - mark as invalid
                console.log(`[GPU] Frame ${i} CUT-OFF: bounds (${minX},${minY})-(${maxX},${maxY}), frame ${srcWidth}x${srcHeight}`);
                centers.push(null);
                bounds.push({ cutOff: true });
            } else {
                const centroidX = (minX + maxX) / 2;
                const centroidY = (minY + maxY) / 2;
                const bboxWidth = maxX - minX;
                const bboxHeight = maxY - minY;
                const circularity = Math.min(bboxWidth, bboxHeight) / Math.max(bboxWidth, bboxHeight);
                centers.push({ x: centroidX, y: centroidY });
                bounds.push({
                    x: minX, y: minY,
                    width: bboxWidth, height: bboxHeight,
                    centroidX, centroidY,
                    size: Math.max(bboxWidth, bboxHeight),
                    circularity
                });
            }
        } else {
            centers.push(null);
            bounds.push(null);
        }
    }

    // Summary of bounds detection
    const cutOffCount = bounds.filter(b => b?.cutOff).length;
    const nullCount = bounds.filter(b => b === null).length;
    const validCount = bounds.filter(b => b && !b.cutOff).length;
    if (cutOffCount > 0 || nullCount > 0) {
        console.log(`[GPU] Bounds summary: ${validCount} valid, ${cutOffCount} cut-off, ${nullCount} no-detection (out of ${batchSize})`);
    }

    // Build results
    const results = [];
    for (let i = 0; i < batchSize; i++) {
        // Read final sharpness from GPU (already scaled and averaged by sharpnessFinalShader)
        const sharpness = sharpnessData[i];

        const result = {
            sharpness,
            circularity: bounds[i]?.circularity || 0,
            index: frames[i].index,
            bounds: bounds[i],
            centerX: centers[i]?.x,
            centerY: centers[i]?.y,
            width: cropSize,
            height: cropSize,
            cutOff: bounds[i]?.cutOff || false
        };

        // Extract cropped RGBA and grayscale only when not in grayOnly mode
        if (!grayOnly && croppedData) {
            // Return buffer in appropriate format for stacking
            // - 8-bit: uint8Buffer (packed RGBA) - stacker converts to Float32 on GPU
            // - 16-bit: float32Buffer (4 floats/pixel) - preserves precision
            const elementsPerPixel = 4;  // 4 floats or 4 bytes
            const frameRgba = croppedData.slice(i * cropPixelCount * elementsPerPixel, (i + 1) * cropPixelCount * elementsPerPixel);

            if (bitDepth === 16) {
                result.float32Buffer = frameRgba.buffer.slice(frameRgba.byteOffset, frameRgba.byteOffset + frameRgba.byteLength);
            } else {
                result.uint8Buffer = frameRgba.buffer.slice(frameRgba.byteOffset, frameRgba.byteOffset + frameRgba.byteLength);
            }

            // Also extract grayscale for side-by-side preview
            if (grayData) {
                const frameGray = grayData.slice(i * cropPixelCount, (i + 1) * cropPixelCount);
                result.grayBuffer = frameGray.buffer.slice(frameGray.byteOffset, frameGray.byteOffset + frameGray.byteLength);
            }
        }

        results.push(result);
    }

    // Timing stats
    const tEnd = performance.now();
    dcaResultBuildTime += (tEnd - tAfterMapAsync);
    dcaBatchCount++;

    // Log every 10 batches
    if (dcaBatchCount % 10 === 0) {
        console.log(`[GPU Timing] ${dcaBatchCount} batches: upload=${(dcaUploadTime/dcaBatchCount).toFixed(1)}ms, demosaic=${(dcaDemosaicTime/dcaBatchCount).toFixed(1)}ms, blur=${(dcaBlurTime/dcaBatchCount).toFixed(1)}ms, bounds=${(dcaBoundsTime/dcaBatchCount).toFixed(1)}ms, crop=${(dcaCropTime/dcaBatchCount).toFixed(1)}ms, sharpness=${(dcaSharpnessTime/dcaBatchCount).toFixed(1)}ms, mapAsync=${(dcaMapAsyncTime/dcaBatchCount).toFixed(1)}ms`);
    }

    return results;

    } finally {
        releaseBatchSlot();  // Allow next batch to proceed (even on error)
    }
}

// ============================================================
// THUMBNAIL GENERATION (for Bayer pattern selection)
// ============================================================

/**
 * Generate thumbnails for all Bayer patterns from a single raw frame
 * Used by ColorProfileSelector to show demosaic options without loading OpenCV
 */
// Percentile stretch bounds over a strided buffer.
//
// Percentiles rather than min/max so one hot or dead pixel cannot flatten the
// whole stretch, and a guard for the degenerate case: when everything really
// is one value, return an identity rather than a scale that maps it to black.
// The old code did `range = max - min || 1` and then `(v - min) * 255`, which
// turns a uniform image into a pure black one.
// Black point PER CHANNEL, gain SHARED.
//
// A single black point pooled over all three channels cannot remove a colour
// cast from the background, and raw Bayer always has one: with no white
// balance green runs about 2x red, so the pooled low percentile lands in the
// red tail, the green background stays well above it, and the thumbnail shows
// a visibly green sky. Subtracting each channel's own floor puts the
// background at zero in all three.
//
// The GAIN stays shared on purpose. Per-channel gain would be a grey-world
// normalisation, which neutralises the subject too — and a red/blue swap from
// the wrong Bayer pattern would come out looking almost right, defeating the
// one thing this picker exists to show. Shared gain keeps the subject's hue
// while the background goes neutral.
const STRETCH_BLACK_PERCENTILE = 0.05;   // see note below
const STRETCH_WHITE_PERCENTILE = 0.001;  // from the top; absorbs hot pixels

function stretchRange(data, count, stride, lo, hi, channels = 1) {
    const BINS = 4096;
    const span = hi - lo;
    const identity = { lo: new Float32Array(channels).fill(lo), scale: 1 / (span || 1) };
    if (!(span > 0) || count < 1) return identity;

    // One histogram per channel rather than one pooled across them.
    const hists = [];
    for (let c = 0; c < channels; c++) hists.push(new Uint32Array(BINS));
    const step = Math.max(1, Math.floor(count / 200000));   // cap the scan
    let n = 0;
    for (let i = 0; i < count; i += step) {
        for (let c = 0; c < channels; c++) {
            const v = data[i * stride + c];
            let b = Math.floor(((v - lo) / span) * (BINS - 1));
            if (b < 0) b = 0; else if (b >= BINS) b = BINS - 1;
            hists[c][b]++;
        }
        n++;
    }
    if (!n) return identity;

    const pick = (hist, frac, fromTop) => {
        let acc = 0;
        const target = n * frac;
        if (fromTop) {
            for (let b = BINS - 1; b >= 0; b--) { acc += hist[b]; if (acc >= target) return lo + span * (b / (BINS - 1)); }
            return hi;
        }
        for (let b = 0; b < BINS; b++) { acc += hist[b]; if (acc >= target) return lo + span * (b / (BINS - 1)); }
        return lo;
    };

    // The black percentile is deliberately well above zero. At 0.1% it sat
    // essentially on the floor of the histogram, so a background only a little
    // above the true black survived the subtraction and was then amplified by
    // the gain — the "dark pixels are too visible" look. On an astro frame the
    // background is the bulk of the pixels, so clipping the darkest few percent
    // costs nothing and puts the sky at zero.
    const blacks = new Float32Array(channels);
    let widest = 0;
    for (let c = 0; c < channels; c++) {
        blacks[c] = pick(hists[c], STRETCH_BLACK_PERCENTILE, false);
        const white = pick(hists[c], STRETCH_WHITE_PERCENTILE, true);
        if (white - blacks[c] > widest) widest = white - blacks[c];
    }
    // Nothing to stretch: leave the data where it is instead of flattening it.
    if (!(widest > 0)) return identity;
    return { lo: blacks, scale: 1 / widest };
}

async function generateBayerThumbnails(rawData, srcWidth, srcHeight, pixelDepth, thumbWidth, thumbHeight, fullPrecisionStretch = false) {
    if (!device || !queue) {
        throw new Error('WebGPU not initialized or device lost');
    }
    const patterns = [
        { id: 'COLOR_BayerBG2RGB', pattern: 0 },  // Industry RGGB (OpenCV BG)
        { id: 'COLOR_BayerRG2RGB', pattern: 1 },  // Industry BGGR (OpenCV RG)
        { id: 'COLOR_BayerGB2RGB', pattern: 2 },  // Industry GRBG (OpenCV GB)
        { id: 'COLOR_BayerGR2RGB', pattern: 3 },  // Industry GBRG (OpenCV GR)
        { id: 'MONO', pattern: -1 }
    ];

    const pixelCount = srcWidth * srcHeight;

    // 16-bit goes through prepareBayerData, the same preparation every working
    // demosaic in this worker uses. It packs identically AND measures the data
    // to produce a stretch scale for the shader. Hand-rolled packing here with
    // a hardcoded scale of 1.0 was why a dim 16-bit RAW demosaiced to nothing
    // while the analyze path handled the same file: that path was quietly
    // applying up to 2x, this one applied none.
    let inputData;
    let bayerScale = 1.0;
    if (pixelDepth > 8) {
        const prepared = prepareBayerData([{ data: new Uint16Array(rawData) }], pixelCount, false, srcWidth);
        inputData = prepared.data;
        bayerScale = prepared.scale;
    } else {
        // 8-bit: scale to 16-bit range. Left as it was; the 8-bit picker works.
        const u32Count = Math.ceil(pixelCount / 2);
        inputData = new Uint32Array(u32Count);
        const u16View = new Uint16Array(inputData.buffer);
        const src = new Uint8Array(rawData);
        for (let i = 0; i < pixelCount; i++) {
            u16View[i] = src[i] << 8;
        }
    }

    // Create GPU buffers
    // Note: Demosaic outputs Float32 RGBA (16 bytes/pixel) when bitDepth=16
    // We use bitDepth=16 for input reading, so output is Float32
    const outputBytesPerPixel = 16;  // Float32 RGBA

    // Size from the packed array itself. Reading a u32Count variable here was
    // a ReferenceError: the only declaration left is block-scoped inside the
    // 8-bit branch above, so this threw on EVERY call, 8- and 16-bit alike,
    // before a single GPU command was recorded. ColorProfileSelector caught it
    // and silently fell back to its CPU thumbnails, which is why the GPU
    // picker appeared to do nothing.
    const inputBuffer = storageBuffer(device, inputData.length * 4, { copyDst: true });
    queue.writeBuffer(inputBuffer, 0, inputData);

    const outputBuffer = storageBuffer(device, pixelCount * outputBytesPerPixel, { copySrc: true });  // Float32 RGBA output
    const readbackBuf = readbackBuffer(device, pixelCount * outputBytesPerPixel);
    const paramsBuffer = uniformBuffer(device, 32);  // 8 u32 values for demosaic params

    const results = [];

    for (const { id, pattern } of patterns) {
        let fullRgba;

        if (pattern === -1) {
            // Mono: convert raw to grayscale RGBA directly
            fullRgba = new Uint8ClampedArray(pixelCount * 4);
            const src = pixelDepth > 8 ? new Uint16Array(rawData) : new Uint8Array(rawData);
            // Stretch from the full-precision source, not after quantising. See
            // the note on stretchRange below.
            const full = pixelDepth > 8 ? 65535 : 255;
            const srcRange = fullPrecisionStretch
                ? stretchRange(src, src.length, 1, 0, full)
                : { lo: [0], scale: 1 / full };
            const monoBlack = srcRange.lo[0];
            for (let i = 0; i < pixelCount; i++) {
                const v = Math.min(255, Math.max(0, Math.round((src[i] - monoBlack) * srcRange.scale * 255)));
                fullRgba[i * 4] = v;
                fullRgba[i * 4 + 1] = v;
                fullRgba[i * 4 + 2] = v;
                fullRgba[i * 4 + 3] = 255;
            }
        } else {
            // Demosaic with GPU (use bilinear for thumbnails for speed)
            // bitDepth=16 since 8-bit data was already scaled to 16-bit range above, scale=1.0
            const paramsData = new ArrayBuffer(32);
            new Uint32Array(paramsData).set([srcWidth, srcHeight, 1, pattern, 0, 16, 0, 0]);
            new Float32Array(paramsData)[6] = bayerScale;  // same scale the analyze path uses
            queue.writeBuffer(paramsBuffer, 0, paramsData);

            const bindGroup = createBindGroup(device, demosaicPipeline, [paramsBuffer, inputBuffer, outputBuffer]);
            const encoder = device.createCommandEncoder();
            addComputePass(encoder, demosaicPipeline, bindGroup, imageWorkgroups(srcWidth, srcHeight, 1));
            encoder.copyBufferToBuffer(outputBuffer, 0, readbackBuf, 0, pixelCount * outputBytesPerPixel);
            logGpuSubmit('singleFrame:demosaic');
            queue.submit([encoder.finish()]);

            let float32Data;
            try {
                await safeMapAsync(readbackBuf, GPUMapMode.READ);
                // Demosaic outputs Float32 RGBA (4 floats per pixel, values 0-1)
                // Convert to Uint8 for thumbnail display
                float32Data = new Float32Array(readbackBuf.getMappedRange().slice(0));
            } finally {
                unmapAll([readbackBuf]);
            }

            // Stretch from the float32 data, THEN quantise. The other way
            // round destroys the information the stretch needs: a linear RAW
            // can sit at 3% of full scale, where one 8-bit step spans 257 raw
            // levels, so a patch of sky collapses to a single value before the
            // stretch ever sees it. The stretch then maps that one value to
            // zero and every thumbnail renders pure black, which is exactly
            // what a Panasonic RW2 of the moon produced: 67,500 samples, all 0.
            const fRange = fullPrecisionStretch
                ? stretchRange(float32Data, pixelCount, 4, 0, 1, 3)
                : { lo: [0, 0, 0], scale: 1 };
            // Per-channel black: this is what puts a green sky at neutral
            // black instead of leaving it visibly green.
            const [blackR, blackG, blackB] = fRange.lo;
            fullRgba = new Uint8ClampedArray(pixelCount * 4);
            for (let i = 0; i < pixelCount; i++) {
                const srcIdx = i * 4;
                const dstIdx = i * 4;
                fullRgba[dstIdx] = Math.min(255, Math.max(0, Math.round((float32Data[srcIdx] - blackR) * fRange.scale * 255)));
                fullRgba[dstIdx + 1] = Math.min(255, Math.max(0, Math.round((float32Data[srcIdx + 1] - blackG) * fRange.scale * 255)));
                fullRgba[dstIdx + 2] = Math.min(255, Math.max(0, Math.round((float32Data[srcIdx + 2] - blackB) * fRange.scale * 255)));
                fullRgba[dstIdx + 3] = 255;
            }
        }

        // With fullPrecisionStretch the data was already stretched above, at
        // full precision, so this becomes an identity. Without it, fall back to
        // the original quantise-then-stretch so callers that depend on the old
        // behaviour (the comparison-video frames) are untouched.
        let minVal = 0, scale = 1;
        if (!fullPrecisionStretch) {
            let lo = 255, hi = 0;
            for (let i = 0; i < pixelCount; i++) {
                const idx = i * 4;
                const lum = (fullRgba[idx] + fullRgba[idx + 1] + fullRgba[idx + 2]) / 3;
                if (lum < lo) lo = lum;
                if (lum > hi) hi = lum;
            }
            minVal = lo;
            scale = 255 / ((hi - lo) || 1);
        }

        // Resize to thumbnail by averaging each output pixel's whole source
        // footprint.
        //
        // This used to be a bilinear sample, which is fine when the source is
        // a 640x480 SER and each output pixel covers ~4x4. On a 5784x4344
        // camera RAW each output pixel covers 38x38, and bilinear reads 2x2 of
        // those 1444 samples: it throws away 99.7% of the frame and renders
        // the shot noise of whichever pixels it happened to land on. Averaging
        // costs one pass over the frame and is what a downscale is supposed to
        // do.
        const thumbRgba = new Uint8ClampedArray(thumbWidth * thumbHeight * 4);
        for (let ty = 0; ty < thumbHeight; ty++) {
            const y0 = Math.floor((ty * srcHeight) / thumbHeight);
            const y1 = Math.max(y0 + 1, Math.floor(((ty + 1) * srcHeight) / thumbHeight));
            for (let tx = 0; tx < thumbWidth; tx++) {
                const x0 = Math.floor((tx * srcWidth) / thumbWidth);
                const x1 = Math.max(x0 + 1, Math.floor(((tx + 1) * srcWidth) / thumbWidth));
                let r = 0, g = 0, b = 0, n = 0;
                for (let y = y0; y < y1; y++) {
                    let i = (y * srcWidth + x0) * 4;
                    for (let x = x0; x < x1; x++, i += 4) {
                        r += fullRgba[i]; g += fullRgba[i + 1]; b += fullRgba[i + 2]; n++;
                    }
                }
                const tidx = (ty * thumbWidth + tx) * 4;
                thumbRgba[tidx] = Math.min(255, Math.max(0, Math.round((r / n - minVal) * scale)));
                thumbRgba[tidx + 1] = Math.min(255, Math.max(0, Math.round((g / n - minVal) * scale)));
                thumbRgba[tidx + 2] = Math.min(255, Math.max(0, Math.round((b / n - minVal) * scale)));
                thumbRgba[tidx + 3] = 255;
            }
        }

        results.push({ id, rgba: thumbRgba.buffer });
    }

    // Cleanup
    inputBuffer.destroy();
    outputBuffer.destroy();
    readbackBuf.destroy();
    paramsBuffer.destroy();

    return results;
}

// Demosaic a single frame and scale to target size (for comparison video pre-crop frames)
// Reuses the thumbnail scaling logic from generateBayerThumbnails
async function demosaicAndScale(rawData, srcWidth, srcHeight, targetWidth, targetHeight, bayerPattern) {
    // Call generateBayerThumbnails with just the one pattern we need
    const results = await generateBayerThumbnails(
        rawData, srcWidth, srcHeight,
        rawData.byteLength / (srcWidth * srcHeight) > 1 ? 16 : 8,  // pixelDepth
        targetWidth, targetHeight
    );

    // Find the result for our pattern (indices: 0=RGGB, 1=BGGR, 2=GRBG, 3=GBRG)
    const patternIds = ['COLOR_BayerBG2RGB', 'COLOR_BayerRG2RGB', 'COLOR_BayerGB2RGB', 'COLOR_BayerGR2RGB', 'MONO'];
    const patternId = bayerPattern < 0 ? 'MONO' : patternIds[bayerPattern] || patternIds[0];
    const result = results.find(r => r.id === patternId);

    return result ? result.rgba : results[0].rgba;
}

// ============================================================
// MESSAGE HANDLING
// ============================================================

self.addEventListener('message', async (e) => {
    const { type } = e.data;

    if (type === 'init') {
        try {
            await init();
            self.postMessage({ type: 'ready' });
        } catch (err) {
            self.postMessage({ type: 'init-error', error: err.message });
        }
        return;
    }

    if (type === 'print-gpu-timing') {
        printGpuTimingSummary();
        self.postMessage({ type: 'gpu-timing-printed' });
        return;
    }

    if (type === 'set-gpu-timing') {
        gpuTimingEnabled = e.data.enabled;
        console.log(`[GPU] Timing ${gpuTimingEnabled ? 'enabled' : 'disabled'}`);
        return;
    }

    if (type === 'get-max-batch-size') {
        const { width, height, bitDepth = 8 } = e.data;
        // Two failure modes to bound against:
        //  1. Per-buffer WebGPU limits — a single storage buffer must fit in both
        //     maxBufferSize (physical alloc cap, 2–4 GB desktop) and
        //     maxStorageBufferBindingSize (per-binding cap, 256 MB on Android).
        //     Divide by the LARGEST per-frame buffer (moments, 24 B/px).
        //  2. Total memory pressure — 16-bit sources use much more total memory
        //     than 8-bit (rgbaBuffer 16 B/px vs 4 B/px), and OOM happens silently
        //     with an invalid buffer. Divide sumPerFrame by maxBufferSize as a
        //     rough proxy for total GPU memory budget.
        // Take min of both to satisfy each constraint. See EISE-M2 / EISE-MT / EISE-NJ.
        //
        // maxBatch is floored to 1 so caller chunking loops (start += maxBatch)
        // don't infinite-loop. When even a single frame can't fit, the returned
        // maxBatch is still 1 but `deviceCanFit` is false; callers should use
        // assertDeviceCanFitFrame() to bail before dispatching analyze work.
        // Without that guard, analyzeBatch would throw an unhelpful buffer-size
        // error at allocation time.
        const largestPerFrame = calcLargestPerFrameBufferBytes(width, height, bitDepth);
        const perFrameBytes = calcPerFrameBufferBytes(width, height, bitDepth);
        const maxBufferSize = device ? device.limits.maxBufferSize : (256 * 1024 * 1024);
        const maxBindingSize = device ? device.limits.maxStorageBufferBindingSize : (128 * 1024 * 1024);
        const effectiveLimit = Math.min(maxBufferSize, maxBindingSize);
        const batchByBinding = Math.floor(effectiveLimit / (largestPerFrame * 1.2));
        const totalBudget = analyzeMemoryBudgetBytes(maxBufferSize);
        const batchByTotal = Math.floor(totalBudget / (perFrameBytes * 1.2));
        const rawBatch = Math.min(batchByBinding, batchByTotal);
        const deviceCanFit = rawBatch >= 1;
        const maxBatch = Math.max(1, rawBatch);
        // What the ANALYSIS passes will actually do, which is the question the
        // caller's "should I refuse this file" gate needs answered. They run at
        // the auto-chosen factor, so a frame that cannot be analysed at full
        // resolution is usually still perfectly analysable — refusing it on the
        // full-resolution number is what produced the "too large for this
        // mobile GPU" dead end. maxBatch itself stays on the conservative
        // full-resolution figure: a smaller batch is always safe.
        const analyzeFactor = chooseAnalyzeFactor(width, height, bitDepth, effectiveLimit, 1);
        const analyzeLargest = calcLargestPerFrameBufferBytes(
            Math.ceil(width / analyzeFactor), Math.ceil(height / analyzeFactor), bitDepth);
        const deviceCanFitAnalysis = analyzeLargest * 1.2 <= effectiveLimit;
        self.postMessage({ type: 'max-batch-size', maxBatch, deviceCanFit, perFrameBytes, maxBufferSize, maxBindingSize, largestPerFrame, analyzeFactor, deviceCanFitAnalysis,
            // Reported so the chosen batch size can be explained after the
            // fact. Without totalBudget and deviceMemoryGb there is no way to
            // tell a machine that was held back by analyzeMemoryBudgetBytes
            // from one that simply has small limits — which is the difference
            // between the 256MB/GB heuristic working and it being dead weight.
            totalBudget,
            // null, not a stand-in. navigator.deviceMemory is Chromium-only:
            // Safari and Firefox never report it, so on those browsers the
            // budget heuristic below does nothing at all and the telemetry has
            // to say so rather than imply a reading was taken.
            deviceMemoryGb: (typeof navigator !== 'undefined' && navigator.deviceMemory) || null,
            // Whether the limits above came from a real device. With no device
            // the two fall back to WebGPU's spec floors (256/128MB), which are
            // plausible-looking numbers no hardware actually reported — exactly
            // the kind of value that gets averaged into a conclusion later.
            limitsSource: device ? 'device' : 'fallback',
            width, height, bitDepth });
        return;
    }

    if (type === 'analyze-batch') {
        if (!isReady) {
            self.postMessage({ type: 'analyze-error', error: 'Not initialized' });
            return;
        }

        const { frames, width, height, bayerPattern, threshold, requestId, metadataOnly, grayOnly = false, lowResCropDetect = false } = e.data;

        try {
            // Chunking + the validation scope both live inside here, so a
            // device loss halves the dispatch instead of failing the stack.
            const results = await analyzeBatchWithCeiling(
                frames, width, height, bayerPattern, threshold, metadataOnly, grayOnly, lowResCropDetect);
            // Transfer uint8Buffer or float32Buffer depending on mode (none in grayOnly mode)
            const transferables = results.map(r => r.uint8Buffer || r.float32Buffer).filter(b => b);
            self.postMessage({ type: 'analyze-result', requestId, results, analyzeFactor: lastAnalyzeFactor }, transferables);
        } catch (err) {
            console.error(`[GPU] analyze-batch error:`, err);
            // analyze-error is already routed to reportError in the composable — don't
            // double-report via the log listener.
            self.postMessage({ type: 'analyze-error', requestId, error: err.message });
        }
        return;
    }

    if (type === 'crop-analyze-batch') {
        if (!isReady) {
            self.postMessage({ type: 'crop-analyze-error', error: 'Not initialized', requestId: e.data.requestId });
            return;
        }

        const { frames, srcWidth, srcHeight, cropWidth, cropHeight, centers, bayerPattern, threshold, requestId, metadataOnly } = e.data;

        try {
            const results = await withGpuValidation('crop-analyze-batch', () =>
                withDeviceRecoveryRetry('crop-analyze-batch', () =>
                    cropAndAnalyzeBatch(frames, srcWidth, srcHeight, cropWidth, cropHeight, centers, bayerPattern, threshold, metadataOnly)));
            // Transfer uint8Buffer or float32Buffer depending on mode
            const transferables = results.map(r => r.uint8Buffer || r.float32Buffer).filter(b => b);
            self.postMessage({ type: 'crop-analyze-result', requestId, results }, transferables);
        } catch (err) {
            console.error(`[GPU] crop-analyze-batch error:`, err);
            self.postMessage({ type: 'crop-analyze-error', requestId, error: err.message });
        }
        return;
    }

    if (type === 'detect-crop-analyze-batch') {
        if (!isReady) {
            self.postMessage({ type: 'detect-crop-analyze-error', error: 'Not initialized', requestId: e.data.requestId });
            return;
        }

        const { frames, srcWidth, srcHeight, cropSize, bayerPattern, threshold, requestId, metadataOnly, grayOnly = false, nextBatchFrames = null } = e.data;

        try {
            const results = await withGpuValidation('detect-crop-analyze-batch', () =>
                withDeviceRecoveryRetry('detect-crop-analyze-batch', () =>
                    detectCropAnalyzeBatch(frames, srcWidth, srcHeight, cropSize, bayerPattern, threshold, metadataOnly, grayOnly, nextBatchFrames)));
            // Transfer uint8Buffer or float32Buffer depending on mode (none in grayOnly mode)
            const transferables = results.map(r => r.uint8Buffer || r.float32Buffer).filter(b => b);
            self.postMessage({ type: 'detect-crop-analyze-result', requestId, results }, transferables);
        } catch (err) {
            console.error(`[GPU] detect-crop-analyze-batch error:`, err);
            self.postMessage({ type: 'detect-crop-analyze-error', requestId, error: err.message });
        }
        return;
    }

    if (type === 'demosaic-thumbnails') {
        if (!isReady) {
            self.postMessage({ type: 'demosaic-thumbnails-error', error: 'Not initialized' });
            return;
        }

        const { rawData, width, height, pixelDepth, thumbWidth, thumbHeight } = e.data;

        try {
            // true: the picker exists to be judged by eye, so it needs the
            // stretch that survives dim linear data. demosaicAndScale keeps
            // the old path, so comparison-video frames are unaffected.
            const results = await generateBayerThumbnails(rawData, width, height, pixelDepth, thumbWidth, thumbHeight, true);
            self.postMessage({ type: 'demosaic-thumbnails-result', results },
                results.map(r => r.rgba));
        } catch (err) {
            console.error('[GPU] demosaic-thumbnails error:', err);
            // No composable listens for demosaic-thumbnails-error — route through
            // the log listener so it still reaches the user log and Sentry.
            self.postMessage({ type: 'log', level: 'error', message: `GPU demosaic-thumbnails failed: ${err.message}` });
            self.postMessage({ type: 'demosaic-thumbnails-error', error: err.message });
        }
        return;
    }

    // Demosaic a single frame and scale to target size (for comparison video pre-crop frames)
    if (type === 'demosaic-scaled') {
        if (!isReady) {
            self.postMessage({ type: 'demosaic-scaled-error', error: 'Not initialized', requestId: e.data.requestId });
            return;
        }

        const { rawData, srcWidth, srcHeight, targetWidth, targetHeight, bayerPattern, requestId } = e.data;

        try {
            const result = await demosaicAndScale(rawData, srcWidth, srcHeight, targetWidth, targetHeight, bayerPattern);
            self.postMessage({ type: 'demosaic-scaled-result', requestId, rgba: result }, [result]);
        } catch (err) {
            console.error('[GPU] demosaic-scaled error:', err);
            self.postMessage({ type: 'demosaic-scaled-error', requestId, error: err.message });
        }
        return;
    }

    if (type === 'cleanup') {
        cleanupAnalyzeBuffers();
        if (cachedCropBuffers) {
            Object.values(cachedCropBuffers).forEach(buf => {
                if (buf && buf.destroy) buf.destroy();
            });
            cachedCropBuffers = null;
            cachedCropConfig = null;
        }
        // Reset batch concurrency state
        activeBatchCount = 0;
        batchWaiters = [];
        self.postMessage({ type: 'cleanup-done' });
        return;
    }
});
