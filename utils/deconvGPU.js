/**
 * Richardson-Lucy deconvolution on WebGPU.
 *
 * Replaces utils/webglDeconv.js, which did a full non-separable 2D convolution
 * in a WebGL1 fragment shader (up to 4096 texture lookups per pixel per
 * iteration) and was too slow to leave switched on. See the separable-kernel
 * notes in public/webgpu_postprocessor_worker.js for what changed.
 *
 * Returns null when WebGPU is unavailable so the caller can skip the step
 * rather than block on it. There is deliberately no CPU fallback: the old one
 * took tens of seconds on a modest image, which is worse than not offering the
 * control at all.
 */

// Same worker as rotateGPU.js and stackAlignment.js, each of which keeps its
// own client. Deconvolution needs one the others do not have: progress
// messages arriving mid-request.
let worker = null;
let workerReady = false;
let workerInitPromise = null;
let requestIdCounter = 0;
const pendingRequests = new Map();

export function isDeconvGPUAvailable() {
    return typeof navigator !== 'undefined' && !!navigator.gpu;
}

async function getWorker() {
    if (workerReady) return worker;
    if (!isDeconvGPUAvailable()) return null;

    if (!workerInitPromise) {
        workerInitPromise = (async () => {
            try {
                worker = new Worker('/webgpu_postprocessor_worker.js');

                worker.onmessage = (e) => {
                    const { type, requestId, result, error, progress } = e.data;

                    if (type === 'ready') {
                        workerReady = true;
                        return;
                    }
                    if (type === 'init-error') {
                        console.warn('[deconvGPU] worker init failed:', error);
                        workerReady = false;
                        return;
                    }

                    const pending = pendingRequests.get(requestId);
                    if (!pending) return;

                    if (type === 'deconv-progress') {
                        pending.onProgress?.(progress);
                        return;
                    }

                    pendingRequests.delete(requestId);
                    if (type === 'deconv-result') pending.resolve(result);
                    else if (type === 'deconv-error') pending.reject(new Error(error));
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
                console.warn('[deconvGPU] worker unavailable:', e);
                worker = null;
                workerReady = false;
            }
        })();
    }

    await workerInitPromise;
    return workerReady ? worker : null;
}

/**
 * Deconvolve an RGBA Float32 image (values 0..1) with a Gaussian PSF.
 *
 * @param {Float32Array} float32Data RGBA data, length = width*height*4
 * @param {number} width
 * @param {number} height
 * @param {number} sigma Gaussian PSF sigma in pixels. Same meaning as the old
 *                       WebGL `psfRadius`, so saved settings carry over.
 * @param {number} iterations RL iterations. More sharpens further and
 *                            amplifies noise further; there is no convergence
 *                            test, the count IS the regularisation.
 * @param {(progress: number) => void} [onProgress] 0..1, fired a few times.
 * @returns {Promise<Float32Array|null>} result, or null if WebGPU is absent
 */
export async function deconvolveGPU(float32Data, width, height, sigma, iterations, onProgress = null) {
    if (!(sigma > 0) || !(iterations > 0)) return float32Data;

    const w = await getWorker();
    if (!w) return null;

    const requestId = ++requestIdCounter;
    // Transferred to the worker, so hand over a copy and leave the caller's
    // buffer intact.
    const inputCopy = new Float32Array(float32Data);

    return new Promise((resolve, reject) => {
        pendingRequests.set(requestId, { resolve, reject, onProgress });
        w.postMessage({
            type: 'deconvolve',
            requestId,
            inputData: inputCopy,
            width,
            height,
            sigma,
            iterations
        }, [inputCopy.buffer]);
    });
}
