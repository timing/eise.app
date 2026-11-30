// Verify the SER 16-bit white-point detection, and optionally probe a real SER.
//
// A 16-bit SER usually carries 8/10/12/14-bit camera data, so the parser lifts
// it to the full container with a scale factor derived from the brightest pixel
// it can find. That scale factor is a HARD WHITE POINT: scale16bitData() clamps
// everything above it. Measure the max one bucket too low and real highlights
// are clipped away before anything downstream ever sees them — and on a Bayer
// sensor the clipping lands on whichever channel the measurement missed.
//
// Part 1 always runs: builds synthetic Bayer frames where one CFA phase is the
// brightest and asserts the detector finds it, for all four mosaics. This is
// the regression guard for the phase-blind sampling bug (an even stride on an
// even-width frame only ever lands on even columns, so BGGR and GRBG never had
// their red phase measured).
//
// Part 2 runs when given a file path: prints the real header, the white point
// we pick, and the per-channel peaks, so a "my red channel is clipped" report
// can be answered from the user's own capture.
//
// Usage:
//   node scripts/ser-levels-probe.mjs                       # synthetic only
//   node scripts/ser-levels-probe.mjs /path/Saturn.ser      # + real file
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

// useSerParser is otherwise dependency-free, but it imports UserError from
// useSentryReporting, which drags in @sentry/vue and Vue — neither of which
// loads under plain Node. Swap that one import for a local stand-in and load
// the real source, so this probe tests the shipping code rather than a copy.
const here = dirname(fileURLToPath(import.meta.url));
const source = (await readFile(join(here, '../composables/useSerParser.js'), 'utf8'))
    .replace(/^import \{ UserError \}.*$/m, 'class UserError extends Error {}');
const {
    SER_HEADER_SIZE,
    SER_COLOR_MONO,
    SER_COLOR_RGGB,
    SER_COLOR_GRBG,
    SER_COLOR_GBRG,
    SER_COLOR_BGGR,
    parseSerHeader,
    detectScaleFactor,
    maxPixelValue,
    scaleFactorForMax,
    getFrameSize,
    getFrameOffset,
    getOpenCVBayerPattern,
} = await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`);

let failures = 0;
function check(label, actual, expected) {
    const ok = actual === expected;
    if (!ok) failures++;
    console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${label.padEnd(52)} got=${actual} want=${expected}`);
}

// Which CFA phase sits at (x, y) for each SER colorID, using the industry
// naming the SER header uses (top-left 2x2), not OpenCV's inverted naming.
// MONO has no mosaic: every site is the same channel. Kept explicit so a mono
// SER prints one honest peak instead of three invented ones.
const PHASE = {
    [SER_COLOR_MONO]: () => 'MONO',
    [SER_COLOR_RGGB]: (x, y) => (y & 1 ? (x & 1 ? 'B' : 'G') : (x & 1 ? 'G' : 'R')),
    [SER_COLOR_BGGR]: (x, y) => (y & 1 ? (x & 1 ? 'R' : 'G') : (x & 1 ? 'G' : 'B')),
    [SER_COLOR_GRBG]: (x, y) => (y & 1 ? (x & 1 ? 'G' : 'B') : (x & 1 ? 'R' : 'G')),
    [SER_COLOR_GBRG]: (x, y) => (y & 1 ? (x & 1 ? 'G' : 'R') : (x & 1 ? 'B' : 'G')),
};

const PATTERN_NAME = {
    [SER_COLOR_MONO]: 'MONO',
    [SER_COLOR_RGGB]: 'RGGB',
    [SER_COLOR_BGGR]: 'BGGR',
    [SER_COLOR_GRBG]: 'GRBG',
    [SER_COLOR_GBRG]: 'GBRG',
};

// A frame big enough that the old 5000-sample stride was even: that stride is
// what made the detector blind to half the mosaic, so the guard has to run at a
// realistic planetary frame size, not on a toy 8x8.
const W = 1936, H = 1096;

function syntheticFrame(colorID, peaks, background = 12) {
    const f = new Uint16Array(W * H);
    const cx = W / 2, cy = H / 2, r = 60;
    const phaseAt = PHASE[colorID];
    for (let y = 0; y < H; y++) {
        for (let x = 0; x < W; x++) {
            const d = Math.hypot(x - cx, y - cy);
            const lum = d < r ? 1 - 0.3 * (d / r) : 0;
            f[y * W + x] = Math.round(peaks[phaseAt(x, y)] * lum) + background;
        }
    }
    return f;
}

console.log('\n=== Brightest CFA phase is found, whichever phase it is ===');
console.log(`    ${W}x${H} frame, red-dominant disk (R=1192 G=992 B=442 at peak)`);
for (const colorID of [SER_COLOR_RGGB, SER_COLOR_BGGR, SER_COLOR_GRBG, SER_COLOR_GBRG]) {
    const frame = syntheticFrame(colorID, { R: 1180, G: 980, B: 430 });
    const { effectiveBits } = detectScaleFactor(frame);
    // Red peaks at 1192, which needs the 12-bit bucket. Picking 10 bits means
    // the red phase was never measured and red would be clamped at 65535.
    check(`${PATTERN_NAME[colorID]} red-dominant disk`, effectiveBits, 12);
}

console.log('\n=== MONO has no mosaic, but is stretched by the same white point ===');
{
    // A mono solar/lunar SER: no CFA phases to miss, but the old 5000-sample
    // stride could still walk straight past the brightest pixel on a frame that
    // is mostly background.
    const frame = syntheticFrame(SER_COLOR_MONO, { MONO: 1180 });
    const { effectiveBits, scaleFactor, maxSampledValue } = detectScaleFactor(frame);
    check('MONO disk finds its peak', maxSampledValue, 1192);
    check('MONO disk -> 12-bit', effectiveBits, 12);
    check('MONO brightest pixel stays under 65535', maxSampledValue * scaleFactor <= 65535, true);
}

console.log('\n=== The two-pixels-per-word scan agrees with a plain walk ===');
{
    const plain = (d) => { let m = 0; for (let i = 0; i < d.length; i++) if (d[i] > m) m = d[i]; return m; };

    // Odd pixel count: the last pixel falls outside the paired walk.
    const odd = Uint16Array.from([7, 3, 9, 2, 4095]);
    check('odd length keeps the trailing pixel', maxPixelValue(odd), plain(odd));

    // Peak in the high half of a word vs the low half.
    check('peak in low half', maxPixelValue(Uint16Array.from([4000, 1, 2, 3])), 4000);
    check('peak in high half', maxPixelValue(Uint16Array.from([1, 4000, 2, 3])), 4000);

    // A view whose byteOffset is not 4-byte aligned must fall back, not throw.
    const backing = new Uint16Array([1, 2222, 3, 4]);
    const unaligned = new Uint16Array(backing.buffer, 2, 3);
    check('unaligned view falls back', maxPixelValue(unaligned), plain(unaligned));

    check('empty frame', maxPixelValue(new Uint16Array(0)), 0);

    // Early exit: anything >= 16384 settles the answer, so the scan may stop
    // before the true max. The returned value must still be >= the threshold,
    // and must still resolve to "no stretch".
    const highFirst = Uint16Array.from([20000, 5, 60000, 6]);
    const stopped = maxPixelValue(highFirst, 16384);
    check('early exit returns a settling value', stopped >= 16384, true);
    check('early exit still means no stretch', scaleFactorForMax(stopped).scaleFactor, 1);
    check('no early exit below the threshold', maxPixelValue(Uint16Array.from([1, 16383, 2]), 16384), 16383);
}

console.log('\n=== Bucket boundaries ===');
check('max 255  -> 8-bit', scaleFactorForMax(255).effectiveBits, 8);
check('max 256  -> 10-bit', scaleFactorForMax(256).effectiveBits, 10);
check('max 4095 -> 12-bit', scaleFactorForMax(4095).effectiveBits, 12);
check('max 4096 -> 14-bit', scaleFactorForMax(4096).effectiveBits, 14);
check('max 32768 -> no stretch', scaleFactorForMax(32768).scaleFactor, 1);
check('empty frame -> no stretch', scaleFactorForMax(0).scaleFactor, 1);

console.log('\n=== Nothing is clamped by the white point it picks ===');
for (const colorID of [SER_COLOR_RGGB, SER_COLOR_BGGR, SER_COLOR_GRBG, SER_COLOR_GBRG]) {
    const frame = syntheticFrame(colorID, { R: 1180, G: 980, B: 430 });
    const { scaleFactor } = detectScaleFactor(frame);
    const scaledMax = maxPixelValue(frame) * scaleFactor;
    check(`${PATTERN_NAME[colorID]} brightest pixel stays under 65535`, scaledMax <= 65535, true);
}

const path = process.argv[2];
if (!path) {
    console.log(`\n${failures ? `${failures} FAILURES` : 'all checks passed'}`);
    console.log('Pass a .ser path to probe a real capture.\n');
    process.exit(failures ? 1 : 0);
}

console.log(`\n=== ${path} ===`);
const bytes = await readFile(path);
const buf = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
const header = parseSerHeader(buf.slice(0, SER_HEADER_SIZE));
const frameSize = getFrameSize(header.width, header.height, header.pixelDepth, header.colorID);
const frameCount = Math.floor((buf.byteLength - SER_HEADER_SIZE) / frameSize);

console.log(`  ${header.width}x${header.height}  ${header.pixelDepth}-bit  colorID=${header.colorID} (${getOpenCVBayerPattern(header.colorID)})`);
console.log(`  ${frameCount} frames  observer="${header.observer}" instrument="${header.instrument}"`);

if (header.pixelDepth <= 8) {
    console.log('  8-bit data: no container stretch is applied, nothing to clip.\n');
    process.exit(failures ? 1 : 0);
}

// Same probe set the parser uses: first, middle, last.
const probeIndices = [...new Set([0, Math.floor((frameCount - 1) / 2), frameCount - 1])]
    .filter(i => i >= 0 && i < frameCount);

let max = 0;
let oldMax = 0;          // what the pre-fix sampler would have measured
const perChannel = { R: 0, G: 0, B: 0, MONO: 0 };
const phaseAt = PHASE[header.colorID] || (() => 'MONO');
const sampledPhases = new Set();

for (const i of probeIndices) {
    const offset = getFrameOffset(i, frameSize);
    const frame = new Uint16Array(buf.slice(offset, offset + frameSize));
    max = Math.max(max, maxPixelValue(frame));
    if (i === 0) oldMax = oldSampler(frame, header.width, phaseAt, sampledPhases);
    for (let y = 0; y < header.height; y++) {
        for (let x = 0; x < header.width; x++) {
            const v = frame[y * header.width + x];
            const c = phaseAt(x, y);
            if (v > perChannel[c]) perChannel[c] = v;
        }
    }
}

const now = scaleFactorForMax(max);
const before = scaleFactorForMax(oldMax);

console.log(`\n  scanned frames ${probeIndices.join(', ')}`);
console.log(`  before: sampled max ${oldMax} (phases ${[...sampledPhases].sort().join('+') || 'none'}) -> ${before.effectiveBits}-bit -> scale ${before.scaleFactor.toFixed(3)}x`);
console.log(`  after : true max    ${max} (all phases)      -> ${now.effectiveBits}-bit -> scale ${now.scaleFactor.toFixed(3)}x`);

if (now.scaleFactor === 1 && before.scaleFactor === 1) {
    console.log(`\n  VERDICT: data already fills the container, no stretch either way.`);
    console.log(`           This file can never show a difference. Pick one whose`);
    console.log(`           brightest pixel is below 16384.\n`);
    process.exit(failures ? 1 : 0);
}

console.log(`\n  per-channel peaks (before -> after):`);
for (const [c, peak] of Object.entries(perChannel)) {
    if (!peak) continue;
    const wasScaled = Math.round(peak * before.scaleFactor);
    const nowScaled = Math.round(peak * now.scaleFactor);
    const wasVerdict = wasScaled > 65535 ? `CLIPPED ${(wasScaled / 65535).toFixed(2)}x over` : `${(wasScaled / 65535 * 100).toFixed(0)}%`;
    const nowVerdict = nowScaled > 65535 ? `CLIPPED ${(nowScaled / 65535).toFixed(2)}x over` : `${(nowScaled / 65535 * 100).toFixed(0)}%`;
    console.log(`    ${c}: raw ${String(peak).padStart(6)}   before ${wasVerdict.padEnd(22)} after ${nowVerdict}`);
}

const clippedBefore = Object.entries(perChannel).filter(([, p]) => p && p * before.scaleFactor > 65535).map(([c]) => c);
console.log();
if (before.scaleFactor === now.scaleFactor) {
    console.log(`  VERDICT: both land in the same ${now.effectiveBits}-bit bucket, so this file`);
    console.log(`           stacks identically before and after the fix.`);
} else if (clippedBefore.length) {
    console.log(`  VERDICT: AFFECTED. ${clippedBefore.join('+')} was being clipped and is not any more.`);
} else {
    console.log(`  VERDICT: the stretch changes (${before.scaleFactor.toFixed(2)}x -> ${now.scaleFactor.toFixed(2)}x) so the stack`);
    console.log(`           comes out darker, but nothing was actually clipped before.`);
}
console.log();

process.exit(failures ? 1 : 0);

/**
 * The pre-fix sampler, kept here so a real file can be judged against it: ~5000
 * samples at step = length / 5000. Also records which CFA phases that stride
 * actually visited, which is the whole bug.
 */
function oldSampler(frameData, width, phaseOf, phasesSeen) {
    const sampleSize = Math.min(5000, frameData.length);
    const step = Math.max(1, Math.floor(frameData.length / sampleSize));
    let maxVal = 0;
    for (let i = 0; i < frameData.length && i < sampleSize * step; i += step) {
        phasesSeen.add(phaseOf(i % width, Math.floor(i / width)));
        if (frameData[i] > maxVal) maxVal = frameData[i];
    }
    return maxVal;
}
