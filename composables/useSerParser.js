/**
 * useSerParser.js - SER file format parsing
 *
 * Focused module that handles only SER format parsing and validation.
 * No file reading, processing, or GPU operations - just parsing logic.
 *
 * SER V3 format: https://www.grischa-hahn.homepage.t-online.de/astro/ser/
 */

import { UserError } from './useSentryReporting';

// SER file constants
export const SER_HEADER_SIZE = 178;
export const SER_FILE_ID = 'LUCAM-RECORDER';

// SER ColorID values
export const SER_COLOR_MONO = 0;
export const SER_COLOR_RGGB = 8;
export const SER_COLOR_GRBG = 9;
export const SER_COLOR_GBRG = 10;
export const SER_COLOR_BGGR = 11;
export const SER_COLOR_RGB = 100;
export const SER_COLOR_BGR = 101;

// Map SER colorID to OpenCV Bayer patterns
// OpenCV uses inverted naming convention (see CLAUDE.md)
const COLOR_ID_TO_OPENCV = {
    [SER_COLOR_MONO]: 'MONO',
    [SER_COLOR_RGGB]: 'COLOR_BayerBG2RGB',  // Industry RGGB → OpenCV BG
    [SER_COLOR_GRBG]: 'COLOR_BayerGB2RGB',  // Industry GRBG → OpenCV GB
    [SER_COLOR_GBRG]: 'COLOR_BayerGR2RGB',  // Industry GBRG → OpenCV GR
    [SER_COLOR_BGGR]: 'COLOR_BayerRG2RGB',  // Industry BGGR → OpenCV RG
    [SER_COLOR_RGB]:  'MONO',               // Already RGB — no demosaic
    [SER_COLOR_BGR]:  'MONO',               // Already BGR — no demosaic
};

// Map SER colorID to GPU shader pattern indices
// GPU: 0=RGGB, 1=BGGR, 2=GRBG, 3=GBRG, -1=MONO/passthrough
const COLOR_ID_TO_GPU = {
    [SER_COLOR_MONO]: -1,
    [SER_COLOR_RGGB]: 0,
    [SER_COLOR_GRBG]: 2,
    [SER_COLOR_GBRG]: 3,
    [SER_COLOR_BGGR]: 1,
    [SER_COLOR_RGB]:  -1,  // Already RGB — no demosaic
    [SER_COLOR_BGR]:  -1,  // Already BGR — no demosaic
};

/**
 * Parse SER V3 header from buffer
 *
 * Standard SER V3 header layout (178 bytes):
 * 0-13:    FileID "LUCAM-RECORDER" (14 bytes)
 * 14-17:   LuID (4 bytes) - camera ID
 * 18-21:   ColorID (4 bytes) - 0=MONO, 8=RGGB, 9=GRBG, 10=GBRG, 11=BGGR
 * 22-25:   LittleEndian (4 bytes) - byte order indicator
 * 26-29:   ImageWidth (4 bytes)
 * 30-33:   ImageHeight (4 bytes)
 * 34-37:   PixelDepthPerPlane (4 bytes) - bits per pixel (8, 10, 12, 14, 16)
 * 38-41:   FrameCount (4 bytes)
 * 42-81:   Observer (40 bytes)
 * 82-121:  Instrument (40 bytes)
 * 122-161: Telescope (40 bytes)
 * 162-169: DateTime (8 bytes)
 * 170-177: DateTimeUTC (8 bytes)
 *
 * @param {ArrayBuffer} buffer - First 178 bytes of SER file
 * @returns {Object} Parsed header
 */
export function parseSerHeader(buffer) {
    console.log('[useSerParser] parseSerHeader called - using NEW parser module');

    if (buffer.byteLength < SER_HEADER_SIZE) {
        throw new Error(`Buffer too small for SER header: ${buffer.byteLength} < ${SER_HEADER_SIZE}`);
    }

    const view = new DataView(buffer);
    const le = true; // SER files are always little-endian for header

    const header = {
        fileId: decodeString(buffer, 0, 14),
        luId: view.getInt32(14, le),
        colorID: view.getInt32(18, le),
        littleEndian: view.getInt32(22, le),
        width: view.getInt32(26, le),
        height: view.getInt32(30, le),
        pixelDepth: view.getInt32(34, le),
        frameCount: view.getInt32(38, le),
        observer: decodeString(buffer, 42, 40),
        instrument: decodeString(buffer, 82, 40),
        telescope: decodeString(buffer, 122, 40),
        dateTime: view.getBigInt64(162, le),
        dateTimeUTC: view.getBigInt64(170, le),
    };

    // Validate header values
    if (header.width <= 0 || header.width > 10000 || header.height <= 0 || header.height > 10000) {
        console.warn('SER header values look invalid, file may be corrupted or non-standard');
    }

    // Ensure pixelDepth is sensible
    if (header.pixelDepth <= 0 || header.pixelDepth > 16) {
        console.warn(`Unusual pixelDepth ${header.pixelDepth}, defaulting to 8`);
        header.pixelDepth = 8;
    }

    return header;
}

/**
 * Decode a string from buffer, trimming null characters
 */
function decodeString(buffer, offset, length) {
    return Array.from(new Uint8Array(buffer.slice(offset, offset + length)))
        .map(b => String.fromCharCode(b))
        .join('')
        .replace(/\0/g, '');
}

/**
 * Calculate bytes per channel based on bit depth
 */
export function getBytesPerPixel(pixelDepth) {
    return pixelDepth > 8 ? 2 : 1;
}

/**
 * Get number of color channels for a SER colorID
 * RGB/BGR formats have 3 channels; all others (Bayer, MONO) have 1
 */
export function getChannels(colorID) {
    return (colorID === SER_COLOR_RGB || colorID === SER_COLOR_BGR) ? 3 : 1;
}

/**
 * Check if colorID is an already-decoded RGB or BGR format (no demosaicing needed)
 */
export function isRgbColor(colorID) {
    return colorID === SER_COLOR_RGB || colorID === SER_COLOR_BGR;
}

/**
 * Calculate frame size in bytes (accounts for multi-channel RGB/BGR)
 */
export function getFrameSize(width, height, pixelDepth, colorID = 0) {
    return width * height * getBytesPerPixel(pixelDepth) * getChannels(colorID);
}

/**
 * Calculate frame offset in file
 * SER frames are stored linearly after the 178-byte header
 */
export function getFrameOffset(frameIndex, frameSize) {
    return SER_HEADER_SIZE + frameIndex * frameSize;
}

/**
 * Get OpenCV Bayer pattern from SER colorID
 * @param {number} colorID - SER ColorID value
 * @returns {string} OpenCV demosaic constant name
 */
export function getOpenCVBayerPattern(colorID) {
    return COLOR_ID_TO_OPENCV[colorID] || 'COLOR_BayerBG2RGB';
}

/**
 * Get GPU shader Bayer pattern index from SER colorID
 * @param {number} colorID - SER ColorID value
 * @returns {number} GPU pattern index (0-3, or -1 for MONO)
 */
export function getGpuBayerPattern(colorID) {
    return COLOR_ID_TO_GPU[colorID] ?? -1;
}

/**
 * Check if colorID requires Bayer demosaicing
 * RGB/BGR and MONO do not need demosaicing
 */
export function needsDemosaic(colorID) {
    return colorID !== SER_COLOR_MONO && !isRgbColor(colorID);
}

/**
 * Detect and correct lying header about bit depth
 *
 * Some SER files have incorrect pixelDepth in header (says 16-bit but actually 8-bit).
 * This detects that situation by comparing expected frame counts.
 *
 * @param {Object} header - Parsed header (will be modified in place)
 * @param {number} fileSize - Total file size in bytes
 * @returns {Object} Object with corrected bpp and frameSize
 */
export function detectActualBitDepth(header, fileSize) {
    console.log('[useSerParser] detectActualBitDepth called - validating bit depth');
    let bpp = getBytesPerPixel(header.pixelDepth);
    const channels = getChannels(header.colorID);
    let frameSize = getFrameSize(header.width, header.height, header.pixelDepth, header.colorID);

    // Only apply bit-depth correction for single-channel (Bayer/MONO) data.
    // Multi-channel (RGB/BGR) frames are 3 bytes/pixel so the single-channel
    // frame size checks below would produce wrong results.
    if (header.pixelDepth > 8 && channels === 1) {
        const frameSize16 = header.width * header.height * 2;
        const frameSize8 = header.width * header.height * 1;
        const dataSize = fileSize - SER_HEADER_SIZE;

        const frameCount16 = Math.floor(dataSize / frameSize16);
        const frameCount8 = Math.floor(dataSize / frameSize8);
        const headerFrames = header.frameCount;

        // If 8-bit calculation matches header frame count, it's actually 8-bit data
        if (frameCount8 === headerFrames && frameCount16 !== headerFrames) {
            header.pixelDepth = 8;
            bpp = 1;
            frameSize = frameSize8;
            return { corrected: true, bpp, frameSize, message: `Header says 16-bit but file size matches 8-bit (${headerFrames} frames). Treating as 8-bit.` };
        }
    }

    return { corrected: false, bpp, frameSize };
}

/**
 * Validate frame count against actual file size
 *
 * Header frameCount can be incorrect. This calculates actual frame count from file size.
 *
 * @param {Object} header - Parsed header (will be modified in place)
 * @param {number} fileSize - Total file size in bytes
 * @param {number} frameSize - Bytes per frame
 * @returns {Object} Object with validation info
 */
export function validateFrameCount(header, fileSize, frameSize) {
    const actualFrameCount = Math.floor((fileSize - SER_HEADER_SIZE) / frameSize);

    if (actualFrameCount !== header.frameCount) {
        const originalCount = header.frameCount;
        header.frameCount = actualFrameCount;
        return {
            corrected: true,
            originalCount,
            actualCount: actualFrameCount,
            message: `Header says ${originalCount} frames, but file size suggests ${actualFrameCount} frames. Using calculated value.`
        };
    }

    return { corrected: false, actualCount: actualFrameCount };
}

/**
 * Detect scale factor for sub-16-bit data in 16-bit container
 *
 * 16-bit SER files often contain 8/10/12/14-bit data. This finds the brightest
 * pixel to infer the camera's effective bit depth and calculates the scale
 * factor that lifts it to the full 16-bit container.
 *
 * The max must be EXACT, not sampled. The scale factor it picks is a hard
 * white point: `scale16bitData` clamps everything above it, so a max that is
 * even one bucket low silently clips the real highlights, and on a colour
 * camera it clips them per channel.
 *
 * This used to take ~5000 samples with step = length / 5000. On a Bayer mosaic
 * that is the same trap documented in `prepareBayerData`
 * (public/webgpu_analyze_worker.js): the step is usually EVEN, and with an even
 * frame width an even step from index 0 only ever lands on EVEN COLUMNS, so
 * only two of the four CFA phases were ever measured. For BGGR and GRBG that
 * pair is green+blue — the RED phase was never sampled at all. On a red-dominant
 * target (Saturn, Mars) the white point was then set from green, one bucket too
 * low, and red was multiplied past 65535 and clamped: a stack with a clipped
 * red channel out of a capture that had plenty of headroom.
 *
 * Scanning every pixel of a few frames costs a couple of ms against a stack
 * that runs for minutes, so there is no reason to sample at all.
 *
 * @param {Uint16Array|Uint16Array[]} frames - One or more 16-bit frames to scan
 * @returns {Object} Scale factor info
 */
export function detectScaleFactor(frames) {
    const frameList = Array.isArray(frames) ? frames : [frames];
    let maxVal = 0;

    for (const frameData of frameList) {
        if (!frameData) continue;
        maxVal = Math.max(maxVal, maxPixelValue(frameData, NO_STRETCH_AT));
        if (maxVal >= NO_STRETCH_AT) break;
    }

    return scaleFactorForMax(maxVal);
}

// Any max at or above this needs no stretch at all: 16384..32767 lands in the
// 16-bit bucket and >=32768 short-circuits to scale 1, so both give the same
// answer. Once a scan sees one, nothing it finds later can change the result
// and it can stop. Deliberately NOT the 32768 cut in scaleFactorForMax, which
// is about "already full range" rather than about when the answer is settled.
const NO_STRETCH_AT = 16384;

/**
 * Brightest pixel in a frame. Split out so a caller scanning several frames can
 * release each one before reading the next instead of holding them all: a 4K
 * solar SER is 33 MB per frame, and three of those at once is real memory on a
 * phone.
 *
 * Walks two pixels per 32-bit word, which halves the loop trips and measures
 * ~2.4x faster than a plain Uint16Array walk on a 4K solar frame (16.1ms ->
 * 6.7ms). The full scan runs once per file against a stack that runs for
 * minutes, but it also sits in front of the first thing the user sees.
 *
 * @param {Uint16Array} frameData - 16-bit frame data
 * @param {number} [stopAt] - Give up early once a value this large is seen
 * @returns {number} Largest value in the frame, or the value that stopped it
 */
export function maxPixelValue(frameData, stopAt = Infinity) {
    let maxVal = 0;

    // The paired walk needs 4-byte alignment. A frame buffer straight off
    // Blob.arrayBuffer() always is, but this is exported, so fall back rather
    // than throw on a view that is not.
    if (frameData.byteOffset % 4 === 0) {
        const pairs = frameData.length >> 1;
        const words = new Uint32Array(frameData.buffer, frameData.byteOffset, pairs);
        for (let i = 0; i < pairs; i++) {
            const w = words[i];
            const lo = w & 0xFFFF;
            const hi = w >>> 16;
            if (lo > maxVal) maxVal = lo;
            if (hi > maxVal) maxVal = hi;
            if (maxVal >= stopAt) return maxVal;
        }
        // Odd pixel count leaves one trailing pixel outside the paired walk.
        if (frameData.length & 1) {
            const tail = frameData[frameData.length - 1];
            if (tail > maxVal) maxVal = tail;
        }
        return maxVal;
    }

    for (let i = 0; i < frameData.length; i++) {
        if (frameData[i] > maxVal) maxVal = frameData[i];
        if (maxVal >= stopAt) return maxVal;
    }
    return maxVal;
}

/**
 * Map a measured brightest pixel onto the container stretch it implies.
 *
 * @param {number} maxVal - Brightest pixel seen across every frame scanned
 * @returns {Object} Scale factor info
 */
export function scaleFactorForMax(maxVal) {
    // Already full range or minimal data
    if (maxVal === 0 || maxVal >= 32768) {
        return { scaleFactor: 1, effectiveBits: 16, maxSampledValue: maxVal };
    }

    // Determine effective bit depth
    let effectiveBits;
    if (maxVal <= 255) effectiveBits = 8;
    else if (maxVal <= 1023) effectiveBits = 10;
    else if (maxVal <= 4095) effectiveBits = 12;
    else if (maxVal <= 16383) effectiveBits = 14;
    else effectiveBits = 16;

    let scaleFactor = 1;
    if (effectiveBits < 16) {
        const maxForBits = (1 << effectiveBits) - 1;
        scaleFactor = 65535 / maxForBits;
    }

    return { scaleFactor, effectiveBits, maxSampledValue: maxVal };
}

/**
 * Apply scale factor to 16-bit data buffer
 * Modifies buffer in place.
 *
 * @param {ArrayBuffer} buffer - Buffer containing 16-bit data
 * @param {number} scaleFactor - Scale factor to apply
 * @returns {ArrayBuffer} Same buffer (modified in place)
 */
export function scale16bitData(buffer, scaleFactor) {
    if (scaleFactor === 1) return buffer;

    const u16 = new Uint16Array(buffer);
    for (let i = 0; i < u16.length; i++) {
        u16[i] = Math.min(65535, Math.round(u16[i] * scaleFactor));
    }
    return buffer;
}

/**
 * Create a complete SER file parser with all validation
 *
 * @param {File|Blob} file - SER file to parse
 * @returns {Object} Parser object with metadata and read methods
 */
export function useSerParser() {
    let file = null;
    let header = null;
    let frameSize = 0;
    let bpp = 0;
    let scaleFactor = 1;
    let effectiveBits = 0;
    let measuredMax = 0;
    let bayerPattern = { opencv: 'MONO', gpu: -1 };

    /**
     * Initialize parser with file
     */
    async function init(serFile) {
        file = serFile;

        // Read and parse header
        const headerBuf = await file.slice(0, SER_HEADER_SIZE).arrayBuffer();
        header = parseSerHeader(headerBuf);

        // Detect actual bit depth (handles lying headers)
        const bitDepthResult = detectActualBitDepth(header, file.size);
        bpp = bitDepthResult.bpp;
        frameSize = bitDepthResult.frameSize;

        // Validate frame count
        validateFrameCount(header, file.size, frameSize);

        // Detect scale factor for 16-bit data.
        //
        // Scan the first, middle and last frame, not just the first. The scale
        // factor is a hard white point that clamps everything above it, and the
        // first frame is the least representative one in the file: it is
        // routinely captured while the user is still settling focus, gain or
        // framing, so its peak can sit a whole bucket below the rest of the run.
        if (header.pixelDepth > 8) {
            const probeIndices = [...new Set([
                0,
                Math.floor((header.frameCount - 1) / 2),
                header.frameCount - 1,
            ])].filter(i => i >= 0 && i < header.frameCount);

            // One frame at a time: a 4K solar SER is 33 MB a frame, and there is
            // no reason to hold three of them to compute one number. Stop as
            // soon as the answer is settled, so a true 16-bit capture reads one
            // frame and bails partway through it.
            let max = 0;
            for (const i of probeIndices) {
                const offset = getFrameOffset(i, frameSize);
                const buf = await file.slice(offset, offset + frameSize).arrayBuffer();
                max = Math.max(max, maxPixelValue(new Uint16Array(buf), NO_STRETCH_AT));
                if (max >= NO_STRETCH_AT) break;
            }

            const scaleResult = scaleFactorForMax(max);
            scaleFactor = scaleResult.scaleFactor;
            effectiveBits = scaleResult.effectiveBits;
            measuredMax = scaleResult.maxSampledValue;
        }

        // Get Bayer patterns
        bayerPattern = {
            opencv: getOpenCVBayerPattern(header.colorID),
            gpu: getGpuBayerPattern(header.colorID),
        };

        return getMetadata();
    }

    /**
     * Get parsed metadata
     */
    function getMetadata() {
        if (!header) throw new Error('Parser not initialized');

        return {
            width: header.width,
            height: header.height,
            frameCount: header.frameCount,
            pixelDepth: header.pixelDepth,
            bytesPerPixel: bpp,
            channels: getChannels(header.colorID),
            frameSize,
            colorID: header.colorID,
            bayerPattern,
            scaleFactor,
            effectiveBits,
            measuredMax,
            needsDemosaic: needsDemosaic(header.colorID),
            isRgbPassthrough: isRgbColor(header.colorID),
            isBgr: header.colorID === SER_COLOR_BGR,
            littleEndian: header.littleEndian !== 0,
            observer: header.observer,
            instrument: header.instrument,
            telescope: header.telescope,
        };
    }

    /**
     * Read raw frame data
     * @param {number} frameIndex - Frame index (0-based)
     * @returns {ArrayBuffer} Raw frame data
     */
    async function readFrame(frameIndex) {
        if (!header) throw new Error('Parser not initialized');
        if (frameIndex < 0 || frameIndex >= header.frameCount) {
            throw new Error(`Frame index ${frameIndex} out of range (0-${header.frameCount - 1})`);
        }

        const offset = getFrameOffset(frameIndex, frameSize);
        return await file.slice(offset, offset + frameSize).arrayBuffer();
    }

    /**
     * Read frame as typed array
     */
    async function readFrameTyped(frameIndex) {
        const buffer = await readFrame(frameIndex);
        return header.pixelDepth > 8 ? new Uint16Array(buffer) : new Uint8Array(buffer);
    }

    /**
     * Read frame with scale factor applied (for 16-bit data)
     */
    async function readFrameScaled(frameIndex) {
        const buffer = await readFrame(frameIndex);
        if (scaleFactor > 1 && header.pixelDepth > 8) {
            scale16bitData(buffer, scaleFactor);
        }
        return buffer;
    }

    return {
        init,
        getMetadata,
        readFrame,
        readFrameTyped,
        readFrameScaled,
    };
}

/**
 * Create a multi-file SER parser that combines multiple files.
 * Wraps multiple useSerParser instances into a single parser interface.
 */
export function useMultiSerParser() {
    let parsers = [];
    let files = [];
    let combinedMetadata = null;
    let frameOffsets = []; // [0, file1FrameCount, file1+file2FrameCount, ...]

    async function init(inputFiles) {
        files = inputFiles;
        parsers = [];
        frameOffsets = [0];

        for (const file of inputFiles) {
            const parser = useSerParser();
            await parser.init(file);
            parsers.push(parser);

            const meta = parser.getMetadata();
            frameOffsets.push(frameOffsets[frameOffsets.length - 1] + meta.frameCount);
        }

        // Validate all files have matching dimensions, colorID, and bit depth. Collect
        // every mismatch so the UI can highlight all offenders at once.
        const firstMeta = parsers[0].getMetadata();
        const firstName = files[0].name;
        const mismatches = [];
        for (let i = 1; i < parsers.length; i++) {
            const meta = parsers[i].getMetadata();
            const reasons = [];
            if (meta.width !== firstMeta.width || meta.height !== firstMeta.height) {
                reasons.push(`${meta.width}×${meta.height} vs ${firstMeta.width}×${firstMeta.height}`);
            }
            if (meta.colorID !== firstMeta.colorID) {
                reasons.push('different color format');
            }
            if (meta.pixelDepth !== firstMeta.pixelDepth) {
                reasons.push(`${meta.pixelDepth}-bit vs ${firstMeta.pixelDepth}-bit`);
            }
            if (reasons.length) {
                mismatches.push({ name: files[i].name, reasons });
            }
        }
        if (mismatches.length) {
            const names = mismatches.map(m => `"${m.name}" (${m.reasons.join(', ')})`).join(', ');
            const noun = mismatches.length === 1 ? 'file' : 'files';
            throw new UserError(
                `${mismatches.length} ${noun} don't match the reference "${firstName}" (${firstMeta.width}×${firstMeta.height}, ${firstMeta.pixelDepth}-bit): ${names}. Remove them from the list below, or cancel and pick "Batch mode" to stack them separately.`,
                { mismatchedFileNames: mismatches.map(m => m.name) }
            );
        }

        const totalFrames = frameOffsets[frameOffsets.length - 1];
        combinedMetadata = {
            ...firstMeta,
            frameCount: totalFrames,
            fileCount: inputFiles.length,
            fileNames: inputFiles.map(f => f.name),
        };

        return combinedMetadata;
    }

    function getMetadata() {
        return combinedMetadata;
    }

    function mapFrameIndex(globalIndex) {
        for (let i = 0; i < parsers.length; i++) {
            if (globalIndex < frameOffsets[i + 1]) {
                return { parserIndex: i, localIndex: globalIndex - frameOffsets[i] };
            }
        }
        throw new Error(`Frame index ${globalIndex} out of range`);
    }

    async function readFrame(globalIndex) {
        const { parserIndex, localIndex } = mapFrameIndex(globalIndex);
        return parsers[parserIndex].readFrame(localIndex);
    }

    async function readFrameTyped(globalIndex) {
        const { parserIndex, localIndex } = mapFrameIndex(globalIndex);
        return parsers[parserIndex].readFrameTyped(localIndex);
    }

    async function readFrameScaled(globalIndex) {
        const { parserIndex, localIndex } = mapFrameIndex(globalIndex);
        return parsers[parserIndex].readFrameScaled(localIndex);
    }

    return {
        init,
        getMetadata,
        readFrame,
        readFrameTyped,
        readFrameScaled,
    };
}

export default useSerParser;
