// composables/useImageReader.js
// GPU-accelerated image reader with memory-efficient on-demand frame loading
// Images are decoded on-demand rather than keeping all in memory

import { useEventBus } from '@/composables/eventBus';
import { useStacker } from '@/composables/useStacker';
import { reportError } from '@/composables/useSentryReporting';
import { useWorkerUrl } from '@/composables/useWorkerUrl';
import { useProcessingState } from '@/composables/useProcessingState';
import { decodeTIFF } from '@/utils/tiffDecoder.js';
import { createSizeSpread } from '@/composables/objectSizeSpread';
import { detectImageFormat, decodeHeicToBitmap } from '@/composables/useDirectImageLoad';
import { useDesktopSettings } from '@/composables/useDesktopSettings';

// Native image formats that browsers can decode directly
const NATIVE_FORMATS = ['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/avif'];

// Bounds smaller than this are edge noise or hot pixels, not a stackable target.
// Filters out landscape/generic photos incorrectly fed to a planetary stacker.
const MIN_BOUNDS_SIZE = 8;

const NO_TARGET_MESSAGE = 'No planet or moon detected in your images. eise.app is a planetary stacker, so try images that show a bright, compact target. If you\'re imaging the surface of the Sun or Moon (where the target fills the frame), enable Surface mode.';

// Check if file is a TIFF
function isTiffFile(file) {
    const fileName = file.name?.toLowerCase() || '';
    return file.type === 'image/tiff' || fileName.endsWith('.tif') || fileName.endsWith('.tiff');
}

function isHeicFile(file) {
    return detectImageFormat(file).isHeic;
}

// Check if file requires FFmpeg conversion.
//
// HEIC is excluded deliberately. Our FFmpeg core is 4.3, which has no HEIF
// demuxer at all, so every HEIC sent here failed with "FFmpeg did not produce
// output. The file may be corrupted" -- blaming the user's file for a format
// we simply cannot read (Sentry EISE-11A, EISE-102). It now goes down the same
// browser-native lane the single-image path has always used.
function requiresFFmpeg(file) {
    return !NATIVE_FORMATS.includes(file.type) && !isTiffFile(file) && !isHeicFile(file);
}

// Center-crop RGBA data to target dimensions. Source must be >= target.
function centerCropRgba(rgba, targetW, targetH) {
    if (rgba.width === targetW && rgba.height === targetH) return rgba;
    const srcW = rgba.width, srcH = rgba.height;
    const offX = Math.max(0, Math.floor((srcW - targetW) / 2));
    const offY = Math.max(0, Math.floor((srcH - targetH) / 2));
    const cropped = new Uint8ClampedArray(targetW * targetH * 4);
    for (let y = 0; y < targetH; y++) {
        const srcRowStart = ((y + offY) * srcW + offX) * 4;
        const dstRowStart = y * targetW * 4;
        cropped.set(rgba.data.subarray(srcRowStart, srcRowStart + targetW * 4), dstRowStart);
    }
    return { data: cropped, width: targetW, height: targetH };
}

// Fast dimension probe for a File (no full RGBA decode for native formats)
async function probeImageFileDimensions(file) {
    const url = URL.createObjectURL(file);
    try {
        const img = new Image();
        await new Promise((resolve, reject) => {
            img.onload = resolve;
            img.onerror = () => reject(new Error('Image failed to decode'));
            img.src = url;
        });
        return { width: img.naturalWidth || img.width, height: img.naturalHeight || img.height };
    } finally {
        URL.revokeObjectURL(url);
    }
}

export function useImageReader() {
    const { addLog, emit } = useEventBus();
    const { getLowResCropDetect } = useProcessingState();
    const { stackFramesLocally } = useStacker();
    const { workerUrl } = useWorkerUrl();

    let gpuWorker = null;
    let gpuReady = false;
    // Cache getMaxBatchSize per (width, height, bitDepth) so we don't
    // round-trip to the worker for every batch. Cleared on terminate.
    const maxBatchCache = new Map();

    async function initializeGpuWorker() {
        if (gpuReady) return true;

        gpuWorker = new Worker(workerUrl('/webgpu_analyze_worker.js'), { type: 'module' });

        // The GPU worker already posts device-lost-recovering / device-recovered,
        // and useWebGpuAnalyzeWorker.js has listened for them since the step was
        // added. This reader did not, so a device loss on image sequences produced the
        // terminal failure and no step at all: on the beacon it was
        // indistinguishable from a tab that simply died, which on mobile is the
        // other main way a job ends. Attached here, right after construction, so
        // it is live before any dispatch. addEventListener does not disturb the
        // `onmessage` handler the init handshake installs.
        gpuWorker.addEventListener('message', (e) => {
            if (!e.data) return;
            if (e.data.type === 'device-lost-recovering') {
                addLog(`GPU device lost, auto-recovery starting: ${e.data.message || ''}`);
                emit('stack-step', 'gpu_device_lost');
            } else if (e.data.type === 'device-recovered') {
                addLog('GPU device recovered');
                emit('stack-step', 'gpu_device_recovered');
            }
        });


        try {
            await new Promise((resolve, reject) => {
                const timeout = setTimeout(() => reject(new Error('GPU worker timeout')), 30000);
                gpuWorker.onmessage = (e) => {
                    if (!e.data) {
                        clearTimeout(timeout);
                        reject(new Error('GPU worker crashed - try reloading the page'));
                        return;
                    }
                    if (e.data.type === 'ready') {
                        clearTimeout(timeout);
                        resolve();
                    } else if (e.data.type === 'init-error') {
                        clearTimeout(timeout);
                        reject(new Error(e.data.error));
                    }
                };
                gpuWorker.postMessage({ type: 'init' });
            });
            gpuReady = true;
            addLog('GPU worker initialized');
            return true;
        } catch (error) {
            console.error('GPU worker init failed:', error);
            addLog(`GPU worker init failed: ${error.message}, falling back to CPU`);
            reportError(error, { component: 'useImageReader', action: 'initializeGpuWorker' });
            gpuWorker.terminate();
            gpuWorker = null;
            return false;
        }
    }

    // Decode PNG/image data to RGBA using canvas
    async function decodeToRgba(pngData) {
        const blob = new Blob([pngData], { type: 'image/png' });
        const url = URL.createObjectURL(blob);
        const img = new Image();

        await new Promise((resolve, reject) => {
            img.onload = resolve;
            img.onerror = () => reject(new Error('Image failed to decode - file may be corrupted or unsupported'));
            img.src = url;
        });
        URL.revokeObjectURL(url);

        const canvas = new OffscreenCanvas(img.width, img.height);
        const ctx = canvas.getContext('2d');
        ctx.drawImage(img, 0, 0);
        const imageData = ctx.getImageData(0, 0, img.width, img.height);

        return {
            data: imageData.data, // Uint8ClampedArray RGBA
            width: img.width,
            height: img.height
        };
    }

    // Decode a File directly to RGBA (for native formats)
    async function decodeFileToRgba(file) {
        const url = URL.createObjectURL(file);
        const img = new Image();

        await new Promise((resolve, reject) => {
            img.onload = resolve;
            img.onerror = () => reject(new Error('Image failed to decode'));
            img.src = url;
        });
        URL.revokeObjectURL(url);

        const canvas = new OffscreenCanvas(img.width, img.height);
        const ctx = canvas.getContext('2d');
        ctx.drawImage(img, 0, 0);
        const imageData = ctx.getImageData(0, 0, img.width, img.height);

        return {
            data: imageData.data,
            width: img.width,
            height: img.height
        };
    }

    // Decode a HEIC/HEIF file to RGBA via the browser's own decoder. Throws on
    // any browser without one, which is every Chromium and Firefox build.
    async function decodeHeicFileToRgba(file) {
        const bitmap = await decodeHeicToBitmap(file);
        const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
        const ctx = canvas.getContext('2d');
        ctx.drawImage(bitmap, 0, 0);
        const imageData = ctx.getImageData(0, 0, bitmap.width, bitmap.height);
        const dims = { width: bitmap.width, height: bitmap.height };
        bitmap.close?.();
        return { data: imageData.data, ...dims };
    }

    // Decode a TIFF file to RGBA
    async function decodeTiffToRgba(file) {
        const buffer = await file.arrayBuffer();
        const decoded = await decodeTIFF(buffer);

        const pixelCount = decoded.width * decoded.height;
        const uint8Data = new Uint8ClampedArray(pixelCount * 4);
        const float32 = decoded.float32Data;

        for (let j = 0; j < pixelCount; j++) {
            uint8Data[j * 4] = Math.round(Math.min(1, Math.max(0, float32[j * 4])) * 255);
            uint8Data[j * 4 + 1] = Math.round(Math.min(1, Math.max(0, float32[j * 4 + 1])) * 255);
            uint8Data[j * 4 + 2] = Math.round(Math.min(1, Math.max(0, float32[j * 4 + 2])) * 255);
            uint8Data[j * 4 + 3] = Math.round(Math.min(1, Math.max(0, float32[j * 4 + 3])) * 255);
        }

        return { data: uint8Data, width: decoded.width, height: decoded.height };
    }

    // Ask the worker how many frames fit in one analyzeBatch at these
    // dimensions. The full reply carries deviceCanFit / maxBufferSize /
    // maxBindingSize, which the too-large gate needs; getMaxBatchSize keeps
    // returning just the number for the batching callers.
    async function getMaxBatchInfo(width, height, bitDepth = 8) {
        return new Promise((resolve, reject) => {
            let timeout;
            const handler = (e) => {
                if (e.data?.type !== 'max-batch-size') return;
                clearTimeout(timeout);
                gpuWorker.removeEventListener('message', handler);
                resolve(e.data);
            };
            gpuWorker.addEventListener('message', handler);
            gpuWorker.postMessage({ type: 'get-max-batch-size', width, height, bitDepth });
            timeout = setTimeout(() => {
                gpuWorker.removeEventListener('message', handler);
                reject(new Error('GPU worker did not respond to get-max-batch-size'));
            }, 15000);
        });
    }

    async function getMaxBatchSize(width, height, bitDepth = 8) {
        return (await getMaxBatchInfo(width, height, bitDepth)).maxBatch;
    }

    async function getMaxBatchCached(width, height, bitDepth = 8) {
        const key = `${width}x${height}x${bitDepth}`;
        if (maxBatchCache.has(key)) return maxBatchCache.get(key);
        const maxBatch = await getMaxBatchSize(width, height, bitDepth);
        maxBatchCache.set(key, maxBatch);
        return maxBatch;
    }

    // GPU batch analysis for RGBA images. Transparently chunks large batches so
    // no single dispatch exceeds the device's maxBufferSize. Sentry EISE-MT
    // fired 18× overnight when 36MP smartphone photos with batchSize=4
    // demanded a 4GB moments buffer on a 2GB device.
    /**
     * Buffers to hand over to the worker, deduplicated. Same reasoning as the
     * copy in useWebGpuAnalyzeWorker.js, which this reader deliberately does
     * not share: postMessage without a transfer list clones every byte, so the
     * tab holds the batch twice for the length of the dispatch. Handing over
     * moves ownership and leaves no copy.
     *
     * The transfer DETACHES `frames[i].data`. Callers that read frame data back
     * afterwards pass keepFrames: true and say why.
     */
    function framesTransferList(frames) {
        const buffers = new Set();
        for (const f of frames) {
            const buf = f?.data instanceof ArrayBuffer ? f.data : f?.data?.buffer;
            if (buf instanceof ArrayBuffer && buf.byteLength > 0) buffers.add(buf);
        }
        return [...buffers];
    }

    async function analyzeRgbaBatchGpu(frames, width, height, { keepFrames = false } = {}) {
        const maxBatch = await getMaxBatchCached(width, height, 8);
        if (frames.length <= maxBatch) {
            return dispatchAnalyzeBatch(frames, width, height, keepFrames);
        }
        addLog(`GPU analyze chunked: ${frames.length} frames / ${maxBatch} per batch (${width}x${height})`);
        const results = [];
        for (let start = 0; start < frames.length; start += maxBatch) {
            const chunk = frames.slice(start, start + maxBatch);
            const chunkResults = await dispatchAnalyzeBatch(chunk, width, height, keepFrames);
            results.push(...chunkResults);
        }
        return results;
    }

    // What the worker actually analysed at, as opposed to what we asked for.
    // Logged so a job in production can be read back: "low-res crop detect was
    // on" and "the analysis ran at half size" are different claims, and only
    // the second one is a fact about the run.
    let lastAnalyzeFactor = 1;

    async function dispatchAnalyzeBatch(frames, width, height, keepFrames = false) {
        // Ride the shared setting from useProcessingState onto every message.
        // Worker only actually downsamples for 8-bit RGBA (which is all this
        // reader ever sends), so gating the flag here on getLowResCropDetect()
        // is what determines whether the crop-detect pass uses half resolution.
        const lowResCropDetect = getLowResCropDetect();
        return new Promise((resolve, reject) => {
            const requestId = Date.now() + Math.random();
            const handler = (e) => {
                if (!e.data) {
                    gpuWorker.removeEventListener('message', handler);
                    reject(new Error('GPU worker crashed - try reloading the page'));
                    return;
                }
                if (e.data.requestId !== requestId) return;
                gpuWorker.removeEventListener('message', handler);
                if (e.data.type === 'analyze-result') {
                    if (e.data.analyzeFactor != null) lastAnalyzeFactor = e.data.analyzeFactor;
                    resolve(e.data.results);
                } else if (e.data.type === 'analyze-error') {
                    reject(new Error(e.data.error));
                }
            };
            gpuWorker.addEventListener('message', handler);
            gpuWorker.postMessage({
                type: 'analyze-batch',
                frames,
                width,
                height,
                bayerPattern: -1, // RGBA input, no demosaic
                threshold: 0.1,
                requestId,
                // Declares that this dispatch wants MEASUREMENTS, nothing else.
                // Two things follow from it. The worker skips the pixel
                // readback, and - the reason this is here - it is what makes
                // the dispatch eligible for the analysis downscale at all:
                // `analysisOnly = grayOnly || metadataOnly` gates
                // chooseAnalyzeFactor, and this reader sent neither, so
                // lowResCropDetect was inert on the image path and a 12MP photo
                // ran crop detection at full resolution on a phone with the
                // setting on.
                //
                // Safe because bounds, centroid and width/height all come back
                // in SOURCE coordinates whatever factor the worker picks, and
                // both callers in this file use only those plus sharpness and
                // circularity. Neither reads a pixel buffer off this result:
                // the sampling pass keeps its own best sample from the input
                // frames, and the no-crop pass stores no buffer at all.
                // Stacking re-reads the originals through frameReReader.
                //
                // If a future caller here needs pixels back, give this function
                // a parameter rather than flipping the flag.
                metadataOnly: true,
                lowResCropDetect
            }, keepFrames ? [] : framesTransferList(frames));
        });
    }

    // GPU crop and analyze for RGBA images
    async function cropAndAnalyzeRgbaGpu(frames, srcWidth, srcHeight, cropSize, centers, metadataOnly = false, { keepFrames = false } = {}) {
        return new Promise((resolve, reject) => {
            const requestId = Date.now() + Math.random();
            const handler = (e) => {
                if (!e.data) {
                    gpuWorker.removeEventListener('message', handler);
                    reject(new Error('GPU worker crashed - try reloading the page'));
                    return;
                }
                if (e.data.requestId !== requestId) return;
                gpuWorker.removeEventListener('message', handler);
                if (e.data.type === 'crop-analyze-result') {
                    resolve(e.data.results);
                } else if (e.data.type === 'crop-analyze-error') {
                    reject(new Error(e.data.error));
                }
            };
            gpuWorker.addEventListener('message', handler);
            gpuWorker.postMessage({
                type: 'crop-analyze-batch',
                frames,
                srcWidth,
                srcHeight,
                cropWidth: cropSize,
                cropHeight: cropSize,
                centers,
                bayerPattern: -1, // RGBA input
                threshold: 0.1,
                requestId,
                metadataOnly
            }, keepFrames ? [] : framesTransferList(frames));
        });
    }

    // Convert an image file to PNG ArrayBuffer using FFmpeg.
    //
    // BEFORE UPGRADING THE FFMPEG CORE, READ THIS. A core new enough to demux
    // HEIF (7.0+) will accept a grid-tiled HEIC -- which is what every phone
    // produces -- and silently write ONE TILE instead of the composited image.
    // Measured on ffmpeg 7.1.1: a 4032x3024 grid HEIC is correctly reported on
    // input as "Tile Grid ... 4032x3024" and then written out as 512x512, exit
    // code 0, no warning. `-map 0:g:0` does not help. For a stacker that is
    // worse than failing: we would stack a corner of each frame and hand back
    // a confident wrong result. Any upgrade must assert that the decoded size
    // matches the size FFmpeg reported for the input, and fail loudly if not.
    // Cannot be asserted today: the 4.3 core cannot open a HEIC at all.
    async function convertImageToPng(file, ffmpeg, loadFFmpeg) {
        await loadFFmpeg();
        const { fetchFile } = await import('@ffmpeg/ffmpeg');

        const inputName = `input_${Date.now()}_${file.name}`;
        const outputName = `output_${Date.now()}.png`;

        ffmpeg.FS('writeFile', inputName, await fetchFile(file));
        await ffmpeg.run('-i', inputName, outputName);

        // Check if output file exists before reading
        let data;
        try {
            data = ffmpeg.FS('readFile', outputName);
        } catch (readError) {
            // Cleanup input file before throwing
            try { ffmpeg.FS('unlink', inputName); } catch (e) {}
            throw new Error(`Failed to convert image "${file.name}": FFmpeg did not produce output. The file may be corrupted or in an unsupported format.`);
        }

        ffmpeg.FS('unlink', inputName);
        ffmpeg.FS('unlink', outputName);

        return data;
    }

    async function readImageFiles(files, ffmpeg, loadFFmpeg, manualThreshold = false, cropMarginPercent = 10, stackPercentage = 30, drizzleScale = 1.5, useWebGPU = false, surfaceMode = false) {
        // Initialize GPU worker
        const gpuOk = await initializeGpuWorker();
        if (!gpuOk) {
            addLog('GPU not available for image processing');
            emit('stop-loading');
            return;
        }

        emit('start-loading', 'Processing images');
        emit('update-loading', 0);

        addLog(`Processing ${files.length} images for stacking...`);

        const frameCount = files.length;
        const bestFramesCapacity = Math.max(1, Math.floor(frameCount * stackPercentage / 100));
        const bestFramesForStacking = [];
        let bestFrameSoFar = null;
        let refCandidateSoFar = null;
        const allAnalyzedFrames = [];

        function rankFrame(frame) {
            if (manualThreshold) {
                allAnalyzedFrames.push(frame);
            }

            if (!bestFrameSoFar || frame.sharpness > bestFrameSoFar.sharpness) {
                bestFrameSoFar = frame;
            }

            // Track most circular for reference
            if (!refCandidateSoFar || (frame.circularity || 0) > (refCandidateSoFar.circularity || 0)) {
                refCandidateSoFar = frame;
            }

            if (bestFramesForStacking.length < bestFramesCapacity) {
                bestFramesForStacking.push(frame);
            } else {
                const minIdx = bestFramesForStacking.reduce((minI, f, i, arr) =>
                    f.sharpness < arr[minI].sharpness ? i : minI, 0);
                if (frame.sharpness > bestFramesForStacking[minIdx].sharpness) {
                    bestFramesForStacking[minIdx] = frame;
                }
            }
        }

        let ffmpegLoaded = false;
        let skippedFrames = 0;
        let cutOffFrames = 0;
        let oversizedFrames = 0;
        const sizeSpread = createSizeSpread();

        // Memory-efficient approach: don't keep all decoded images in memory
        // - Native formats (PNG, JPEG, etc.): re-read from File on demand
        // - TIFF: re-read from File on demand
        // - FFmpeg-required formats: keep in memory (conversion is expensive, and rare)
        const rgbaCache = new Map(); // index -> RGBA for FFmpeg-converted files only
        const failedIndices = new Set(); // indices that failed to load
        let firstWidth = 0, firstHeight = 0;

        // Convert FFmpeg files upfront (expensive, need to cache)
        let heicCount = 0;
        let heicFailures = 0;
        for (let i = 0; i < frameCount; i++) {
            const file = files[i];
            if (isHeicFile(file)) {
                // Browser-native decode, cached like the FFmpeg files are:
                // createImageBitmap on a HEIC is not cheap enough to repeat
                // per frame, and the File is the only other copy we hold.
                heicCount++;
                try {
                    rgbaCache.set(i, await decodeHeicFileToRgba(file));
                } catch (error) {
                    heicFailures++;
                    failedIndices.add(i);
                    addLog(`Could not decode ${file.name}: this browser has no HEIC decoder (${error?.message || error}).`);
                }
                continue;
            }
            if (requiresFFmpeg(file)) {
                try {
                    if (!ffmpegLoaded) {
                        addLog(`Converting ${file.name} using FFmpeg...`);
                        await loadFFmpeg();
                        ffmpegLoaded = true;
                    }
                    const pngData = await convertImageToPng(file, ffmpeg, loadFFmpeg);
                    const rgba = await decodeToRgba(pngData);
                    rgbaCache.set(i, rgba);
                } catch (error) {
                    addLog(`Error converting ${file.name}: ${error.message}`);
                    failedIndices.add(i);
                }
            }
        }

        // Clean up FFmpeg
        if (ffmpegLoaded) {
            try { ffmpeg.exit(); } catch (e) {}
        }

        // Every file was HEIC and none of them decoded. Say so here with the
        // routes out, rather than letting it fall through to the generic
        // "Failed to load any images" three steps later -- that message is why
        // reporters describe this as the app being broken instead of as an
        // unsupported format.
        if (heicFailures === frameCount) {
            const msg = heicCount === 1
                ? "This browser can't open HEIC/HEIF images. Save the photo as JPEG or PNG and try again, or open eise.app in Safari on a Mac or iPhone."
                : `This browser can't open HEIC/HEIF images, so none of your ${heicCount} photos could be read. Save them as JPEG or PNG and try again, or open eise.app in Safari on a Mac or iPhone.`;
            addLog(msg);
            // stack-failed FIRST, on purpose. app.vue's `upload-error` hook
            // routes into trackWatchdogFailure, which is first-writer-wins
            // (it clears stackInFlight), so emitting the banner first would
            // bury this as `unhandled:upload_error:<message>` and the reason
            // would be unqueryable. Emitting here claims the report with a
            // stable reason and makes the later upload-error a no-op for
            // analytics while still painting the banner.
            emit('stack-failed', {
                component: 'useImageReader',
                reason: 'heic_no_decoder',
                details: { heicCount, frameCount }
            });
            emit('upload-error', {
                message: msg,
                alternatives: [
                    {
                        label: 'Convert the photos first',
                        description: 'Save as JPEG or PNG (most phones have a share option to convert HEIC) and re-upload.'
                    },
                    {
                        label: 'Open in Safari',
                        description: 'Safari on macOS and iOS decodes HEIC natively. Other browsers have no HEIC decoder at all.'
                    }
                ]
            });
            emit('stop-loading');
            return;
        }

        // Report what actually survived. Saying "N images to process" after
        // every one of them failed to decode is what made this look like a
        // hang rather than a failure.
        const usableCount = frameCount - failedIndices.size;
        addLog(failedIndices.size > 0
            ? `${usableCount} of ${frameCount} images to process (${failedIndices.size} could not be decoded)`
            : `${frameCount} images to process`);

        // Helper to load a single frame on-demand, center-cropped to firstWidth x firstHeight
        async function loadFrameRgba(index) {
            if (failedIndices.has(index)) return null;
            let rgba;
            // Cached in memory: FFmpeg-converted files, and HEIC.
            //
            // Hand out a COPY, never the cached object. Callers pass the frame
            // to the GPU worker through framesTransferList(), which TRANSFERS
            // rgba.data.buffer and detaches it. Returning the master would
            // therefore destroy the cache entry on first use, and the next read
            // of the same frame throws "An ArrayBuffer is detached and could
            // not be cloned" -- which is what the whole stack did once HEIC
            // started using this path. Native and TIFF files never hit it
            // because they are re-read from the File every time, which costs
            // strictly more than this copy.
            if (rgbaCache.has(index)) {
                const cached = rgbaCache.get(index);
                rgba = {
                    data: new Uint8ClampedArray(cached.data),
                    width: cached.width,
                    height: cached.height,
                };
            } else {
                // Native/TIFF files are re-read from File
                const file = files[index];
                if (isTiffFile(file)) {
                    rgba = await decodeTiffToRgba(file);
                } else {
                    rgba = await decodeFileToRgba(file);
                }
            }
            if (firstWidth && firstHeight && (rgba.width !== firstWidth || rgba.height !== firstHeight)) {
                rgba = centerCropRgba(rgba, firstWidth, firstHeight);
            }
            return rgba;
        }

        // Load a batch of frames in parallel
        async function loadBatchParallel(indices) {
            const loadPromises = indices.map(async (idx) => {
                try {
                    const rgba = await loadFrameRgba(idx);
                    return rgba ? { data: rgba.data, index: idx, width: rgba.width, height: rgba.height } : null;
                } catch (e) {
                    return null;
                }
            });
            const results = await Promise.all(loadPromises);
            return results.filter(r => r !== null);
        }

        // Probe dimensions of every file so we can center-crop mismatched frames
        // to a common size. Some capture pipelines produce frames that differ by
        // a few pixels; without this, later frames get uploaded to GPU buffers
        // sized for firstFrame's dimensions, causing offset artifacts.
        //
        // Concurrency-limited: Promise.all(files.map(...)) fully decodes every
        // TIFF simultaneously, which briefly holds gigabytes for a 100-file drop.
        const PROBE_CONCURRENCY = 8;
        const probeResults = new Array(files.length).fill(null);
        for (let start = 0; start < files.length; start += PROBE_CONCURRENCY) {
            const batch = [];
            for (let k = start; k < Math.min(start + PROBE_CONCURRENCY, files.length); k++) {
                const i = k;
                const file = files[i];
                batch.push((async () => {
                    if (failedIndices.has(i)) return;
                    try {
                        if (rgbaCache.has(i)) {
                            const cached = rgbaCache.get(i);
                            probeResults[i] = { width: cached.width, height: cached.height };
                            return;
                        }
                        if (isTiffFile(file)) {
                            const rgba = await decodeTiffToRgba(file);
                            probeResults[i] = { width: rgba.width, height: rgba.height };
                            return;
                        }
                        probeResults[i] = await probeImageFileDimensions(file);
                    } catch (e) {
                        failedIndices.add(i);
                    }
                })());
            }
            await Promise.all(batch);
        }

        const knownDims = probeResults.filter(d => d);
        if (knownDims.length === 0) {
            emit('upload-error', 'Failed to load any images');
            emit('stop-loading');
            return;
        }

        firstWidth = Math.min(...knownDims.map(d => d.width));
        firstHeight = Math.min(...knownDims.map(d => d.height));

        // Guard against photos so large that even a single-frame batch would
        // exceed the GPU buffer cap. Above that size the analyze pipeline
        // silently drops every frame and the stacker fails with "no valid
        // frames" — surface a real error instead.
        //
        // Mobile keeps the fixed ceiling AND gains the capability check: the
        // cap is a product choice (a 24MP sequence is a bad experience on a
        // phone even where the GPU could allocate it), the capability check is
        // the correctness half the cap never provided.
        //
        // Desktop asks the device too. The 256MB constant was introduced
        // (591c89c, Aug 2026) with the comment "mobile is usually 256MB per
        // buffer", so it was always a phone heuristic that happened to gate
        // every platform, and at 16 B/px it drew the line at 16MP — a number
        // belonging to no actual device.
        //
        // Temper expectations about what this rescues. Every desktop that
        // appears in our buffer-limit failures reports
        // maxStorageBufferBindingSize=128MB even alongside maxBufferSize of
        // 1-4GB, and the gate is min() of the two — at 24 B/px plus 1.2
        // headroom that is a ~4.7MP ceiling. Note the sampling bias before
        // generalising: that set contains ONLY devices that failed, and
        // devices with roomier limits never error so never appear. We request
        // adapterLimits.maxStorageBufferBindingSize at device creation, so a
        // machine that supports more does get more, and for those this gate is
        // strictly looser than the old constant. We cannot say how many such
        // machines there are, because the constant refused those jobs before
        // any device query ran — which is itself a reason to ship this: from
        // here on they either proceed, or fail with their real limit recorded.
        // What definitely changes is WHERE a doomed job stops: here, naming
        // the real limit, instead of deep in analyzeBatch with
        // "momentsPixelBuffer would be 335MB, exceeds device limit 128MB".
        //
        // The ceiling itself is the real problem and it is not fixable here.
        // The lever is analyze resolution: the low-res path quarters the
        // moments buffer, which moves the ceiling from ~4.7MP to ~21MP and
        // would cover phone photos and most DSLR output. It defaults to off.
        // useDebayerReader's assertGpuCanFitFrame asks the same question this
        // now asks.
        const MAX_FRAME_BYTES_MOBILE = 256 * 1024 * 1024; // 256MB Float32 RGBA
        const frameBytesEst = firstWidth * firstHeight * 16;
        const isMobile = typeof navigator !== 'undefined' && /Android|iPhone|iPad|iPod/i.test(navigator.userAgent);

        // Ask the device on BOTH platforms. gpuWorker is guaranteed live here:
        // readImageFiles returns early when initializeGpuWorker() fails. Images
        // are always 8-bit on this path.
        //
        // NOT consulted when low-res crop-detect is on. get-max-batch-size sizes
        // every buffer off the FULL source dims (calcPerFrameBufferBytes), but
        // analyzeBatch halves the dims when that flag is set, so the moments and
        // bounds buffers are a QUARTER of what the query assumes. Trusting
        // deviceCanFit there would refuse frames that go on to fit comfortably,
        // and it would do it to exactly the people who enabled the setting to
        // make big frames work on a small GPU. The flag defaults to false, so
        // this is the uncommon path; the real fix is to teach
        // get-max-batch-size about the flag, which would also stop
        // getMaxBatchCached under-sizing batches for the same reason.
        const lowResAnalyze = getLowResCropDetect() && firstWidth >= 64 && firstHeight >= 64;
        let info = null;
        if (!lowResAnalyze) {
            try {
                info = await getMaxBatchInfo(firstWidth, firstHeight, 8);
            } catch (err) {
                addLog(`Could not read GPU limits (${err.message}); falling back to the fixed size cap.`);
            }
        }
        // Treat a reply WITHOUT deviceCanFit as "no answer", not as "fits".
        // `info.deviceCanFit === false` would be false for an absent field, so
        // a worker that predates that field — a stale cached
        // webgpu_analyze_worker.js after a deploy, say — would silently
        // disable this gate entirely rather than fall back to the cap.
        const deviceCannotFit = typeof info?.deviceCanFit === 'boolean' ? !info.deviceCanFit : null;
        const lim = info ? Math.min(info.maxBufferSize ?? Infinity, info.maxBindingSize ?? Infinity) : Infinity;
        const deviceLimitMb = Number.isFinite(lim) ? Math.round(lim / 1048576) : null;

        // Mobile refuses on EITHER condition, desktop only on capability.
        //
        // The product cap alone was too lenient: at 16 B/px a 12.6MP photo
        // estimates 201MB and slips under 256MB, but the analyze pass needs
        // 24 B/px of moments buffer against the 128MB
        // maxStorageBufferBindingSize phones commonly report. Over 21 days 26
        // mobile image jobs got through this gate and died at allocation with
        // a raw "momentsPixelBuffer would be 330MB, exceeds device limit
        // 128MB" instead of an actionable message.
        //
        // Scope, so nobody expects more of this gate than it gives: it sizes
        // the ANALYZE buffers only, because that is what get-max-batch-size
        // reports. The larger cluster over the same window was 50 mobile jobs
        // dying on `stacking.frameBuffer` in webgpu_stacking.js, which scales
        // with crop size and drizzle rather than source dimensions and blows
        // up long after this point. That needs its own check once the crop
        // size is known.
        //
        // Keeping the cap on top of the capability check is deliberate: it is a
        // product decision about what is worth doing on a phone, so a device
        // that COULD technically fit a 24MP sequence still gets pointed at the
        // desktop app.
        let frameTooLarge;
        if (deviceCannotFit === null) {
            frameTooLarge = frameBytesEst > MAX_FRAME_BYTES_MOBILE;   // query failed: old behaviour
        } else if (isMobile) {
            frameTooLarge = deviceCannotFit || frameBytesEst > MAX_FRAME_BYTES_MOBILE;
        } else {
            frameTooLarge = deviceCannotFit;
        }

        if (frameTooLarge) {
            const mp = (firstWidth * firstHeight / 1e6).toFixed(1);
            if (isMobile) {
                // Mobile browsers hit the GPU-buffer cap first, and "downscale
                // your photos" is a lame ask for someone shooting on a modern
                // phone — direct them at the desktop site / app instead.
                // When the hardware is what actually blocked it, say so with
                // the measured number, matching useDebayerReader's wording.
                const msg = deviceCannotFit && deviceLimitMb
                    ? `Your photos are ${firstWidth}×${firstHeight} (${mp}MP), too large for this mobile GPU (${deviceLimitMb}MB per buffer). Open eise.app on a laptop or desktop for photos this size.`
                    : `Your photos are ${firstWidth}×${firstHeight} (${mp}MP), too large for a mobile browser. Open eise.app on a laptop or desktop for photos this size.`;
                addLog(msg);
                emit('upload-error', {
                    message: msg,
                    alternatives: [
                        {
                            label: 'Open eise.app in Chrome or Firefox on a laptop',
                            description: 'Desktop browsers have much larger GPU buffers and handle these photos directly.'
                        },
                        {
                            label: 'Download the Eise desktop app',
                            description: 'The Mac, Windows and Linux builds handle full-resolution photos, no downscaling needed.',
                            url: '/download/'
                        },
                        {
                            label: 'Downscale before uploading',
                            description: `Resize below ~4000×4000 (currently ${firstWidth}×${firstHeight}) if you want to keep going on mobile.`
                        }
                    ]
                });
            } else {
                // Quote the measured limit, as the debayer path does: "too
                // large" without a number gives the user nothing to aim at.
                // Inside the desktop app, pointing at the desktop app is both
                // useless and a tell that we don't know where we're running.
                // The GPU limit is the hardware's either way, so the only
                // honest advice left is to downscale.
                const { isElectron } = useDesktopSettings();
                const msg = deviceLimitMb
                    ? `Frames are ${firstWidth}×${firstHeight} (${mp}MP) — a single frame's analysis buffer exceeds this GPU's ${deviceLimitMb}MB per-buffer limit. Downscale${isElectron.value ? ' below ~4000×4000' : ', or use the desktop app'}.`
                    : `Frames are too large: ${firstWidth}×${firstHeight} (${mp}MP). Downscale below ~4000×4000 and try again.`;
                addLog(msg);
                emit('upload-error', {
                    message: msg,
                    alternatives: [
                        {
                            label: 'Download the Eise desktop app',
                            description: 'The Mac, Windows and Linux builds are not bound by the browser GPU buffer limits.',
                            url: '/download/'
                        },
                        {
                            label: 'Downscale before stacking',
                            description: `Resize below ~4000×4000 (currently ${firstWidth}×${firstHeight}).`
                        }
                    ]
                });
            }
            emit('stop-loading');
            return;
        }

        const sizeCounts = new Map();
        for (const d of knownDims) {
            const k = `${d.width}×${d.height}`;
            sizeCounts.set(k, (sizeCounts.get(k) || 0) + 1);
        }
        if (sizeCounts.size > 1) {
            const summary = [...sizeCounts.entries()]
                .map(([sz, n]) => `${n}×${sz}`)
                .join(', ');
            addLog(`Image dimensions vary (${summary}). Center-cropping all frames to ${firstWidth}×${firstHeight}.`);
        }

        // Detect crop region using GPU (loading frames on-demand)
        const MIN_SIZE_FOR_CROP = 300;
        let cropRegion = null;

        if (firstWidth >= MIN_SIZE_FOR_CROP && firstHeight >= MIN_SIZE_FOR_CROP) {
            addLog(`Frame size ${firstWidth}x${firstHeight} qualifies for auto-crop`);

            // Sample frames for crop detection
            emit('set-caption', 'Detecting planet position...');
            // Target ~10% of images, min 2, cap 50.
            const targetSampleCount = Math.max(2, Math.min(50, Math.ceil(frameCount / 10)));
            const sampleInterval = Math.max(1, Math.floor(frameCount / targetSampleCount));
            const sampleIndices = [];
            for (let i = 0; i < frameCount && sampleIndices.length < targetSampleCount; i += sampleInterval) {
                sampleIndices.push(i);
            }

            addLog(`Sampling ${sampleIndices.length} images for crop detection...`);

            // Dynamic batch size based on frame dimensions to stay under GPU memory limit.
            // Floor is 1 (not 4): very large frames must be able to process alone,
            // otherwise 4×384MB batches blow past mobile GPU buffer caps and every
            // frame allocation fails silently ("no valid frames").
            const frameBytes = firstWidth * firstHeight * 16; // Float32 RGBA = 16 bytes/pixel
            const targetBatchMemory = 512 * 1024 * 1024; // 512MB
            // A batch of two on a phone means the frames are enormous: the 512MB
            // budget only admits two at roughly 12MP, which is a phone-camera
            // photo, and 390MB in flight before the accumulator exists is most
            // of what a Safari tab gets. Job 01o1eas0 died exactly there.
            //
            // Only that case drops to one. Batches that are small because the
            // IMAGES are small keep their size, so stacks that work today do
            // not get a second round trip per frame for nothing.
            const batchMemoryIsMobile = typeof navigator !== 'undefined' && /Android|iPhone|iPad|iPod/i.test(navigator.userAgent);
            let BATCH_SIZE = Math.max(1, Math.min(32, Math.floor(targetBatchMemory / frameBytes)));
            const batchHalvedForMobile = batchMemoryIsMobile && BATCH_SIZE === 2;
            if (batchHalvedForMobile) BATCH_SIZE = 1;
            addLog(`Crop detection: ${BATCH_SIZE} image${BATCH_SIZE === 1 ? '' : 's'} at a time (${Math.round(frameBytes / 1048576)}MB each${batchHalvedForMobile ? ', one at a time on mobile' : ''}), low-res crop detect ${getLowResCropDetect() ? 'on' : 'off'}`);
            let canCropCount = 0;
            const detectedCenters = [];
            const detectedSizes = [];
            // Retain the sharpest sample's RGBA to seed a crop-detection preview.
            let bestSample = null;  // { data, width, height, index, sharpness, bounds }

            // Prefetch first batch
            let nextBatchPromise = loadBatchParallel(sampleIndices.slice(0, BATCH_SIZE));

            for (let batchStart = 0; batchStart < sampleIndices.length; batchStart += BATCH_SIZE) {
                const batchEnd = Math.min(batchStart + BATCH_SIZE, sampleIndices.length);

                // Wait for current batch (already loading or prefetched)
                const batchFrames = await nextBatchPromise;

                // Start loading next batch while GPU processes current
                const nextStart = batchEnd;
                if (nextStart < sampleIndices.length) {
                    const nextEnd = Math.min(nextStart + BATCH_SIZE, sampleIndices.length);
                    nextBatchPromise = loadBatchParallel(sampleIndices.slice(nextStart, nextEnd));
                }

                if (batchFrames.length > 0) {
                    // keepFrames: bestSample below copies batchFrames[j].data.
                    const results = await analyzeRgbaBatchGpu(batchFrames, firstWidth, firstHeight, { keepFrames: true });

                    for (let j = 0; j < results.length; j++) {
                        const result = results[j];
                        const boundsSize = result.bounds
                            ? (result.bounds.size || Math.max(result.bounds.width, result.bounds.height))
                            : 0;
                        if (result.bounds && boundsSize >= MIN_BOUNDS_SIZE) {
                            canCropCount++;
                            detectedCenters.push({ x: result.bounds.centroidX, y: result.bounds.centroidY });
                            detectedSizes.push(boundsSize);
                            const sharpness = result.sharpness || 0;
                            if (!bestSample || sharpness > bestSample.sharpness) {
                                // Copy the RGBA — batchFrames drops out of scope next iteration.
                                bestSample = {
                                    data: new Uint8ClampedArray(batchFrames[j].data),
                                    width: batchFrames[j].width,
                                    height: batchFrames[j].height,
                                    index: batchFrames[j].index,
                                    sharpness,
                                    bounds: result.bounds,
                                };
                            }
                        }
                    }
                }

                emit('update-loading', {
                    progress: 10 + (batchEnd / sampleIndices.length) * 20,
                    current: batchEnd,
                    total: sampleIndices.length
                });
            }

            const cropThreshold = sampleIndices.length * 0.5;
            if (canCropCount >= cropThreshold && detectedSizes.length > 0) {
                const sortedSizes = [...detectedSizes].sort((a, b) => a - b);
                const medianSize = sortedSizes[Math.floor(sortedSizes.length / 2)];
                const marginMultiplier = 1 + (cropMarginPercent / 100);
                const desiredSize = Math.ceil(medianSize * marginMultiplier / 2) * 2;
                const maxAllowedSize = Math.min(firstWidth, firstHeight);

                // Calculate median center position
                const sortedX = detectedCenters.map(c => c.x).sort((a, b) => a - b);
                const sortedY = detectedCenters.map(c => c.y).sort((a, b) => a - b);
                const medianX = sortedX.length > 0 ? sortedX[Math.floor(sortedX.length / 2)] : firstWidth / 2;
                const medianY = sortedY.length > 0 ? sortedY[Math.floor(sortedY.length / 2)] : firstHeight / 2;

                // Surface mode never crops: the target fills the frame, so a crop can
                // only discard real data, and a square crop discards the sides of every
                // non-square capture. Drift is handled by the alignment stage, which
                // already uses a wider search radius in surface mode.
                if (surfaceMode) {
                    addLog(`Surface mode: no crop, stacking the full ${firstWidth}x${firstHeight} frame`);
                } else if (desiredSize >= maxAllowedSize) {
                    addLog(`Skipping crop: desired ${desiredSize}px exceeds frame ${maxAllowedSize}px. Stacking alignment will handle centering.`);
                } else if (detectedCenters.length > 0) {
                    cropRegion = {
                        size: desiredSize,
                        referenceCenter: { x: medianX, y: medianY },
                        medianObjectSize: medianSize
                    };
                    addLog(`Detected crop size: ${desiredSize}x${desiredSize}, median object size: ${Math.round(medianSize)}, margin: ${cropMarginPercent}%`);
                } else {
                    cropRegion = { size: desiredSize, medianObjectSize: medianSize };
                    addLog(`Detected crop size: ${desiredSize}x${desiredSize}, median object size: ${Math.round(medianSize)}, margin: ${cropMarginPercent}%`);
                }
            } else {
                addLog(`Only ${canCropCount}/${sampleIndices.length} images can be cropped. Skipping auto-crop.`);

                // If almost no frames had a compact target, this isn't planetary
                // content — surface a clear error instead of stacking landscape
                // photos into garbage. Skip in Surface mode: sun/moon closeups
                // legitimately have no compact target.
                if (!surfaceMode && canCropCount < sampleIndices.length * 0.1) {
                    addLog(NO_TARGET_MESSAGE);
                    emit('upload-error', NO_TARGET_MESSAGE);
                    emit('stack-failed', { component: 'useImageReader', reason: 'no compact target detected', details: { canCropCount, sampleCount: sampleIndices.length } });
                    emit('stop-loading');
                    return;
                }
            }

            // Publish an initial best-frame preview from the sharpest sample so
            // the "Sharpest Frame" panel populates as soon as crop detection
            // finishes, before per-frame ranking begins. Fire-and-forget.
            if (bestSample) {
                (async () => {
                    try {
                        let previewData, previewSize;
                        if (cropRegion?.size) {
                            const size = cropRegion.size;
                            const cx = bestSample.bounds.centroidX;
                            const cy = bestSample.bounds.centroidY;
                            const startX = Math.max(0, Math.min(bestSample.width - size, Math.floor(cx - size / 2)));
                            const startY = Math.max(0, Math.min(bestSample.height - size, Math.floor(cy - size / 2)));
                            previewData = new Uint8ClampedArray(size * size * 4);
                            for (let y = 0; y < size; y++) {
                                const srcOff = ((startY + y) * bestSample.width + startX) * 4;
                                previewData.set(bestSample.data.subarray(srcOff, srcOff + size * 4), y * size * 4);
                            }
                            previewSize = size;
                        } else {
                            previewData = bestSample.data;
                            previewSize = null;
                        }
                        const w = previewSize || bestSample.width;
                        const h = previewSize || bestSample.height;
                        const canvas = new OffscreenCanvas(w, h);
                        canvas.getContext('2d').putImageData(new ImageData(previewData, w, h), 0, 0);
                        const blob = await canvas.convertToBlob({ type: 'image/png' });
                        emit('best-frame-updated', {
                            index: bestSample.index,
                            sharpness: bestSample.sharpness,
                            width: w,
                            height: h,
                            centerX: bestSample.bounds.centroidX,
                            centerY: bestSample.bounds.centroidY,
                            blob,
                        });
                    } catch (e) {
                        console.warn('[ImageReader] Crop-detection preview failed:', e);
                    }
                })();
            }
        }

        emit('stack-step', 'crop_detected');

        // Second pass: GPU analyze (loading frames on-demand)
        emit('set-caption', cropRegion ? 'Cropping and analyzing images' : 'Analyzing images');

        // Dynamic batch size based on frame dimensions to stay under GPU memory limit.
        // Floor is 1 (see note in crop-detection pass above).
        const analyzeFrameBytes = firstWidth * firstHeight * 16; // Float32 RGBA
        const analyzeTargetMemory = 512 * 1024 * 1024; // 512MB
        // Same rule as the crop-detection pass above: a batch of two on a phone
        // means roughly 12MP frames, and only that case drops to one.
        const analyzeIsMobile = typeof navigator !== 'undefined' && /Android|iPhone|iPad|iPod/i.test(navigator.userAgent);
        let ANALYZE_BATCH_SIZE = Math.max(1, Math.min(32, Math.floor(analyzeTargetMemory / analyzeFrameBytes)));
        const analyzeHalvedForMobile = analyzeIsMobile && ANALYZE_BATCH_SIZE === 2;
        if (analyzeHalvedForMobile) ANALYZE_BATCH_SIZE = 1;
        addLog(`Analysis: ${ANALYZE_BATCH_SIZE} image${ANALYZE_BATCH_SIZE === 1 ? '' : 's'} at a time (${Math.round(analyzeFrameBytes / 1048576)}MB each${analyzeHalvedForMobile ? ', one at a time on mobile' : ''}), crop detection ran at 1/${lastAnalyzeFactor} scale`);
        const frameCenters = new Map(); // Store centers for frameReReader
        let completedFrames = 0;

        // Generate all valid indices upfront (excludes failed FFmpeg conversions)
        const allIndices = [];
        for (let i = 0; i < frameCount; i++) {
            if (!failedIndices.has(i)) allIndices.push(i);
        }

        // Prefetch first batch (position-based slicing on allIndices)
        let nextBatchPromise = loadBatchParallel(allIndices.slice(0, ANALYZE_BATCH_SIZE));

        for (let pos = 0; pos < allIndices.length; pos += ANALYZE_BATCH_SIZE) {
            const posEnd = Math.min(pos + ANALYZE_BATCH_SIZE, allIndices.length);

            // Wait for current batch (already loading or prefetched)
            const batchFrames = await nextBatchPromise;
            const batchIndices = batchFrames.map(f => f.index);

            // Start loading next batch while GPU processes current
            if (posEnd < allIndices.length) {
                const nextPosEnd = Math.min(posEnd + ANALYZE_BATCH_SIZE, allIndices.length);
                nextBatchPromise = loadBatchParallel(allIndices.slice(posEnd, nextPosEnd));
            }

            if (batchFrames.length === 0) {
                continue;
            }

            try {
                if (cropRegion) {
                    // First get bounds to find centers
                    // keepFrames: framesToCrop below is built from batchFrames and
                    // passed on to cropAndAnalyzeRgbaGpu, which does hand them over.
                    const boundsResults = await analyzeRgbaBatchGpu(batchFrames, firstWidth, firstHeight, { keepFrames: true });

                    // Filter and prepare for crop
                    const framesToCrop = [];
                    const centers = [];
                    const cropIndices = [];

                    for (let j = 0; j < boundsResults.length; j++) {
                        const result = boundsResults[j];
                        const frameIdx = batchIndices[j];

                        if (!result.bounds) {
                            skippedFrames++;
                            completedFrames++;
                            continue;
                        }

                        // Check cut-off - skip for Sun/Moon
                        if (!surfaceMode) {
                            const margin = Math.max(firstWidth, firstHeight) * 0.01;
                            if (result.bounds.x < margin || result.bounds.y < margin ||
                                result.bounds.x + result.bounds.width > firstWidth - margin ||
                                result.bounds.y + result.bounds.height > firstHeight - margin) {
                                cutOffFrames++;
                                completedFrames++;
                                continue;
                            }
                        }

                        // Check oversized. The spread is tallied for every frame
                        // that gets this far, accepted or not, so the summary says
                        // what the distribution looks like and not just how many
                        // fell the wrong side of the line.
                        if (cropRegion.medianObjectSize) {
                            const size = Math.max(result.bounds.width, result.bounds.height);
                            sizeSpread.add(size / cropRegion.medianObjectSize);
                            if (size / cropRegion.medianObjectSize > 1.3) {
                                oversizedFrames++;
                                completedFrames++;
                                continue;
                            }
                        }

                        const center = { x: result.bounds.centroidX, y: result.bounds.centroidY };
                        framesToCrop.push(batchFrames[j]);
                        centers.push(center);
                        cropIndices.push(frameIdx);
                        frameCenters.set(frameIdx, center);
                    }

                    if (framesToCrop.length > 0) {
                        // GPU crop + analyze (metadataOnly=true for two-pass)
                        const cropResults = await cropAndAnalyzeRgbaGpu(
                            framesToCrop, firstWidth, firstHeight, cropRegion.size, centers, true
                        );

                        const prevBest = bestFrameSoFar;

                        for (let k = 0; k < cropResults.length; k++) {
                            const gpuResult = cropResults[k];
                            const frameIdx = cropIndices[k];
                            const center = centers[k];

                            const currentFrame = {
                                sharpness: gpuResult.sharpness,
                                width: cropRegion.size,
                                height: cropRegion.size,
                                index: frameIdx,
                                centerX: center.x,
                                centerY: center.y,
                                circularity: gpuResult.circularity || 0
                                // NO float32Buffer - will be re-read during stacking
                            };

                            rankFrame(currentFrame);

                            // Create preview blob if this became new best
                            if (bestFrameSoFar === currentFrame && prevBest !== currentFrame && gpuResult.uint8Buffer) {
                                try {
                                    const uint8Data = new Uint8ClampedArray(gpuResult.uint8Buffer);
                                    const imageData = new ImageData(uint8Data, cropRegion.size, cropRegion.size);
                                    const canvas = new OffscreenCanvas(cropRegion.size, cropRegion.size);
                                    const ctx = canvas.getContext('2d');
                                    ctx.putImageData(imageData, 0, 0);
                                    currentFrame.blob = await canvas.convertToBlob({ type: 'image/png' });
                                    emit('best-frame-updated', currentFrame);
                                } catch (e) {
                                    console.warn('Failed to create preview:', e);
                                }
                            }

                            completedFrames++;
                        }
                    }
                } else {
                    // No crop - analyze full frames
                    const results = await analyzeRgbaBatchGpu(batchFrames, firstWidth, firstHeight);

                    for (let j = 0; j < results.length; j++) {
                        const result = results[j];
                        const frameIdx = batchIndices[j];

                        const currentFrame = {
                            sharpness: result.sharpness || 0,
                            width: firstWidth,
                            height: firstHeight,
                            index: frameIdx,
                            centerX: firstWidth / 2,
                            centerY: firstHeight / 2,
                            circularity: result.circularity || 0
                        };

                        frameCenters.set(frameIdx, { x: firstWidth / 2, y: firstHeight / 2 });
                        rankFrame(currentFrame);
                        completedFrames++;
                    }
                }
            } catch (error) {
                addLog(`GPU batch error: ${error.message}`);
                completedFrames += batchFrames.length;
            }

            emit('update-loading', {
                progress: 30 + (completedFrames / frameCount) * 70,
                current: completedFrames,
                total: frameCount
            });

            if (bestFrameSoFar && completedFrames % 50 === 0) {
                emit('best-frame-updated', bestFrameSoFar);
            }
        }

        const skipMsgs = [];
        if (cutOffFrames > 0) skipMsgs.push(`${cutOffFrames} cut-off`);
        if (oversizedFrames > 0) skipMsgs.push(`${oversizedFrames} oversized`);
        const spreadLine = sizeSpread.summary();
        if (spreadLine) addLog(spreadLine);
        if (skippedFrames > 0) skipMsgs.push(`${skippedFrames} no-bounds`);
        const skippedMsg = skipMsgs.length > 0 ? ` (${skipMsgs.join(', ')})` : '';
        addLog(`Analyzed ${frameCount} images. Valid: ${allAnalyzedFrames.length || bestFramesForStacking.length}${skippedMsg}`);

        // Create frameReReader for two-pass stacking (re-reads files on demand)
        const frameReReader = {
            fileType: 'image',
            files,
            rgbaCache,
            frameCenters,
            cropRegion,
            srcWidth: firstWidth,
            srcHeight: firstHeight,

            // Re-read a frame and return RGBA data for stacking
            async getFrame(frameIndex) {
                const center = this.frameCenters.get(frameIndex);
                if (!center) return null;

                try {
                    let rgba;
                    if (this.rgbaCache.has(frameIndex)) {
                        // FFmpeg files are kept in memory
                        rgba = this.rgbaCache.get(frameIndex);
                    } else {
                        // Native/TIFF files are re-read from File
                        const file = this.files[frameIndex];
                        if (!file) return null;
                        if (isTiffFile(file)) {
                            rgba = await decodeTiffToRgba(file);
                        } else {
                            rgba = await decodeFileToRgba(file);
                        }
                    }

                    if (rgba.width !== this.srcWidth || rgba.height !== this.srcHeight) {
                        rgba = centerCropRgba(rgba, this.srcWidth, this.srcHeight);
                    }

                    return {
                        data: rgba.data,
                        width: rgba.width,
                        height: rgba.height,
                        centerX: center.x,
                        centerY: center.y
                    };
                } catch (e) {
                    console.warn(`Failed to re-read frame ${frameIndex}:`, e);
                    return null;
                }
            },

            // Render a PNG preview for QualitySelector on demand. Uses the
            // same on-disk re-read path as stacking, then crops around the
            // frame's detected center (matching the cropRegion applied during
            // stacking).
            async getPreviewBlob(frame) {
                try {
                    const frameData = await this.getFrame(frame.index);
                    if (!frameData) return null;

                    const canvas = new OffscreenCanvas(frameData.width, frameData.height);
                    const ctx = canvas.getContext('2d');
                    const imageData = new ImageData(
                        new Uint8ClampedArray(frameData.data.buffer, frameData.data.byteOffset, frameData.data.length),
                        frameData.width, frameData.height
                    );
                    ctx.putImageData(imageData, 0, 0);

                    if (this.cropRegion && Number.isFinite(frame.centerX) && Number.isFinite(frame.centerY)) {
                        const size = this.cropRegion.size;
                        const cropX = Math.max(0, Math.min(frameData.width - size, Math.round(frame.centerX - size / 2)));
                        const cropY = Math.max(0, Math.min(frameData.height - size, Math.round(frame.centerY - size / 2)));
                        const cropped = new OffscreenCanvas(size, size);
                        const cctx = cropped.getContext('2d');
                        cctx.drawImage(canvas, cropX, cropY, size, size, 0, 0, size, size);
                        return await cropped.convertToBlob({ type: 'image/png' });
                    }
                    return await canvas.convertToBlob({ type: 'image/png' });
                } catch (e) {
                    console.warn('getPreviewBlob (image) failed:', e);
                    return null;
                }
            }
        };

        // Manual threshold mode
        if (manualThreshold) {
            const allFramesSorted = [...allAnalyzedFrames].sort((a, b) => b.sharpness - a.sharpness);
            addLog(`Ready for manual threshold selection with ${allFramesSorted.length} frames`);
            emit('quality-selection-ready', {
                frames: allFramesSorted,
                workers: null, // Not using CPU workers
                useWebGPU: true,
                drizzleScale,
                frameReReader
            });
            return;
        }

        // Automatic stacking. Stacker accumulates in Float32 regardless of
        // input bit-depth, so 8-bit source frames (PNG/JPG) still produce a
        // 16-bit-precision stacked result — averaging N frames adds ~log2(N)
        // effective bits over any single input.
        addLog(`Stacking ${bestFramesForStacking.length} frames (Float32 accumulator, 16-bit output)...`);
        const stackResult = await stackFramesLocally(bestFramesForStacking, null, drizzleScale, true, frameReReader, surfaceMode);

        // Cleanup
        gpuWorker.terminate();
        gpuWorker = null;
        gpuReady = false;
        maxBatchCache.clear();

        if (stackResult && stackResult.blob) {
            addLog('GPU stacking complete');
            emit('stacked-image-ready', {
                blob: stackResult.blob,
                float32Data: stackResult.float32Data,
                width: stackResult.width,
                height: stackResult.height
            });
        } else {
            const allCutOff = cutOffFrames > 0 && cutOffFrames >= frameCount * 0.9;
            const errorMsg = (allCutOff && !surfaceMode)
                ? NO_TARGET_MESSAGE
                : 'Stacking failed - no valid frames';
            addLog(errorMsg);
            emit('upload-error', errorMsg);
            emit('stack-failed', { component: 'useImageReader', reason: 'no valid frames', details: { cutOffFrames, skippedFrames, oversizedFrames, frameCount } });
            emit('stop-loading');
        }
    }

    return { readImageFiles };
}
