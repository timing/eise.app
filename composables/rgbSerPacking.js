/**
 * rgbSerPacking.js - packed RGB/BGR -> RGBA conversion for already-debayered SER
 *
 * SER colorID 100 (RGB) and 101 (BGR) carry three interleaved channels per
 * pixel, already demosaiced by the capture software. The GPU's no-demosaic path
 * wants RGBA, so these frames are repacked on the way in.
 *
 * Dependency-free on purpose: scripts/rgb-ser-exposure-probe.mjs tests it under
 * plain Node, the same arrangement libRawCfa.js and scripts/libraw-probe.mjs use
 * for the CFA maths. The conversion decides the exposure every RGB/BGR capture
 * is stacked at, so it is worth being able to test without a browser.
 */

/**
 * Repack one packed 8-bit RGB/BGR frame into RGBA.
 *
 * @param {Uint8Array} src - Interleaved 3-channel frame, 1 byte per channel
 * @param {number} pixelCount - Pixels in the frame
 * @param {boolean} isBgr - True for colorID 101 (BGR), false for 100 (RGB)
 * @param {Uint8Array} [out] - Destination, pixelCount * 4 bytes
 * @returns {Uint8Array} RGBA
 */
export function packRgb8ToRgba(src, pixelCount, isBgr, out = new Uint8Array(pixelCount * 4)) {
    for (let i = 0; i < pixelCount; i++) {
        const s = i * 3;
        out[i * 4]     = isBgr ? src[s + 2] : src[s];
        out[i * 4 + 1] = src[s + 1];
        out[i * 4 + 2] = isBgr ? src[s]     : src[s + 2];
        out[i * 4 + 3] = 255;
    }
    return out;
}

/**
 * Repack one packed 16-bit RGB/BGR frame into 8-bit RGBA, against a FIXED white
 * point.
 *
 * This used to divide each frame by 255 / (that frame's own sampled max), which
 * is per-frame auto-exposure: it forces the brightest pixel of every frame to
 * pure white by construction. On a colour capture the dominant channel is
 * therefore ALWAYS clipped, and the next brightest lands just under 255, so any
 * wavelet push clips that one too.
 *
 * Measured on a reported 16-bit BGR Saturn capture (ASI224MC via PIPP,
 * colorID 101, 300x180, 12000 frames):
 *
 *     before   R 255 (clipped)   G 243-255   B 181-208
 *     after    R 157-171         G 137-143   B 103-115   (~35% headroom)
 *
 * which is the headroom Autostakkert and Registax show for the same file.
 *
 * Two further faults in the old scheme: the max came from a ~3% sample, so
 * anything brighter than it was hard-clamped to 255 rather than scaled, and the
 * scale drifted frame to frame (0.00694-0.00720 there), handing the stacker
 * frames at inconsistent exposure and working against its own brightness
 * normalisation.
 *
 * Callers must hand over data already lifted to the full 16-bit container
 * (readFrameScaled does this), because >> 8 is a fixed white point with no
 * measurement of its own: a true 12-bit frame peaking at 4095 would otherwise
 * land at 15/255.
 *
 * @param {Uint16Array} src16 - Interleaved 3-channel frame, full 16-bit range
 * @param {number} pixelCount - Pixels in the frame
 * @param {boolean} isBgr - True for colorID 101 (BGR), false for 100 (RGB)
 * @param {Uint8Array} [out] - Destination, pixelCount * 4 bytes
 * @returns {Uint8Array} RGBA
 */
export function packRgb16ToRgba(src16, pixelCount, isBgr, out = new Uint8Array(pixelCount * 4)) {
    for (let i = 0; i < pixelCount; i++) {
        const s = i * 3;
        out[i * 4]     = (isBgr ? src16[s + 2] : src16[s])     >> 8;
        out[i * 4 + 1] = src16[s + 1]                          >> 8;
        out[i * 4 + 2] = (isBgr ? src16[s]     : src16[s + 2]) >> 8;
        out[i * 4 + 3] = 255;
    }
    return out;
}

/**
 * The pre-fix conversion, kept so a real capture can be judged against it.
 * Not used in the app. See scripts/rgb-ser-exposure-probe.mjs.
 *
 * @param {Uint16Array} src16 - Interleaved 3-channel frame
 * @param {number} pixelCount - Pixels in the frame
 * @param {boolean} isBgr - True for BGR
 * @returns {{rgba: Uint8Array, scale: number, sampledMax: number, clipped: number}}
 */
export function packRgb16PerFrameAutoExposure(src16, pixelCount, isBgr) {
    let sampledMax = 0;
    const step = Math.max(1, Math.floor(src16.length / 5000));
    for (let i = 0; i < src16.length; i += step) {
        if (src16[i] > sampledMax) sampledMax = src16[i];
    }
    const scale = sampledMax > 0 ? 255 / sampledMax : 1;

    const rgba = new Uint8Array(pixelCount * 4);
    let clipped = 0;
    for (let i = 0; i < pixelCount; i++) {
        const s = i * 3;
        const ch = [
            isBgr ? src16[s + 2] : src16[s],
            src16[s + 1],
            isBgr ? src16[s]     : src16[s + 2],
        ];
        for (let c = 0; c < 3; c++) {
            const v = Math.round(ch[c] * scale);
            if (v > 255) clipped++;
            rgba[i * 4 + c] = Math.min(255, v);
        }
        rgba[i * 4 + 3] = 255;
    }
    return { rgba, scale, sampledMax, clipped };
}
