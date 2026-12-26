/**
 * Five-band a-trous wavelet sharpening on WebGPU.
 *
 * Replaces the WASM path in public/wavelet_worker.js, which split the image
 * into three channels and handed each to its own worker carrying its own
 * Emscripten instance. A full warm-up instantiated the module 24 times (8
 * wavelet workers x 3 channels) and that cold start was slow enough to be
 * visible in the UI. This does all three channels at once in a vec4.
 *
 * Unlike deconvolution there IS still a fallback: wavelets are the primary
 * sharpening method, so a browser without WebGPU has to keep working. The
 * caller falls back to the WASM worker when this returns null.
 */

// Shared transform worker, same one rotateGPU.js and deconvGPU.js use. Each
// client keeps its own connection to it.
let worker = null;
let workerReady = false;
let workerInitPromise = null;
let requestIdCounter = 0;
const pendingRequests = new Map();

export function isWaveletGPUAvailable() {
    return typeof navigator !== 'undefined' && !!navigator.gpu;
}

async function getWorker() {
    if (workerReady) return worker;
    if (!isWaveletGPUAvailable()) return null;

    if (!workerInitPromise) {
        workerInitPromise = (async () => {
            try {
                worker = new Worker('/webgpu_postprocessor_worker.js');

                worker.onmessage = (e) => {
                    const { type, requestId, result, error } = e.data;

                    if (type === 'ready') {
                        workerReady = true;
                        return;
                    }
                    if (type === 'init-error') {
                        console.warn('[waveletGPU] worker init failed:', error);
                        workerReady = false;
                        return;
                    }

                    const pending = pendingRequests.get(requestId);
                    if (!pending) return;
                    pendingRequests.delete(requestId);

                    if (type === 'wavelet-result') pending.resolve(result);
                    else if (type === 'wavelet-error') pending.reject(new Error(error));
                };

                worker.postMessage({ type: 'init' });

                await new Promise((resolve, reject) => {
                    const timeout = setTimeout(() => reject(new Error('init timeout')), 5000);
                    const iv = setInterval(() => {
                        if (workerReady) {
                            clearTimeout(timeout);
                            clearInterval(iv);
                            resolve();
                        }
                    }, 10);
                });
            } catch (e) {
                console.warn('[waveletGPU] worker unavailable:', e);
                worker = null;
                workerReady = false;
            }
        })();
    }

    await workerInitPromise;
    return workerReady ? worker : null;
}

/**
 * @param {Float32Array} float32Data RGBA, length width*height*4, values 0..1
 * @param {number} width
 * @param {number} height
 * @param {number[]} gains  five band multipliers; all 1.0 is a no-op and
 *                          reconstructs the input exactly
 * @param {number[]} floors five soft thresholds, in multiples of that band's
 *                          own standard deviation measured on the object
 * @param {boolean} luminanceOnly sharpen luma only, leaving colour alone
 * @returns {Promise<Float32Array|null>} result, or null when WebGPU is absent
 *                                       so the caller can use the WASM path
 */
export async function waveletBandsGPU(float32Data, width, height, gains, floors, luminanceOnly = false) {
    const w = await getWorker();
    if (!w) return null;

    const requestId = ++requestIdCounter;
    // Transferred to the worker, so hand over a copy and leave the caller's
    // buffer intact.
    const inputCopy = new Float32Array(float32Data);

    return new Promise((resolve, reject) => {
        pendingRequests.set(requestId, { resolve, reject });
        w.postMessage({
            type: 'wavelet-bands',
            requestId,
            inputData: inputCopy,
            width,
            height,
            gains: Array.from(gains),
            floors: Array.from(floors),
            luminanceOnly: !!luminanceOnly,
        }, [inputCopy.buffer]);
    });
}
