// Pure sizing maths for the analysis downscale. No WebGPU, no DOM, no `self`,
// so `scripts/analyze-downscale-verify.mjs` can exercise it in Node, the same
// arrangement composables/libRawCfa.js has with scripts/libraw-probe.mjs.
//
// The problem this solves: maxStorageBufferBindingSize is a per-BINDING cap and
// not a memory budget. Android devices that refuse a 211MB binding report
// maxBufferSize of 2048-4096MB, and 43% of them report exactly the 128MB
// WebGPU spec floor. So the frame has to be analysed smaller, and these are the
// two halves of doing that: how small, and how to shrink a Bayer mosaic without
// destroying its colour filter phase.

/**
 * Per-frame contribution to the LARGEST single buffer. maxBufferSize is a
 * per-buffer limit in WebGPU (not a total-memory budget), so batch sizing
 * should be constrained by the biggest buffer, not the sum. Reduction buffers
 * scale with numWorkgroups (not pixelCount) and are always tiny — skipped here.
 */
export function calcLargestPerFrameBufferBytes(width, height, bitDepth = 8) {
    const pixelCount = width * height;
    const rgbaBpp = bitDepth === 16 ? 16 : 4;
    return pixelCount * Math.max(
        4,          // pixelBuffer
        rgbaBpp,    // rgbaBuffer (4 or 16 B/px)
        6 * 4,      // momentsPixelBuffer — usually the largest at 24 B/px
        4 * 4       // boundsPixelBuffer
    );
}

/**
 * Largest power-of-two downscale we will apply to the analysis pass. 8 takes a
 * 50MP phone RAW to 0.8MP, which is still far more than crop detection or
 * sharpness ranking need; beyond that the bounds get too coarse to centre a
 * small planet reliably.
 */
export const ANALYZE_FACTOR_MAX = 8;
/** Below this, halving buys nothing and the box filter starts eating the target. */
export const ANALYZE_SIZE_FLOOR = 64;
/**
 * Pick the analysis downscale factor for one frame on THIS device.
 *
 * The constraint is maxStorageBufferBindingSize, which is a per-BINDING cap and
 * NOT a memory cap: the same Android devices that refuse a 211MB binding report
 * maxBufferSize of 2048-4096MB. 43% of Android reports exactly 128MB and 29%
 * exactly 256MB, i.e. the WebGPU spec floors rather than anything about the
 * hardware. So the fix is to make the biggest single buffer smaller, and the
 * cheapest way to do that is to analyse at reduced resolution — crop detection
 * and Tenengrad ranking do not need full resolution, only the stack does.
 *
 * Returns the SMALLEST power of two that fits, so a device with headroom keeps
 * analysing at full resolution and nothing changes for it. `floorFactor` is the
 * manual "Low-res crop detection" setting: it raises the floor (the user asking
 * for speed), it never lowers what the device requires.
 *
 * Returns 1 when even the full-resolution frame fits, and ANALYZE_FACTOR_MAX
 * when nothing fits — the caller still has to decide whether that is usable.
 */
export function chooseAnalyzeFactor(width, height, bitDepth, limitBytes, floorFactor = 1) {
    let factor = Math.max(1, floorFactor);
    if (!(limitBytes > 0)) return factor;
    while (factor <= ANALYZE_FACTOR_MAX) {
        const w = Math.ceil(width / factor);
        const h = Math.ceil(height / factor);
        // Stop shrinking once the frame is too small to analyse meaningfully,
        // even if that means we still do not fit; assertGpuCanFitFrame reports
        // the honest failure rather than us silently analysing a thumbnail.
        if (factor > 1 && (w < ANALYZE_SIZE_FLOOR || h < ANALYZE_SIZE_FLOOR)) return Math.max(1, factor / 2);
        if (calcLargestPerFrameBufferBytes(w, h, bitDepth) * 1.2 <= limitBytes) return factor;
        factor *= 2;
    }
    return ANALYZE_FACTOR_MAX;
}

/**
 * Box-filter a Bayer mosaic down by `factor`, per CFA phase.
 *
 * The RGBA downscale shader cannot help the Bayer path: it runs AFTER demosaic,
 * and for a 16-bit mosaic the rgbaBuffer it reads is already 16 B/px (201MB for
 * a 12.6MP RAW) which is the thing that blew the limit in the first place. So
 * raw has to be shrunk BEFORE it reaches the GPU, and that has to respect the
 * CFA: naively box-filtering a mosaic averages red with green.
 *
 * Each output 2x2 CFA block averages the corresponding factor x factor grid of
 * SOURCE blocks, phase by phase, so the result is a smaller mosaic with the
 * same Bayer pattern and the same phase at its origin. Output dimensions stay
 * even for the same reason. Averaging rather than decimating matters: plain
 * stride sampling aliases, and aliasing is exactly what Tenengrad scores, which
 * would scramble the frame ranking this pass exists to produce.
 */
export function decimateBayerFrames(frames, width, height, factor) {
    if (factor <= 1) return { frames, width, height };
    const blocksX = Math.floor(width / (2 * factor));
    const blocksY = Math.floor(height / (2 * factor));
    if (blocksX < 1 || blocksY < 1) return { frames, width, height };
    const outW = blocksX * 2;
    const outH = blocksY * 2;
    const samples = factor * factor;

    const out = frames.map((frame) => {
        const src = frame.data;
        const dst = src instanceof Uint16Array ? new Uint16Array(outW * outH) : new Uint8Array(outW * outH);
        for (let by = 0; by < blocksY; by++) {
            for (let bx = 0; bx < blocksX; bx++) {
                // Top-left source pixel of the factor x factor block grid.
                const sx0 = bx * 2 * factor;
                const sy0 = by * 2 * factor;
                for (let py = 0; py < 2; py++) {
                    for (let px = 0; px < 2; px++) {
                        let sum = 0;
                        for (let oy = 0; oy < factor; oy++) {
                            const sy = sy0 + oy * 2 + py;
                            const row = sy * width;
                            for (let ox = 0; ox < factor; ox++) {
                                sum += src[row + sx0 + ox * 2 + px];
                            }
                        }
                        dst[(by * 2 + py) * outW + bx * 2 + px] = sum / samples;
                    }
                }
            }
        }
        return { ...frame, data: dst };
    });
    return { frames: out, width: outW, height: outH };
}
