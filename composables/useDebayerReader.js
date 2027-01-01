/**
 * useDebayerReader.js - Unified processing for demosaicing formats
 *
 * Handles all file formats that need Bayer demosaicing:
 * - SER files (via useSerParser)
 * - Raw Bayer AVI files (via useAviParser)
 * - FITS files (future, via useFitsParser)
 *
 * Two-phase processing architecture:
 * - Phase 1 (Analysis): Fast analysis to find best frames
 * - Phase 2 (Stacking): High-quality VNG demosaic for stacking
 *
 * Memory-efficient: stores only metadata during analysis, re-reads frames for stacking.
 */

// Bounds smaller than this are edge noise or hot pixels, not a stackable target.
const MIN_BOUNDS_SIZE = 8;

const NO_TARGET_MESSAGE = 'No planet or moon detected in your images. eise.app is a planetary stacker, so try images that show a bright, compact target. If you\'re imaging the surface of the Sun or Moon (where the target fills the frame), enable Surface mode.';

import { useEventBus } from '@/composables/eventBus';
import { useWorkerUrl } from '@/composables/useWorkerUrl';
import { useStacker } from '@/composables/useStacker';
import { reportError, UserError } from '@/composables/useSentryReporting';

// Import parser helpers for Bayer pattern conversion
import { getGpuBayerPattern as serGetGpuBayerPattern, isRgbColor, SER_COLOR_BGR } from '@/composables/useSerParser';
import { opencvToGpuPattern } from '@/composables/useAviParser';
import { packRgb8ToRgba, packRgb16ToRgba } from '@/composables/rgbSerPacking';
import { useProcessingState } from '@/composables/useProcessingState';
import { useDesktopSettings } from '@/composables/useDesktopSettings';

/**
 * Map OpenCV Bayer pattern names to GPU shader pattern indices
 */
function bayerChoiceToGpuPattern(bayerChoice) {
    const mapping = {
        'COLOR_BayerBG2RGB': 0,  // RGGB
        'COLOR_BayerBG2BGR': 0,
        'COLOR_BayerRG2RGB': 1,  // BGGR
        'COLOR_BayerRG2BGR': 1,
        'COLOR_BayerGB2RGB': 2,  // GRBG
        'COLOR_BayerGB2BGR': 2,
        'COLOR_BayerGR2RGB': 3,  // GBRG
        'COLOR_BayerGR2BGR': 3,
        'MONO': -1
    };
    return mapping[bayerChoice] ?? -1;
}

/**
 * Simple bilinear demosaic for preview (CPU fallback)
 */
function demosaicBayerToRgba(src, rgba, width, height, bayerChoice) {
    const pattern = bayerChoice.includes('BG') ? 'RGGB' :
                    bayerChoice.includes('RG') ? 'BGGR' :
                    bayerChoice.includes('GB') ? 'GRBG' :
                    bayerChoice.includes('GR') ? 'GBRG' : 'RGGB';

    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            const i = y * width + x;
            const j = i * 4;
            const raw = src[i];
            const px = x % 2, py = y % 2;
            let r, g, b;

            const getPixel = (dx, dy) => {
                const nx = Math.max(0, Math.min(width - 1, x + dx));
                const ny = Math.max(0, Math.min(height - 1, y + dy));
                return src[ny * width + nx];
            };

            if (pattern === 'RGGB') {
                if (px === 0 && py === 0) { r = raw; g = (getPixel(1, 0) + getPixel(0, 1)) >> 1; b = getPixel(1, 1); }
                else if (px === 1 && py === 1) { r = getPixel(-1, -1); g = (getPixel(-1, 0) + getPixel(0, -1)) >> 1; b = raw; }
                else if (px === 1 && py === 0) { r = getPixel(-1, 0); g = raw; b = getPixel(0, 1); }
                else { r = getPixel(0, -1); g = raw; b = getPixel(1, 0); }
            } else if (pattern === 'BGGR') {
                if (px === 0 && py === 0) { b = raw; g = (getPixel(1, 0) + getPixel(0, 1)) >> 1; r = getPixel(1, 1); }
                else if (px === 1 && py === 1) { b = getPixel(-1, -1); g = (getPixel(-1, 0) + getPixel(0, -1)) >> 1; r = raw; }
                else if (px === 1 && py === 0) { b = getPixel(-1, 0); g = raw; r = getPixel(0, 1); }
                else { b = getPixel(0, -1); g = raw; r = getPixel(1, 0); }
            } else if (pattern === 'GBRG') {
                if (px === 0 && py === 0) { b = getPixel(1, 0); g = raw; r = getPixel(0, 1); }
                else if (px === 1 && py === 1) { b = getPixel(0, -1); g = raw; r = getPixel(-1, 0); }
                else if (px === 1 && py === 0) { b = raw; g = (getPixel(-1, 0) + getPixel(0, 1)) >> 1; r = getPixel(-1, 1); }
                else { b = getPixel(1, -1); g = (getPixel(1, 0) + getPixel(0, -1)) >> 1; r = raw; }
            } else { // GRBG
                if (px === 0 && py === 0) { r = getPixel(1, 0); g = raw; b = getPixel(0, 1); }
                else if (px === 1 && py === 1) { r = getPixel(0, -1); g = raw; b = getPixel(-1, 0); }
                else if (px === 1 && py === 0) { r = raw; g = (getPixel(-1, 0) + getPixel(0, 1)) >> 1; b = getPixel(-1, 1); }
                else { r = getPixel(1, -1); g = (getPixel(1, 0) + getPixel(0, -1)) >> 1; b = raw; }
            }

            rgba[j] = r;
            rgba[j + 1] = g;
            rgba[j + 2] = b;
            rgba[j + 3] = 255;
        }
    }
}

/**
 * Auto-stretch RGBA to use full 0-255 range
 */
function autoStretchRgba(rgba) {
    let min = 255, max = 0;
    for (let i = 0; i < rgba.length; i += 4) {
        for (let c = 0; c < 3; c++) {
            const v = rgba[i + c];
            if (v < min) min = v;
            if (v > max) max = v;
        }
    }
    if (max <= min) return;
    const scale = 255 / (max - min);
    for (let i = 0; i < rgba.length; i += 4) {
        for (let c = 0; c < 3; c++) {
            rgba[i + c] = Math.round((rgba[i + c] - min) * scale);
        }
    }
}

/**
 * Compute a pre-crop region from detected bounds with generous margin
 * Margin ensures planet won't be cut off by GPU detection
 * @param {Array} bounds - Array of detected bounds from GPU
 * @param {number} srcWidth - Original frame width
 * @param {number} srcHeight - Original frame height
 * @param {number} marginFactor - Margin multiplier (e.g., 2.0 = 2x planet size)
 * @returns {Object|null} - {x, y, width, height} or null if no valid bounds
 */
export function computePreCropRegion(bounds, srcWidth, srcHeight, marginFactor = 1.5) {
    // Filter valid bounds (not cut-off, has size)
    const validBounds = bounds.filter(b => b && !b.cutOff && b.width > 0);
    if (validBounds.length === 0) return null;

    // Find the bounding box of all detected objects
    let minX = srcWidth, minY = srcHeight, maxX = 0, maxY = 0;
    let maxSize = 0;
    for (const b of validBounds) {
        minX = Math.min(minX, b.x);
        minY = Math.min(minY, b.y);
        maxX = Math.max(maxX, b.x + b.width);
        maxY = Math.max(maxY, b.y + b.height);
        maxSize = Math.max(maxSize, b.size || Math.max(b.width, b.height));
    }

    // Add margin based on detected object size
    const margin = Math.ceil(maxSize * marginFactor);
    const x = Math.max(0, minX - margin);
    const y = Math.max(0, minY - margin);
    const width = Math.min(srcWidth - x, maxX - minX + margin * 2);
    const height = Math.min(srcHeight - y, maxY - minY + margin * 2);

    return { x, y, width, height };
}

/**
 * Create a debayer reader instance for processing demosaic formats
 */
export function useDebayerReader() {
    const { addLog, emit, on } = useEventBus();
    const { workerUrl } = useWorkerUrl();
    const { stackFramesLocally } = useStacker();

    // File and parser
    let file = null;
    let parser = null;
    let metadata = null;

    // GPU worker
    let gpuWorker = null;
    let gpuWorkerReady = false;
    let gpuInitFailed = false;

    // Pre-crop worker (runs in parallel with GPU on separate CPU core)
    let preCropWorker = null;
    let preCropRequestId = 0;

    // Processing state
    let bayerChoice = 'MONO';
    let bayerPattern = -1;
    let scaleFactor = 1;
    let cancelled = false;
    let isRgbPassthrough = false;  // true for SER colorID 100 (RGB) or 101 (BGR)
    let loggedFrameStats = false;  // see readFrame: one-shot levels report
    let isBgr = false;             // true for SER colorID 101 (BGR) - swap R/B channels

    // SER colorIDs 8-11 name the Bayer pattern outright (RGGB/GRBG/GBRG/BGGR),
    // and other parsers fill metadata.bayerPattern when the container declares
    // one. Anything else reaching this path - MONO-tagged raw that is really
    // Bayer, unknown colorID - is a guess, and that is when the picker earns
    // its place.
    const SER_EXPLICIT_BAYER_IDS = [8, 9, 10, 11];

    // The badge on the file card. Industry CFA names (RGGB...), not OpenCV's
    // inverted ones — the card is read by people, not by cv.cvtColor. Indexed
    // by the GPU pattern, which is the one value every path keeps in sync.
    const GPU_PATTERN_NAMES = ['RGGB', 'BGGR', 'GRBG', 'GBRG'];
    function publishColorProfile() {
        const { setSourceColorProfile } = useProcessingState();
        if (isRgbPassthrough) {
            setSourceColorProfile(isBgr ? 'BGR' : 'RGB');
            return;
        }
        setSourceColorProfile(GPU_PATTERN_NAMES[bayerPattern] || 'MONO');
    }

    function hasDeclaredBayerPattern() {
        if (SER_EXPLICIT_BAYER_IDS.includes(metadata?.colorID)) return true;
        const declared = metadata?.bayerPattern?.opencv;
        return !!declared && declared !== 'MONO';
    }

    // Cancel processing and terminate workers
    function cancelProcessing() {
        cancelled = true;
        addLog('[DebayerReader] Cancelling processing...');

        // Terminate GPU worker
        if (gpuWorker) {
            try { gpuWorker.terminate(); } catch (e) { /* ignore */ }
            gpuWorker = null;
            gpuWorkerReady = false;
        }

        // Terminate pre-crop worker
        if (preCropWorker) {
            try { preCropWorker.terminate(); } catch (e) { /* ignore */ }
            preCropWorker = null;
        }

        addLog('[DebayerReader] Workers terminated');
    }

    // Listen for cancel event from UI
    on('cancel-processing', cancelProcessing);

    /**
     * Initialize reader with file and parser
     */
    async function init(inputFile, inputParser, options = {}) {
        console.log('[useDebayerReader] init called - using NEW unified reader');

        file = inputFile;
        parser = inputParser;
        metadata = parser.getMetadata();
        scaleFactor = metadata.scaleFactor || 1;

        // Get initial Bayer pattern from metadata
        bayerChoice = metadata.bayerPattern?.opencv || 'MONO';
        bayerPattern = metadata.bayerPattern?.gpu ?? -1;

        // Detect RGB/BGR passthrough (no demosaicing needed)
        isRgbPassthrough = metadata.isRgbPassthrough || isRgbColor(metadata.colorID) || false;
        isBgr = metadata.isBgr || metadata.colorID === SER_COLOR_BGR || false;
        if (isRgbPassthrough) {
            bayerChoice = 'MONO';
            bayerPattern = -1;
        }

        addLog(`[DebayerReader] Initialized: ${metadata.width}x${metadata.height}, ${metadata.frameCount} frames`);
        if (isRgbPassthrough) {
            addLog(`[DebayerReader] ${isBgr ? 'BGR' : 'RGB'} format: passthrough mode (no demosaicing)`);
        } else {
            addLog(`[DebayerReader] Bayer pattern: ${bayerChoice} (GPU index: ${bayerPattern})`);
        }
        publishColorProfile();

        // Log detailed SER header info
        const colorNames = {
            0: 'MONO',
            8: 'RGGB',
            9: 'GRBG',
            10: 'GBRG',
            11: 'BGGR',
            100: 'RGB',
            101: 'BGR'
        };
        const colorName = colorNames[metadata.colorID] || `Unknown (${metadata.colorID})`;
        addLog(`─── SER File Details ───`);
        addLog(`Resolution: ${metadata.width} x ${metadata.height}`);
        addLog(`Frames: ${metadata.frameCount}`);
        const totalBytesPerPixel = (metadata.bytesPerPixel || 1) * (metadata.channels || 1);
        addLog(`Bit depth: ${metadata.pixelDepth}-bit (${totalBytesPerPixel} bytes/pixel)`);
        addLog(`Color format: ${colorName} (colorID: ${metadata.colorID})`);
        addLog(`Endianness: ${metadata.littleEndian ? 'Little-endian' : 'Big-endian'}`);
        if (metadata.scaleFactor && metadata.scaleFactor > 1) {
            addLog(`16-bit scale factor: ${metadata.scaleFactor}x`);
        }
        if (metadata.observer) addLog(`Observer: ${metadata.observer}`);
        if (metadata.instrument) addLog(`Instrument: ${metadata.instrument}`);
        if (metadata.telescope) addLog(`Telescope: ${metadata.telescope}`);
        addLog(`────────────────────────`);

        return metadata;
    }

    /**
     * Initialize GPU worker
     */
    let gpuInitFailReason = null;

    async function initGpuWorker() {
        if (gpuWorker && gpuWorkerReady) return true;
        if (gpuInitFailed) return false;

        gpuWorker = new Worker(workerUrl('/webgpu_analyze_worker.js'), { type: 'module' });

        // The GPU worker already posts device-lost-recovering / device-recovered,
        // and useWebGpuAnalyzeWorker.js has listened for them since the step was
        // added. This reader did not, so a device loss on SER, raw AVI and camera RAW produced the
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


        return new Promise((resolve) => {
            const timeout = setTimeout(() => {
                gpuInitFailReason = 'Worker initialization timed out after 10s';
                addLog(`[DebayerReader] ${gpuInitFailReason}`);
                reportError(new Error(gpuInitFailReason), { component: 'useDebayerReader', action: 'initGpuWorker' });
                gpuWorker.terminate();
                gpuWorker = null;
                gpuInitFailed = true;
                resolve(false);
            }, 10000);

            gpuWorker.onmessage = (e) => {
                if (!e.data) {
                    clearTimeout(timeout);
                    gpuInitFailReason = 'GPU worker crashed (null message)';
                    addLog(`[DebayerReader] ${gpuInitFailReason}`);
                    reportError(new Error(gpuInitFailReason), { component: 'useDebayerReader', action: 'initGpuWorker' });
                    gpuWorker.terminate();
                    gpuWorker = null;
                    gpuInitFailed = true;
                    resolve(false);
                    return;
                }
                if (e.data.type === 'ready') {
                    clearTimeout(timeout);
                    gpuWorkerReady = true;
                    addLog('[DebayerReader] WebGPU worker ready');
                    resolve(true);
                } else if (e.data.type === 'init-error') {
                    clearTimeout(timeout);
                    gpuInitFailReason = `GPU init-error: ${e.data.error}`;
                    addLog(`[DebayerReader] ${gpuInitFailReason}`);
                    reportError(new Error(gpuInitFailReason), { component: 'useDebayerReader', action: 'initGpuWorker' });
                    gpuWorker.terminate();
                    gpuWorker = null;
                    gpuInitFailed = true;
                    resolve(false);
                }
            };

            gpuWorker.onerror = (event) => {
                clearTimeout(timeout);
                const err = event.error || new Error(event.message || 'GPU worker load error');
                gpuInitFailReason = err.message;
                console.error('[DebayerReader] GPU worker error:', err);
                reportError(err, { component: 'useDebayerReader', action: 'initGpuWorker' });
                gpuWorker.terminate();
                gpuWorker = null;
                gpuInitFailed = true;
                resolve(false);
            };

            gpuWorker.postMessage({ type: 'init' });
        });
    }

    /**
     * Terminate GPU worker
     */
    function terminateGpuWorker() {
        if (gpuWorker) {
            gpuWorker.postMessage({ type: 'cleanup' });
            gpuWorker.terminate();
            gpuWorker = null;
            gpuWorkerReady = false;
        }
    }

    /**
     * One-shot sanity report on the frame the pipeline is about to consume.
     *
     * Everything downstream treats its input as "signal spread across the
     * container": crop detection thresholds a fraction of the range, Tenengrad
     * scores gradients, AP quality needs structure above a brightness floor.
     * A frame that sits at 3% of full scale fails all of them quietly — no
     * exception, no error, just a black stack. This makes that condition
     * readable in one line instead of inferred from the far end.
     */
    function logFrameLevels(frameData, meta) {
        try {
            const buf = frameData instanceof ArrayBuffer ? frameData : (frameData?.buffer || frameData);
            const depth = meta?.pixelDepth > 8 ? 16 : 8;
            const data = depth === 16 ? new Uint16Array(buf) : new Uint8Array(buf);
            const full = depth === 16 ? 65535 : 255;
            if (!data.length) return;

            // Sample rather than sort 25 million values; percentiles this
            // coarse only need to separate "has signal" from "does not".
            const step = Math.max(1, Math.floor(data.length / 200000));
            const vals = [];
            for (let i = 0; i < data.length; i += step) vals.push(data[i]);
            vals.sort((a, b) => a - b);
            const at = (f) => vals[Math.min(vals.length - 1, Math.floor(vals.length * f))];
            const median = at(0.5), p99 = at(0.99), max = vals[vals.length - 1];
            const pct = (v) => `${((100 * v) / full).toFixed(1)}%`;

            addLog(
                `[DebayerReader] Frame levels (${depth}-bit): median ${median} (${pct(median)}) ` +
                `p99 ${p99} (${pct(p99)}) max ${max} (${pct(max)})`
            );

            // p99 is the subject, whatever it is. If even the brightest 1% of
            // the frame is down in the noise, nothing downstream can work.
            if (p99 < full * 0.05) {
                addLog(
                    `[DebayerReader] WARNING: brightest 1% of the frame is only ${pct(p99)} of full scale. ` +
                    `Crop detection, frame scoring and stacking all have nothing to work with — ` +
                    `the black/white levels are wrong, not the sensor data.`
                );
            }
        } catch (e) {
            console.warn('[DebayerReader] Frame level report failed:', e);
        }
    }

    /**
     * Read a single frame from the file.
     * For RGB/BGR SER files, converts packed 3-channel data → RGBA (4 bytes/pixel)
     * so it can be fed directly to the GPU's no-demosaic RGBA path.
     */
    async function readFrame(frameIndex) {
        let frameData;

        if (parser.readFrameScaled) {
            // RGB/BGR used to skip readFrameScaled and do "its own conversion
            // below". That conversion normalised each frame by its own max, so
            // it needed no white point — it invented one per frame. Now that the
            // conversion is a fixed >> 8, the container stretch is what puts
            // sub-16-bit data where >> 8 can see it: a true 12-bit frame peaking
            // at 4095 would otherwise land at 15/255, a black stack.
            // scale16bitData scales every value regardless of position, so it is
            // as correct on an interleaved RGB/BGR frame as on a mosaic.
            frameData = await parser.readFrameScaled(frameIndex);
        } else if (parser.readFrameFlipped) {
            frameData = await parser.readFrameFlipped(frameIndex);
        } else {
            frameData = await parser.readFrame(frameIndex);
        }

        // Report, once, what the rest of the pipeline is being handed. Crop
        // detection, Tenengrad frame scoring, alignment-point quality and the
        // stack itself all consume this buffer, and all of them degrade
        // silently on a frame that never left the bottom few percent of its
        // container — there is no error, just a black stack and bounds that
        // find a hot pixel instead of the planet.
        //
        // RGB/BGR passthrough used to be excluded here, which is why a channel
        // being pinned to pure white on every frame left no trace in the job log
        // at all. The percentiles are just as meaningful on an interleaved frame
        // (they run over all three channels), and this is the path that reduces
        // the 16-bit source to 8-bit, so it is the one most worth reporting.
        if (!loggedFrameStats) {
            loggedFrameStats = true;
            logFrameLevels(frameData, metadata);
        }

        if (isRgbPassthrough) {
            // Convert packed RGB or BGR → RGBA (Uint8, 4 bytes/pixel)
            // The GPU's no-demosaic path expects RGBA: frame.data.length === pixelCount * 4
            const pixelCount = metadata.width * metadata.height;
            const bytesPerChannel = metadata.bytesPerPixel || 1;

            // The packing maths lives in composables/rgbSerPacking.js, which is
            // dependency-free so scripts/rgb-ser-exposure-probe.mjs can test the
            // shipping code under plain Node rather than a copy of it. It
            // decides the exposure every RGB/BGR capture gets stacked at, which
            // is worth guarding: it used to auto-expose each frame to pure
            // white, clipping the dominant channel of every colour capture.
            if (bytesPerChannel === 1) {
                const src = new Uint8Array(frameData instanceof ArrayBuffer ? frameData : frameData.buffer || frameData);
                return packRgb8ToRgba(src, pixelCount, isBgr);
            }
            // readFrame() routes this path through readFrameScaled(), so
            // sub-16-bit data has already been lifted to the full container,
            // which is what packRgb16ToRgba's fixed >> 8 white point requires.
            const src16 = new Uint16Array(frameData instanceof ArrayBuffer ? frameData : frameData.buffer);
            return packRgb16ToRgba(src16, pixelCount, isBgr);
        }

        // Single-channel (Bayer / MONO) path: return as typed array matching bit depth
        // Handle different parser metadata formats (SER: bytesPerPixel/pixelDepth, AVI: bpp)
        const bytesPerPixel = metadata.bytesPerPixel || (metadata.bpp ? metadata.bpp / 8 : (metadata.pixelDepth > 8 ? 2 : 1));
        return bytesPerPixel === 2
            ? new Uint16Array(frameData instanceof ArrayBuffer ? frameData : frameData.buffer)
            : new Uint8Array(frameData instanceof ArrayBuffer ? frameData : frameData.buffer || frameData);
    }

    /**
     * Create frame re-reader object for two-pass stacking
     * This object provides the interface that useStacker expects
     * @param {Object} options - Options from analysis phase
     * @param {Object} options.cropRegion - Crop region { size } or null
     * @param {number} options.analysisStartTime - Start time for timing stats
     */
    function createFrameReReader(options = {}) {
        const { cropRegion = null, analysisStartTime = performance.now() } = options;

        // Build header object from metadata (compatible with what useStacker expects)
        const header = {
            width: metadata.width,
            height: metadata.height,
            // RGB/BGR passthrough always outputs 8-bit RGBA regardless of source bit depth,
            // so signal 8-bit to the stacker so it uses uint8Buffer not float32Buffer.
            pixelDepth: isRgbPassthrough ? 8 : (metadata.pixelDepth || metadata.bpp || 8),
            colorID: metadata.colorID,
        };

        return {
            fileType: 'ser',  // useStacker treats SER and raw Bayer AVI the same way
            header,
            bayerPattern,  // GPU pattern index from module state
            bayerChoice,   // OpenCV pattern name from module state
            cropRegion,
            analysisStartTime,

            /**
             * Re-read a single frame and return raw buffer with center coordinates
             * @param {Object|number} frame - Frame object with index/centerX/centerY, or just index
             * @returns {Promise<{frameBuffer: ArrayBuffer, centerX: number, centerY: number}>}
             */
            async getFrame(frame) {
                const frameIndex = frame.index ?? frame;
                const frameData = await readFrame(frameIndex);

                // Get center from frame object, or use image center as fallback
                const centerX = frame.centerX ?? metadata.width / 2;
                const centerY = frame.centerY ?? metadata.height / 2;

                return {
                    frameBuffer: frameData.buffer,
                    centerX,
                    centerY
                };
            },

            /**
             * Generate color preview blob on-demand (for QualitySelector)
             * @param {Object} frame - Frame object with index, centerX, centerY
             * @returns {Promise<Blob|null>} PNG blob or null on failure
             */
            async getPreviewBlob(frame) {
                try {
                    const frameData = await this.getFrame(frame);
                    if (!frameData) return null;

                    const { width, height } = metadata;
                    let rgba;

                    if (isRgbPassthrough) {
                        // readFrame already converted to 8-bit RGBA — use directly
                        rgba = new Uint8ClampedArray(frameData.frameBuffer);
                    } else {
                        const is16bit = header.pixelDepth > 8;

                        // Handle 16-bit data: read as Uint16Array and scale to 8-bit for CPU demosaic
                        let src;
                        if (is16bit) {
                            const src16 = new Uint16Array(frameData.frameBuffer);
                            src = new Uint8Array(src16.length);
                            // Find max value for scaling (sample for speed)
                            let maxVal = 0;
                            const step = Math.max(1, Math.floor(src16.length / 5000));
                            for (let i = 0; i < src16.length; i += step) {
                                if (src16[i] > maxVal) maxVal = src16[i];
                            }
                            const scale = maxVal > 0 ? 255 / maxVal : 1;
                            for (let i = 0; i < src16.length; i++) {
                                src[i] = Math.min(255, Math.round(src16[i] * scale));
                            }
                        } else {
                            src = new Uint8Array(frameData.frameBuffer);
                        }

                        rgba = new Uint8ClampedArray(width * height * 4);
                        demosaicBayerToRgba(src, rgba, width, height, bayerChoice);
                        autoStretchRgba(rgba);
                    }

                    // Create canvas and render
                    const canvas = new OffscreenCanvas(width, height);
                    const ctx = canvas.getContext('2d');
                    const imageData = new ImageData(rgba, width, height);
                    ctx.putImageData(imageData, 0, 0);

                    // If crop region, extract cropped portion
                    if (cropRegion && frame.centerX !== undefined && frame.centerY !== undefined) {
                        const cropSize = cropRegion.size;
                        const cropX = Math.max(0, Math.min(width - cropSize, Math.round(frame.centerX - cropSize / 2)));
                        const cropY = Math.max(0, Math.min(height - cropSize, Math.round(frame.centerY - cropSize / 2)));

                        const croppedCanvas = new OffscreenCanvas(cropSize, cropSize);
                        const croppedCtx = croppedCanvas.getContext('2d');
                        croppedCtx.drawImage(canvas, cropX, cropY, cropSize, cropSize, 0, 0, cropSize, cropSize);

                        return await croppedCanvas.convertToBlob({ type: 'image/png' });
                    }

                    return await canvas.convertToBlob({ type: 'image/png' });
                } catch (err) {
                    console.error('Preview creation failed:', err);
                    return null;
                }
            }
        };
    }

    /**
     * Analyze frames in batch using GPU
     * @param {boolean} grayOnly - If true, use fast grayscale-only demosaic (no RGBA output)
     */
    async function analyzeFrameBatchGpu(frames, threshold = 0.1, metadataOnly = false, grayOnly = false) {
        if (!gpuWorker || !gpuWorkerReady) {
            throw new Error('GPU worker not initialized');
        }

        const requestId = Date.now() + Math.random();

        return new Promise((resolve, reject) => {
            const handler = (e) => {
                if (!e.data) {
                    gpuWorker.removeEventListener('message', handler);
                    reject(new Error('GPU worker crashed - try reloading the page'));
                    return;
                }
                if (e.data.requestId !== requestId) return;
                gpuWorker.removeEventListener('message', handler);

                if (e.data.type === 'analyze-result') {
                    resolve(e.data.results);
                } else if (e.data.type === 'analyze-error') {
                    reject(new Error(e.data.error));
                }
            };

            gpuWorker.addEventListener('message', handler);
            gpuWorker.postMessage({
                type: 'analyze-batch',
                frames,
                width: metadata.width,
                height: metadata.height,
                bayerPattern,
                threshold,
                requestId,
                metadataOnly,
                grayOnly,
                lowResCropDetect: useProcessingState().getLowResCropDetect(),
            });
        });
    }

    /**
     * Ask the GPU worker how many frames fit in one batch at given dimensions.
     * Returns the full reply, including `deviceCanFit` — see assertGpuCanFitFrame.
     */
    async function getGpuMaxBatchInfo(width, height, bitDepth) {
        return new Promise((resolve, reject) => {
            let timeout;
            const handler = (e) => {
                if (e.data.type === 'max-batch-size') {
                    clearTimeout(timeout);
                    gpuWorker.removeEventListener('message', handler);
                    resolve(e.data);
                }
            };
            gpuWorker.addEventListener('message', handler);
            gpuWorker.postMessage({ type: 'get-max-batch-size', width, height, bitDepth });
            timeout = setTimeout(() => {
                gpuWorker.removeEventListener('message', handler);
                reject(new Error('GPU worker did not respond. Please reload the page and try again.'));
            }, 15000);
        });
    }

    async function getGpuMaxBatchSize(width, height, bitDepth) {
        return (await getGpuMaxBatchInfo(width, height, bitDepth)).maxBatch;
    }

    /**
     * Bail with an actionable message when the device's GPU cannot fit even ONE
     * frame's analysis buffers at these dimensions.
     *
     * get-max-batch-size floors maxBatch at 1 so caller chunk loops terminate,
     * which means "too big for this GPU" is indistinguishable from "fits exactly
     * one" unless you read deviceCanFit. Without this guard we dispatched the
     * batch of 1 anyway and the user got a raw WebGPU string —
     * "momentsPixelBuffer would be 330MB, exceeds device limit 128MB" — which
     * says nothing about what to do next.
     *
     * This matters far more for camera RAW than for SER: astro capture is a few
     * megapixels, but a 24-48MP DSLR/mirrorless frame needs 24 B/px of moments
     * buffer (330MB+) against the 128MB maxStorageBufferBindingSize that mobile
     * Chrome and Safari commonly report.
     *
     * Tagged `source: 'device-capability'` to match the mediabunny reader, so
     * FileUploader's existing handling for that tag applies unchanged.
     */
    async function assertGpuCanFitFrame(width, height, bitDepth) {
        const info = await getGpuMaxBatchInfo(width, height, bitDepth);
        // Judge on what the ANALYSIS passes will do, not on full resolution.
        // They downscale by a device-chosen factor, so most frames that do not
        // fit at source size are still fine — refusing them here is what sent
        // 12MP phone RAW to "open this on a desktop" on a phone that could
        // have analysed it at a quarter of the pixels.
        const canFit = info.deviceCanFitAnalysis ?? info.deviceCanFit;
        if (canFit !== false) return info.maxBatch;

        const mp = (width * height / 1e6).toFixed(1);
        const isMobile = typeof navigator !== 'undefined' && /Android|iPhone|iPad|iPod/i.test(navigator.userAgent);
        const limitMb = Math.round(Math.min(info.maxBufferSize ?? Infinity, info.maxBindingSize ?? Infinity) / 1048576);
        // Suggesting the desktop app to someone already in it is useless advice
        // and reads as an app that doesn't know where it's running. The buffer
        // limit belongs to the hardware either way, so downscaling is all that
        // is left to suggest there.
        const { isElectron } = useDesktopSettings();
        const msg = isMobile
            ? `Your frames are ${width}×${height} (${mp}MP), too large for this mobile GPU (${limitMb}MB per buffer). Open eise.app on a laptop or desktop for files this size.`
            : `Frames are ${width}×${height} (${mp}MP) — a single frame's analysis buffer exceeds this GPU's ${limitMb}MB per-buffer limit. Downscale below ~4000×4000${isElectron.value ? '' : ', or use the desktop app'}.`;
        addLog(msg);
        // UserError so FileUploader renders it as an expected condition rather
        // than a crash, and it stays out of the Sentry error budget — this is a
        // hardware limit, not a bug.
        const err = new UserError(msg);
        err.source = 'device-capability';
        throw err;
    }

    /**
     * Demosaic a single frame to color for preview (with optional cropping)
     * Uses full color demosaic (not grayscale-only)
     * @param {TypedArray} frameData - Raw Bayer frame data
     * @param {number} frameIndex - Frame index
     * @param {Object} cropInfo - Optional crop info { size, centerX, centerY }
     */
    /**
     * Demosaic a single frame for preview, returning both color and grayscale blobs
     * @returns {Promise<{colorBlob: Blob, grayBlob: Blob}|null>}
     */
    async function demosaicFrameForPreview(frameData, frameIndex, cropInfo = null) {
        if (!gpuWorker || !gpuWorkerReady) {
            return null;
        }

        const requestId = Date.now() + Math.random();
        const frames = [{ data: frameData, index: frameIndex }];

        return new Promise((resolve) => {
            const handler = async (e) => {
                if (!e.data) {
                    gpuWorker.removeEventListener('message', handler);
                    resolve(null);
                    return;
                }
                if (e.data.requestId !== requestId) return;
                gpuWorker.removeEventListener('message', handler);

                const resultType = cropInfo ? 'crop-analyze-result' : 'analyze-result';
                if (e.data.type === resultType && e.data.results?.[0]) {
                    const result = e.data.results[0];
                    const width = result.width || cropInfo?.size || metadata.width;
                    const height = result.height || cropInfo?.size || metadata.height;

                    // Create color blob from RGBA
                    let colorBlob = null;
                    const rgbaBuffer = result.uint8Buffer || result.float32Buffer;
                    if (rgbaBuffer) {
                        try {
                            let uint8Data;
                            if (result.float32Buffer) {
                                const floatView = new Float32Array(result.float32Buffer);
                                uint8Data = new Uint8ClampedArray(floatView.length);
                                for (let i = 0; i < floatView.length; i++) {
                                    uint8Data[i] = Math.round(floatView[i] * 255);
                                }
                            } else {
                                uint8Data = new Uint8ClampedArray(result.uint8Buffer);
                            }
                            const imageData = new ImageData(uint8Data, width, height);
                            const canvas = new OffscreenCanvas(width, height);
                            const ctx = canvas.getContext('2d');
                            ctx.putImageData(imageData, 0, 0);
                            colorBlob = await canvas.convertToBlob({ type: 'image/png' });
                        } catch (e) {
                            console.warn('[DebayerReader] Color blob creation failed:', e);
                        }
                    }

                    // Create grayscale blob from color RGBA (proper demosaic, no Bayer artifacts)
                    let grayBlob = null;
                    if (rgbaBuffer) {
                        try {
                            let srcData;
                            if (result.float32Buffer) {
                                const floatView = new Float32Array(result.float32Buffer);
                                srcData = floatView;
                            } else {
                                srcData = new Uint8Array(result.uint8Buffer);
                            }
                            const isFloat = !!result.float32Buffer;
                            const grayRgba = new Uint8ClampedArray(width * height * 4);
                            for (let i = 0; i < width * height; i++) {
                                const r = srcData[i * 4];
                                const g = srcData[i * 4 + 1];
                                const b = srcData[i * 4 + 2];
                                const v = isFloat
                                    ? Math.round((0.299 * r + 0.587 * g + 0.114 * b) * 255)
                                    : Math.round(0.299 * r + 0.587 * g + 0.114 * b);
                                grayRgba[i * 4] = v;
                                grayRgba[i * 4 + 1] = v;
                                grayRgba[i * 4 + 2] = v;
                                grayRgba[i * 4 + 3] = 255;
                            }
                            const imageData = new ImageData(grayRgba, width, height);
                            const canvas = new OffscreenCanvas(width, height);
                            const ctx = canvas.getContext('2d');
                            ctx.putImageData(imageData, 0, 0);
                            grayBlob = await canvas.convertToBlob({ type: 'image/png' });
                        } catch (e) {
                            console.warn('[DebayerReader] Grayscale blob creation failed:', e);
                        }
                    }

                    resolve({ colorBlob, grayBlob });
                } else {
                    resolve(null);
                }
            };

            gpuWorker.addEventListener('message', handler);

            if (cropInfo) {
                // Use crop-analyze for cropped preview
                gpuWorker.postMessage({
                    type: 'crop-analyze-batch',
                    frames,
                    srcWidth: metadata.width,
                    srcHeight: metadata.height,
                    cropWidth: cropInfo.size,
                    cropHeight: cropInfo.size,
                    centers: [{ x: cropInfo.centerX, y: cropInfo.centerY }],
                    bayerPattern,
                    threshold: 0.1,
                    requestId,
                    metadataOnly: false,
                    grayOnly: false,  // Full demosaic for preview (need both color and gray)
                });
            } else {
                // Full-frame demosaic
                gpuWorker.postMessage({
                    type: 'analyze-batch',
                    frames,
                    width: metadata.width,
                    height: metadata.height,
                    bayerPattern,
                    threshold: 0.1,
                    requestId,
                    metadataOnly: false,
                    grayOnly: false,  // Full demosaic for preview (need both color and gray)
                });
            }
        });
    }

    /**
     * Combined detect + crop + analyze in one GPU pass
     * @param {boolean} grayOnly - If true, skip RGBA output (faster for analysis phase)
     * @param {Array} nextBatchFrames - Optional frames for next batch (pipelined upload)
     * @param {Object} preCropOffset - Optional {x, y, width, height} if frames were pre-cropped
     */
    async function detectCropAnalyzeGpu(frames, cropSize, threshold = 0.1, metadataOnly = false, grayOnly = false, nextBatchFrames = null, preCropOffset = null) {
        if (!gpuWorker || !gpuWorkerReady) {
            throw new Error('GPU worker not initialized');
        }

        // If frames are pre-cropped, use the pre-cropped dimensions
        const srcWidth = preCropOffset ? preCropOffset.width : metadata.width;
        const srcHeight = preCropOffset ? preCropOffset.height : metadata.height;

        const requestId = Date.now() + Math.random();

        return new Promise((resolve, reject) => {
            const handler = (e) => {
                if (!e.data) {
                    gpuWorker.removeEventListener('message', handler);
                    reject(new Error('GPU worker crashed - try reloading the page'));
                    return;
                }
                if (e.data.requestId !== requestId) return;
                gpuWorker.removeEventListener('message', handler);

                if (e.data.type === 'detect-crop-analyze-result') {
                    let results = e.data.results;
                    // Adjust coordinates back to original frame space if pre-cropped
                    if (preCropOffset) {
                        for (const r of results) {
                            if (r.bounds) {
                                r.bounds.x = (r.bounds.x || 0) + preCropOffset.x;
                                r.bounds.y = (r.bounds.y || 0) + preCropOffset.y;
                                r.bounds.centroidX = (r.bounds.centroidX || 0) + preCropOffset.x;
                                r.bounds.centroidY = (r.bounds.centroidY || 0) + preCropOffset.y;
                            }
                            r.centerX = (r.centerX || 0) + preCropOffset.x;
                            r.centerY = (r.centerY || 0) + preCropOffset.y;
                        }
                    }
                    resolve(results);
                } else if (e.data.type === 'detect-crop-analyze-error') {
                    reject(new Error(e.data.error));
                }
            };

            gpuWorker.addEventListener('message', handler);
            gpuWorker.postMessage({
                type: 'detect-crop-analyze-batch',
                frames,
                srcWidth,
                srcHeight,
                cropSize,
                bayerPattern,
                threshold,
                requestId,
                metadataOnly,
                grayOnly,
                nextBatchFrames,
                lowResCropDetect: useProcessingState().getLowResCropDetect(),
            });
        });
    }

    /**
     * Crop and analyze with known centers
     */
    async function cropAndAnalyzeGpu(frames, cropSize, centers, threshold = 0.1, metadataOnly = false, useVng = false) {
        if (!gpuWorker || !gpuWorkerReady) {
            throw new Error('GPU worker not initialized');
        }

        const requestId = Date.now() + Math.random();

        return new Promise((resolve, reject) => {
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
                srcWidth: metadata.width,
                srcHeight: metadata.height,
                cropWidth: cropSize,
                cropHeight: cropSize,
                centers,
                bayerPattern,
                threshold,
                requestId,
                metadataOnly,
                useVng,
            });
        });
    }

    /**
     * Detect crop region by sampling frames
     * @param {number} cropMarginPercent - Margin to add around detected object
     * @param {boolean} surfaceMode - If true, always return valid crop (for lunar/solar surface)
     */
    async function detectCropRegion(cropMarginPercent = 10, surfaceMode = false, effectiveFrameCount = null) {
        const MIN_SIZE_FOR_CROP = 300;
        if (metadata.width < MIN_SIZE_FOR_CROP || metadata.height < MIN_SIZE_FOR_CROP) {
            addLog(`[DebayerReader] Frame size too small for auto-crop`);
            return null;
        }

        emit('set-caption', 'Detecting object position...');

        // Target ~10% of the frames we'll actually process (respecting the user's
        // maxFrames cap), min 2, cap 20.
        const totalFrames = effectiveFrameCount ?? metadata.frameCount;
        const sampleCount = Math.max(2, Math.min(20, Math.ceil(totalFrames / 10)));
        const step = Math.max(1, Math.floor(totalFrames / sampleCount));
        const sampleIndices = [];
        for (let i = 0; i < totalFrames && sampleIndices.length < sampleCount; i += step) {
            sampleIndices.push(i);
        }

        addLog(`[DebayerReader] Sampling ${sampleIndices.length} frames for crop detection`);

        // Read sample frames
        const frames = [];
        for (const idx of sampleIndices) {
            const data = await readFrame(idx);
            frames.push({ data, index: idx });
        }

        // Analyze for bounds (split into sub-batches if needed for large frames)
        const maxBatch = await getGpuMaxBatchSize(metadata.width, metadata.height, metadata.pixelDepth > 8 ? 16 : 8);
        const results = [];
        for (let i = 0; i < frames.length; i += maxBatch) {
            const sub = frames.slice(i, i + maxBatch);
            const subResults = await analyzeFrameBatchGpu(sub, 0.1, true);
            results.push(...subResults);
        }

        // Calculate crop region from bounds — filter out tiny bounds (edge noise / hot pixels)
        // so a landscape/generic photo doesn't produce a 2x2 crop that fails everything downstream.
        const boundsResults = results.filter(r => {
            if (!r.bounds || !(r.bounds.width > 0)) return false;
            const size = Math.max(r.bounds.width, r.bounds.height);
            return size >= MIN_BOUNDS_SIZE;
        });
        if (boundsResults.length < sampleCount * 0.5) {
            addLog(`[DebayerReader] Only ${boundsResults.length}/${sampleCount} frames have valid bounds, skipping auto-crop`);
            return null;
        }

        const sizes = boundsResults.map(r => Math.max(r.bounds.width, r.bounds.height)).sort((a, b) => a - b);
        const medianSize = sizes[Math.floor(sizes.length / 2)];
        const margin = 1 + (cropMarginPercent / 100);
        const cropSize = Math.ceil(medianSize * margin / 2) * 2;

        const maxSize = Math.min(metadata.width, metadata.height);

        // Crop bigger than the frame means there is nothing useful to crop to, so skip
        // it and let stacking alignment handle centering. (Surface mode no longer
        // reaches this function at all — it never crops.)
        if (cropSize >= maxSize) {
            addLog(`[DebayerReader] Skipping crop: desired ${cropSize}px exceeds frame ${maxSize}px`);
            return null;
        }

        addLog(`[DebayerReader] Detected crop size: ${cropSize}x${cropSize} (median object: ${medianSize})`);

        // Publish an initial best-frame preview using the sharpest sample so
        // the user sees a detected planet crop as soon as detection finishes,
        // before per-frame ranking has run. Fire-and-forget — never blocks.
        try {
            const centersX = boundsResults.map(r => r.bounds.centroidX).sort((a, b) => a - b);
            const centersY = boundsResults.map(r => r.bounds.centroidY).sort((a, b) => a - b);
            const medianX = centersX[Math.floor(centersX.length / 2)];
            const medianY = centersY[Math.floor(centersY.length / 2)];
            let sharpest = null;
            for (let i = 0; i < results.length; i++) {
                const r = results[i];
                if (!r?.bounds || !(r.bounds.width > 0)) continue;
                if (!sharpest || (r.sharpness || 0) > (sharpest.sharpness || 0)) {
                    sharpest = { ...r, frameData: frames[i]?.data, index: frames[i]?.index };
                }
            }
            if (sharpest?.frameData) {
                demosaicFrameForPreview(sharpest.frameData, sharpest.index, {
                    size: cropSize,
                    centerX: sharpest.bounds.centroidX ?? medianX,
                    centerY: sharpest.bounds.centroidY ?? medianY,
                }).then(blobs => {
                    if (blobs?.colorBlob) {
                        emit('best-frame-updated', {
                            index: sharpest.index,
                            sharpness: sharpest.sharpness,
                            width: cropSize,
                            height: cropSize,
                            centerX: sharpest.bounds.centroidX,
                            centerY: sharpest.bounds.centroidY,
                            blob: blobs.colorBlob,
                            grayBlob: blobs.grayBlob,
                        });
                    }
                }).catch(e => console.warn('[DebayerReader] Crop-detection preview blob failed:', e));
            }
        } catch (e) {
            console.warn('[DebayerReader] Crop-detection preview setup failed:', e);
        }

        return {
            size: cropSize,
            medianSize,
        };
    }

    /**
     * Show color profile selector and wait for user choice
     */
    async function showColorProfileSelector(previewBuffer, previewWidth, previewHeight) {
        // Create header with preview dimensions (may be cropped)
        const previewHeader = {
            ...metadata,
            width: previewWidth || metadata.width,
            height: previewHeight || metadata.height,
        };

        return new Promise((resolve) => {
            emit('show-color-profile-selector', {
                header: previewHeader,
                frameBuffer: previewBuffer,
                autoDetectedProfile: bayerChoice,
                resolve: (selectedProfile) => {
                    bayerChoice = selectedProfile;
                    bayerPattern = bayerChoiceToGpuPattern(selectedProfile);
                    addLog(`[DebayerReader] User selected: ${bayerChoice} (GPU: ${bayerPattern})`);
                    publishColorProfile();
                    resolve(selectedProfile);
                }
            });
        });
    }

    /**
     * Full processing pipeline
     */
    async function processFile(options = {}) {
        const {
            maxFrames = -1,
            manualThreshold = false,
            cropMarginPercent = 10,
            stackPercentage = 30,
            drizzleScale = 1.5,
            surfaceMode = false,
            forceBayerPattern = null,  // Force specific bayer pattern, skip selector if set
        } = options;

        console.log('[useDebayerReader] processFile called - full pipeline');
        cancelled = false; // Reset cancellation flag

        // Note: Don't emit start-loading here - FileUploader should stay static until color profile selection

        // Initialize GPU
        const gpuReady = await initGpuWorker();
        if (!gpuReady) {
            throw new Error(`Could not initialize GPU worker: ${gpuInitFailReason || 'unknown reason'}`);
        }

        // Fail fast on frames this GPU can never analyze, before we read any
        // frame data. Everything below (preview, crop detection, pass 1) feeds
        // the same analyze worker, so there is nothing to fall back to.
        await assertGpuCanFitFrame(metadata.width, metadata.height, metadata.pixelDepth > 8 ? 16 : 8);

        const frameCount = maxFrames > 0 ? Math.min(maxFrames, metadata.frameCount) : metadata.frameCount;
        addLog(`[DebayerReader] Processing ${frameCount} frames`);

        const MIN_SIZE_FOR_CROP = 300;

        // Does the user get asked about the Bayer pattern at all? The picker is
        // for files that do not say what they are; when the file declares its
        // pattern we trust it and go straight to stacking, unless the user
        // opted into always picking. Decided up front so the preview frame and
        // its crop detection - work that exists only to feed the picker - can
        // be skipped too.
        const { getAlwaysShowColorPicker } = useProcessingState();
        const needsColorPicker = !forceBayerPattern
            && (getAlwaysShowColorPicker() || !hasDeclaredBayerPattern());

        if (isRgbPassthrough) {
            // RGB/BGR SER: skip the color profile selector entirely —
            // frames are already decoded RGB, no Bayer pattern needed.
            addLog(`[DebayerReader] RGB SER: skipping color profile selector`);
            emit('debayer-processing-started');
        } else if (!needsColorPicker && !forceBayerPattern) {
            addLog(`[DebayerReader] Bayer pattern declared by the file: ${bayerChoice} (colorID: ${metadata.colorID}) — skipping color profile selector`);
            emit('debayer-processing-started');
        } else {
            // Read first frame for preview (used by the Bayer color profile selector)
            const firstFrameData = await readFrame(0);

            // Detect crop region for preview and crop the preview buffer
            let previewBuffer = firstFrameData.buffer || firstFrameData;
            let previewWidth = metadata.width;
            let previewHeight = metadata.height;

            if (metadata.width >= MIN_SIZE_FOR_CROP && metadata.height >= MIN_SIZE_FOR_CROP) {
                emit('set-caption', 'Detecting object for preview...');
                const frames = [{ data: firstFrameData, index: 0 }];
                const results = await analyzeFrameBatchGpu(frames, 0.1, true);

                // A detection this small is not the subject, it is a single hot
                // pixel that cleared the threshold. It happens on dim linear
                // RAW (a Panasonic RW2 sits at 3% of full scale), and the crop
                // below used the bounds verbatim: a 2-pixel blob produced a 2x2
                // preview, so the colour picker rendered four giant squares.
                const MIN_DETECTED_OBJECT = 16;
                // Even a real but tiny detection gives nothing to judge colour
                // by at 150px. Never hand the picker less than this.
                //
                // Deliberately small: the tight crop on the subject is the
                // point of this code, and a planetary SER (Jupiter ~200px in
                // a 640x480 frame) must keep its tight crop. A larger floor
                // would clamp to the whole frame and shrink the planet to a
                // dot in the thumbnail.
                const MIN_PREVIEW_CROP = 128;
                // Hard ceiling on what the picker ever demosaics.
                //
                // generateBayerThumbnails demosaics the WHOLE preview to
                // float32 RGBA, once per Bayer pattern. At 16 bytes a pixel a
                // 25MP sensor frame needs a 400MB storage buffer plus a 400MB
                // readback, past maxStorageBufferBindingSize on any mobile GPU
                // and most desktop ones — the GPU path throws and the picker
                // silently falls back to its crude CPU thumbnails, which is
                // the unreadable picker this whole thing set out to fix.
                // 1024x1024 is 16MB, safe everywhere, and far more detail than
                // a 150px thumbnail can show.
                //
                // Applies to a SUCCESSFUL detection too: a moon filling a
                // 4000px frame would otherwise hit exactly the same wall.
                // Cropping into a large subject costs the picker nothing — it
                // only has to show colour.
                const MAX_PREVIEW_CROP = 1024;

                const bounds = results?.[0]?.bounds;
                const detected = Math.max(bounds?.width || 0, bounds?.height || 0);
                const detectionUsable = detected >= MIN_DETECTED_OBJECT;

                {
                    const margin = 1 + (cropMarginPercent / 100);
                    const wanted = detectionUsable
                        ? Math.max(MIN_PREVIEW_CROP, Math.ceil(detected * margin / 2) * 2)
                        : MAX_PREVIEW_CROP;
                    // Even, always: an odd crop shifts the Bayer phase and the
                    // picker would be judging a red/blue swap we introduced.
                    const cropSize = Math.min(
                        wanted, MAX_PREVIEW_CROP, metadata.width, metadata.height
                    ) & ~1;
                    // Detection failed: centre of frame is the best guess, and
                    // bounded so it cannot blow the buffer either way.
                    const centerX = detectionUsable ? bounds.centroidX : metadata.width / 2;
                    const centerY = detectionUsable ? bounds.centroidY : metadata.height / 2;

                    // Crop the preview buffer (single-channel Bayer, 1 or 2 bytes/pixel)
                    const bpp = metadata.bytesPerPixel || (metadata.bpp ? metadata.bpp / 8 : 1);
                    const halfSize = Math.floor(cropSize / 2);
                    let startX = Math.max(0, Math.min(metadata.width - cropSize, Math.round(centerX) - halfSize));
                    let startY = Math.max(0, Math.min(metadata.height - cropSize, Math.round(centerY) - halfSize));
                    // Align to even pixels for Bayer pattern integrity
                    startX = Math.floor(startX / 2) * 2;
                    startY = Math.floor(startY / 2) * 2;

                    const croppedBuffer = new ArrayBuffer(cropSize * cropSize * bpp);
                    const srcView = bpp === 2 ? new Uint16Array(previewBuffer) : new Uint8Array(previewBuffer);
                    const dstView = bpp === 2 ? new Uint16Array(croppedBuffer) : new Uint8Array(croppedBuffer);

                    for (let y = 0; y < cropSize; y++) {
                        const srcOffset = (startY + y) * metadata.width + startX;
                        const dstOffset = y * cropSize;
                        dstView.set(srcView.subarray(srcOffset, srcOffset + cropSize), dstOffset);
                    }

                    previewBuffer = croppedBuffer;
                    previewWidth = cropSize;
                    previewHeight = cropSize;
                    addLog(detectionUsable
                        ? `[DebayerReader] Cropped preview to ${cropSize}x${cropSize} for color selector`
                        : `[DebayerReader] Preview detection found only ${detected}px (noise, not a subject); using a centred ${cropSize}x${cropSize} window for the colour picker`);
                }
            }

            // Show color profile selector with cropped preview (skip if pattern is forced)
            if (forceBayerPattern) {
                bayerChoice = forceBayerPattern;
                bayerPattern = bayerChoiceToGpuPattern(forceBayerPattern);
                addLog(`[DebayerReader] Using forced bayer pattern: ${bayerChoice} (GPU: ${bayerPattern})`);
                publishColorProfile();
                // Emit processing-started since color profile selector was skipped
                emit('debayer-processing-started');
            } else {
                emit('set-caption', 'Select color profile');
                await showColorProfileSelector(previewBuffer, previewWidth, previewHeight);
                // Note: color-profile-selected event triggers isProcessing in app.vue
            }
        }

        // Detect full crop region.
        // Surface mode never crops: the target fills the frame by definition, so a
        // crop can only discard real data. Auto-crop is a planetary idea (small bright
        // disc in a big frame) and surface mode used to inherit it by default, which
        // squashed every non-square capture into a min(w,h) square.
        let cropRegion = null;
        if (surfaceMode) {
            addLog(`[DebayerReader] Surface mode: no crop, stacking the full ${metadata.width}x${metadata.height} frame`);
        } else if (metadata.width >= MIN_SIZE_FOR_CROP && metadata.height >= MIN_SIZE_FOR_CROP) {
            cropRegion = await detectCropRegion(cropMarginPercent, surfaceMode, frameCount);
        }
        emit('stack-step', 'crop_detected');

        // Analysis phase - now show loading indicator (after color profile selection)
        emit('start-loading', cropRegion ? 'Cropping and analyzing frames' : 'Analyzing frames');
        emit('update-loading', { progress: 0, current: 0, total: frameCount });

        const bestFramesCapacity = Math.max(1, Math.floor(frameCount * stackPercentage / 100));
        const bestFramesForStacking = [];
        const allAnalyzedFrames = [];
        let bestFrameSoFar = null;
        let cutOffFrameCount = 0;  // Track frames skipped due to object touching edge

        // CPU pre-crop region - updated after each batch based on detected bounds
        // This reduces GPU upload size significantly after the first batch
        let preCropRegion = null;  // {x, y, width, height} or null for full frames

        // Timing stats for analysis phase
        const analysisStats = {
            frameLoadMs: [],
            gpuDemosaicMs: [],
            startTime: performance.now()
        };

        // Ask the GPU worker for max batch size — single source of truth
        const is16bit = metadata.pixelDepth > 8;
        const maxBatch = await getGpuMaxBatchSize(metadata.width, metadata.height, is16bit ? 16 : 8);
        const BATCH_SIZE = Math.min(256, maxBatch);
        addLog(`[DebayerReader] Batch size ${BATCH_SIZE} for ${metadata.width}x${metadata.height} ${is16bit ? '16-bit' : '8-bit'}`);

        let completedFrames = 0;

        // Helper to load a batch in parallel
        async function loadBatch(start, end) {
            const indices = [];
            for (let i = start; i < end && i < frameCount; i++) {
                indices.push(i);
            }
            const frameDataArray = await Promise.all(indices.map(i => readFrame(i)));
            // Debug: log first frame data type for 16-bit detection
            if (start === 0 && frameDataArray.length > 0) {
                const first = frameDataArray[0];
                console.log(`[DebayerReader] loadBatch first frame: type=${first.constructor?.name}, length=${first.length}, is16bit=${first instanceof Uint16Array}, metadata.pixelDepth=${metadata.pixelDepth}`);
            }
            return frameDataArray.map((data, idx) => ({ data, index: indices[idx] }));
        }

        // Async pre-crop using worker (runs in parallel with GPU on separate CPU core)
        function preCropAsync(frames, region) {
            if (!region || !frames || frames.length === 0) {
                return Promise.resolve({ frames, offset: null });
            }

            // Initialize worker on first use
            if (!preCropWorker) {
                preCropWorker = new Worker(workerUrl('/precrop_worker.js'));
            }

            const requestId = ++preCropRequestId;
            return new Promise((resolve, reject) => {
                const handler = (e) => {
                    if (!e.data) {
                        preCropWorker.removeEventListener('message', handler);
                        reject(new Error('Worker crashed - try reloading the page'));
                        return;
                    }
                    if (e.data.requestId !== requestId) return;
                    preCropWorker.removeEventListener('message', handler);
                    resolve({ frames: e.data.frames, offset: e.data.offset });
                };
                preCropWorker.addEventListener('message', handler);

                // Transfer frame buffers to worker for zero-copy
                const transferList = frames.map(f => f.data.buffer);
                preCropWorker.postMessage({
                    frames,
                    srcWidth: metadata.width,
                    srcHeight: metadata.height,
                    region,
                    requestId
                }, transferList);
            });
        }

        // Pipeline: load first batch
        let nextBatchPromise = loadBatch(0, BATCH_SIZE);

        // Process in batches with pipelining (both file load AND GPU upload)
        // Load two batches ahead to enable GPU upload pipelining
        let currentFrames = await nextBatchPromise;
        let nextFramesPromise = frameCount > BATCH_SIZE ? loadBatch(BATCH_SIZE, BATCH_SIZE * 2) : null;

        // Pre-crop state for async parallel processing
        let pendingPreCrop = null;  // Promise for pre-crop started in previous iteration

        // GPU pipelining: keep track of in-flight GPU calls to overlap (up to 3 concurrent)
        const MAX_GPU_CONCURRENT = 2;
        const pendingGpuBatches = [];  // Array of { promise, info } for in-flight batches

        // Helper to process results from a completed GPU batch
        function processGpuResults(results, info) {
            const { batchStart: resultBatchStart, frames: resultFrames, preCropOffset: resultPreCropOffset } = info;

            completedFrames += results.length;

            // DEBUG: Log first few frames to check for duplicate sharpness values
            if (resultBatchStart === 0 && results.length > 0) {
                const debugSharpness = results.slice(0, Math.min(5, results.length))
                    .map(r => `#${r.index}:${r.sharpness.toFixed(2)}`).join(', ');
                console.log(`[DebayerReader DEBUG] First batch sharpness: ${debugSharpness}`);
            }

            for (const result of results) {
                // Skip cut-off frames (object touching edge of frame)
                // But NOT in surface mode - lunar/solar surfaces are intentionally zoomed in
                if (result.cutOff && !surfaceMode) {
                    cutOffFrameCount++;
                    continue;
                }

                const frameWidth = result.width || cropRegion?.size || metadata.width;
                const frameHeight = result.height || cropRegion?.size || metadata.height;

                const frame = {
                    index: result.index,
                    sharpness: result.sharpness,
                    circularity: result.circularity || 0,
                    centerX: result.bounds?.centroidX || metadata.width / 2,
                    centerY: result.bounds?.centroidY || metadata.height / 2,
                    width: frameWidth,
                    height: frameHeight,
                    blob: null,  // Will be populated on-demand for best frame
                };

                // Track all frames for manual threshold
                if (manualThreshold) {
                    allAnalyzedFrames.push(frame);
                }

                // Streaming best-frame ranking
                if (bestFramesForStacking.length < bestFramesCapacity) {
                    bestFramesForStacking.push(frame);
                } else {
                    const minIdx = bestFramesForStacking.reduce((minI, f, i, arr) =>
                        f.sharpness < arr[minI].sharpness ? i : minI, 0);
                    if (frame.sharpness > bestFramesForStacking[minIdx].sharpness) {
                        bestFramesForStacking[minIdx] = frame;
                    }
                }

                // Track best frame for preview - do COLOR demosaic just for this frame
                if (!bestFrameSoFar || frame.sharpness > bestFrameSoFar.sharpness) {
                    bestFrameSoFar = frame;

                    // Do separate color demosaic for preview (async, non-blocking)
                    // When pre-crop is active, frames have smaller data or detached buffers, so re-read from disk
                    // This is rare (only for best frame updates) so disk read is acceptable
                    let frameDataPromise;
                    if (resultPreCropOffset) {
                        frameDataPromise = readFrame(result.index);
                    } else {
                        const existingData = resultFrames.find(f => f.index === result.index)?.data;
                        frameDataPromise = existingData ? Promise.resolve(existingData) : readFrame(result.index);
                    }

                    frameDataPromise.then(frameData => {
                        if (!frameData) return;
                        // Use crop info if available (centered on detected planet)
                        const cropInfo = cropRegion ? {
                            size: cropRegion.size,
                            centerX: frame.centerX,
                            centerY: frame.centerY
                        } : null;

                        demosaicFrameForPreview(frameData, result.index, cropInfo).then(blobs => {
                            if (blobs && bestFrameSoFar.index === result.index) {
                                // Store both color and grayscale blobs for side-by-side preview
                                bestFrameSoFar.blob = blobs.colorBlob;
                                bestFrameSoFar.grayBlob = blobs.grayBlob;
                                emit('best-frame-updated', bestFrameSoFar);
                            }
                        });
                    });
                }
            }

            // Update CPU pre-crop region based on detected bounds from this batch
            // This tracks the planet as it drifts across frames
            // Skip in surface mode (whole frame is target, pre-crop makes no sense)
            // Skip for RGB passthrough (pre-crop worker expects single-channel Bayer data)
            if (cropRegion && !surfaceMode && !isRgbPassthrough && results.length > 0) {
                const batchBounds = results.map(r => r.bounds).filter(b => b && !b.cutOff);
                const newRegion = computePreCropRegion(batchBounds, metadata.width, metadata.height, 1.5);
                if (newRegion) {
                    // Only enable pre-crop if it provides meaningful reduction (>10%)
                    const reduction = ((metadata.width * metadata.height) - (newRegion.width * newRegion.height)) / (metadata.width * metadata.height) * 100;
                    if (reduction > 10) {
                        // Only update if region changed significantly (avoid jitter)
                        if (!preCropRegion ||
                            Math.abs(newRegion.x - preCropRegion.x) > 10 ||
                            Math.abs(newRegion.y - preCropRegion.y) > 10) {
                            preCropRegion = newRegion;
                            if (resultBatchStart === 0) {
                                addLog(`[DebayerReader] CPU pre-crop enabled: ${newRegion.width}x${newRegion.height} (${reduction.toFixed(0)}% upload reduction)`);
                            }
                        }
                    }
                }
            }

            const processedSoFar = resultBatchStart + resultFrames.length;
            emit('update-loading', {
                progress: (processedSoFar / frameCount) * 100,
                current: processedSoFar,
                total: frameCount
            });
        }

        for (let batchStart = 0; batchStart < frameCount; batchStart += BATCH_SIZE) {
            // Check for cancellation at start of each batch
            if (cancelled) {
                addLog('[DebayerReader] Processing cancelled by user');
                return;
            }

            const t0Load = performance.now();
            let frames = currentFrames;
            analysisStats.frameLoadMs.push(performance.now() - t0Load);

            if (!frames || frames.length === 0) break;

            // Get next batch frames for GPU pipelining (already loading)
            const nextStart = batchStart + BATCH_SIZE;
            const hasNextBatch = nextStart < frameCount;
            let nextBatchFrames = null;

            if (hasNextBatch && nextFramesPromise) {
                // Wait for next batch (should be ready or nearly ready)
                // Include this in frame loading time since it's I/O
                const t0NextLoad = performance.now();
                nextBatchFrames = await nextFramesPromise;
                analysisStats.frameLoadMs.push(performance.now() - t0NextLoad);

                // Start loading the batch after that
                const nextNextStart = nextStart + BATCH_SIZE;
                if (nextNextStart < frameCount) {
                    nextFramesPromise = loadBatch(nextNextStart, nextNextStart + BATCH_SIZE);
                } else {
                    nextFramesPromise = null;
                }
            }

            // Apply pre-crop if we have a pending result from previous iteration
            // Pre-crop runs in separate worker, parallel with GPU
            let preCropOffset = null;
            if (pendingPreCrop) {
                const preCropped = await pendingPreCrop;
                frames = preCropped.frames;
                preCropOffset = preCropped.offset;
                pendingPreCrop = null;
            }

            // Start pre-cropping next batch async (runs on separate CPU core while GPU works)
            // Skip in surface mode (whole frame is target) and for RGB passthrough
            // (pre-crop worker assumes 1 byte/pixel Bayer stride; RGB frames are 4-byte RGBA)
            if (preCropRegion && cropRegion && !surfaceMode && !isRgbPassthrough && nextBatchFrames) {
                pendingPreCrop = preCropAsync(nextBatchFrames, preCropRegion);
            }

            // Fire GPU call for current batch (don't await yet - overlap with other batches)
            const t0Demosaic = performance.now();
            // Use higher threshold for 16-bit data (stretched background can hit 0.1)
            const boundsThreshold = metadata.pixelDepth > 8 ? 0.15 : 0.1;
            let gpuPromise;
            if (cropRegion) {
                gpuPromise = detectCropAnalyzeGpu(frames, cropRegion.size, boundsThreshold, !manualThreshold, true, null, preCropOffset);
            } else {
                gpuPromise = analyzeFrameBatchGpu(frames, boundsThreshold, !manualThreshold, true);
            }
            const gpuInfo = { batchStart, frames, preCropOffset, t0Demosaic };

            // Add current batch to pending queue
            pendingGpuBatches.push({ promise: gpuPromise, info: gpuInfo });

            // If we have MAX_GPU_CONCURRENT batches in flight, wait for the oldest to complete
            // This keeps (MAX_GPU_CONCURRENT - 1) batches in the queue after processing
            if (pendingGpuBatches.length >= MAX_GPU_CONCURRENT) {
                const oldest = pendingGpuBatches.shift();
                const prevResults = await oldest.promise;
                analysisStats.gpuDemosaicMs.push(performance.now() - oldest.info.t0Demosaic);
                processGpuResults(prevResults, oldest.info);
            }

            // Move next batch to current for next iteration (original frames, will be pre-cropped next iteration)
            currentFrames = nextBatchFrames;
        }

        // Drain remaining pending batches (no more batches to overlap with)
        for (const pending of pendingGpuBatches) {
            const results = await pending.promise;
            analysisStats.gpuDemosaicMs.push(performance.now() - pending.info.t0Demosaic);
            processGpuResults(results, pending.info);
        }

        // Log analysis phase performance summary
        const analysisElapsed = performance.now() - analysisStats.startTime;
        const avgLoad = analysisStats.frameLoadMs.length ? (analysisStats.frameLoadMs.reduce((a, b) => a + b, 0) / analysisStats.frameLoadMs.length).toFixed(1) : '0';
        const avgDemosaic = analysisStats.gpuDemosaicMs.length ? (analysisStats.gpuDemosaicMs.reduce((a, b) => a + b, 0) / analysisStats.gpuDemosaicMs.length).toFixed(1) : '0';
        const totalLoad = analysisStats.frameLoadMs.reduce((a, b) => a + b, 0);
        const totalDemosaic = analysisStats.gpuDemosaicMs.reduce((a, b) => a + b, 0);
        const pctLoad = analysisElapsed > 0 ? ((totalLoad / analysisElapsed) * 100).toFixed(0) : '0';
        const pctDemosaic = analysisElapsed > 0 ? ((totalDemosaic / analysisElapsed) * 100).toFixed(0) : '0';

        addLog(`─── Analysis Performance Summary ───`);
        addLog(`Total time: ${(analysisElapsed / 1000).toFixed(1)}s for ${completedFrames} frames`);
        addLog(`Frame loading (disk): ${avgLoad}ms avg, ${(totalLoad / 1000).toFixed(1)}s total (${pctLoad}%)`);
        addLog(`GPU analysis: ${avgDemosaic}ms avg, ${(totalDemosaic / 1000).toFixed(1)}s total (${pctDemosaic}%)`);
        addLog(`────────────────────────────────────`);

        addLog(`[DebayerReader] Analysis complete. Best ${bestFramesForStacking.length} frames selected.`);
        if (cutOffFrameCount > 0) {
            addLog(`[DebayerReader] ${cutOffFrameCount} frames skipped (object cut off at edge)`);
        }

        // DEBUG: Check for duplicate sharpness values
        if (manualThreshold && allAnalyzedFrames.length > 0) {
            const sharpnessMap = new Map();
            for (const f of allAnalyzedFrames) {
                const key = f.sharpness.toFixed(2);
                if (!sharpnessMap.has(key)) sharpnessMap.set(key, []);
                sharpnessMap.get(key).push(f.index);
            }
            const duplicates = [...sharpnessMap.entries()].filter(([k, v]) => v.length > 1);
            if (duplicates.length > 0) {
                console.warn(`[DebayerReader DEBUG] Found ${duplicates.length} duplicate sharpness values:`);
                duplicates.slice(0, 5).forEach(([sharpness, indices]) => {
                    console.warn(`  Sharpness ${sharpness}: frames ${indices.join(', ')}`);
                });
            }
        }

        // Create frameReReader with analysis results
        const frameReReader = createFrameReReader({
            cropRegion,
            analysisStartTime: analysisStats.startTime
        });

        // Manual threshold handling - emit to app.vue and return
        if (manualThreshold && allAnalyzedFrames.length > 0) {
            // Add width/height to frames for QualitySelector display
            const previewWidth = cropRegion?.size || metadata.width;
            const previewHeight = cropRegion?.size || metadata.height;
            const framesWithSize = allAnalyzedFrames.map(f => ({
                ...f,
                width: previewWidth,
                height: previewHeight
            }));
            const allFramesSorted = [...framesWithSize].sort((a, b) => b.sharpness - a.sharpness);
            addLog(`Ready for manual threshold selection with ${allFramesSorted.length} frames`);
            emit('quality-selection-ready', {
                frames: allFramesSorted,
                workers: [], // GPU mode creates its own workers
                useWebGPU: true,
                drizzleScale,
                frameReReader,
                surfaceMode
            });
            return; // app.vue handles quality selection and stacking
        }

        // Check for no valid frames before attempting to stack
        if (bestFramesForStacking.length === 0) {
            let errorMsg = 'No valid frames could be processed for stacking.';

            if (cutOffFrameCount > 0 && cutOffFrameCount >= completedFrames * 0.9 && !surfaceMode) {
                // Most or all frames were cut-off in Planet mode — this pattern also
                // matches "no target detected" (bounds hit tiny edge artifacts).
                errorMsg = NO_TARGET_MESSAGE;
            }

            addLog(`[DebayerReader] ${errorMsg}`);
            emit('upload-error', errorMsg);
            emit('stack-failed', { component: 'useDebayerReader', reason: 'no valid frames', details: { cutOffFrameCount, completedFrames } });
            emit('stop-loading');
            terminateGpuWorker();
            return;
        }

        // Check for cancellation before stacking
        if (cancelled) {
            addLog('[DebayerReader] Processing cancelled before stacking');
            terminateGpuWorker();
            return;
        }

        // Stacking phase (automatic threshold mode)
        emit('set-caption', 'Stacking frames...');
        addLog(`[DebayerReader] Starting stacking of ${bestFramesForStacking.length} frames`);

        emit('stacking-started', {
            referenceFrame: bestFramesForStacking[0],
            totalFrames: bestFramesForStacking.length
        });

        // Use stackFramesLocally from useStacker
        const stackResult = await stackFramesLocally(
            bestFramesForStacking,
            null, // reference frame (auto)
            drizzleScale,
            true, // useWebGPU
            frameReReader,
            surfaceMode
        );

        if (stackResult?.blob) {
            addLog('[DebayerReader] Stacking complete');
            emit('stacked-image-ready', {
                blob: stackResult.blob,
                float32Data: stackResult.float32Data,
                width: stackResult.width,
                height: stackResult.height,
                bayerPattern: bayerChoice  // Include pattern for batch mode
            });
        } else {
            addLog('[DebayerReader] Stacking failed - no valid result');
            emit('stack-failed', { reason: 'no valid frames' });
            emit('stop-loading');
        }

        // Cleanup
        terminateGpuWorker();
    }

    /**
     * Cleanup resources
     */
    function cleanup() {
        terminateGpuWorker();
        file = null;
        parser = null;
        metadata = null;
    }

    return {
        init,
        processFile,
        cleanup,
        // Expose internals for testing/debugging
        getMetadata: () => metadata,
        initGpuWorker,
        terminateGpuWorker,
        readFrame,
        createFrameReReader,
        analyzeFrameBatchGpu,
        detectCropAnalyzeGpu,
        cropAndAnalyzeGpu,
        detectCropRegion,
        showColorProfileSelector,
    };
}

export default useDebayerReader;
