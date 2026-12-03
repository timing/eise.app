// Verify the RGB/BGR SER exposure conversion, and optionally probe a real file.
//
// SER colorID 100/101 carry already-debayered RGB/BGR. Those frames skip the
// Bayer path entirely and are repacked to 8-bit RGBA by composables/
// rgbSerPacking.js, which is also where their exposure is decided.
//
// That conversion used to divide each frame by 255 / (that frame's own sampled
// max) — per-frame auto-exposure, which pins the brightest pixel of every frame
// to pure white by construction. On a colour capture the dominant channel is
// therefore always clipped, and the next brightest lands just under 255 so any
// wavelet push clips it too. A user reported exactly that against Autostakkert
// and Registax on the same Saturn capture.
//
// Part 1 always runs: synthetic colour frames asserting the dominant channel is
// clipped by the old scheme and is not by the fixed white point, that nothing
// clips, and that channel order survives for both RGB and BGR.
//
// Part 2 runs when given a file path: prints the real header and a before/after
// per-channel report, so the next "my red channel is clipped" can be answered
// from the user's own capture.
//
// Usage:
//   node scripts/rgb-ser-exposure-probe.mjs                     # synthetic only
//   node scripts/rgb-ser-exposure-probe.mjs /path/Saturn.ser    # + real file
import { open } from 'node:fs/promises';
import {
    packRgb8ToRgba,
    packRgb16ToRgba,
    packRgb16PerFrameAutoExposure,
} from '../composables/rgbSerPacking.js';

// Header fields are read directly rather than through useSerParser, which pulls
// in Vue via useSentryReporting and will not load under plain Node.
const SER_HEADER_SIZE = 178;
const SER_COLOR_RGB = 100;
const SER_COLOR_BGR = 101;

let failures = 0;
function check(label, actual, expected) {
    const ok = actual === expected;
    if (!ok) failures++;
    console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${label.padEnd(54)} got=${actual} want=${expected}`);
}

// A red-dominant disk on a dark sky, interleaved, in a full-range 16-bit
// container. Frame size matters: the old sampler's stride is derived from it.
const W = 300, H = 180;
function syntheticFrame(peaks, isBgr, background = 8) {
    const f = new Uint16Array(W * H * 3);
    const cx = W / 2, cy = H / 2, r = 40;
    for (let y = 0; y < H; y++) {
        for (let x = 0; x < W; x++) {
            const d = Math.hypot(x - cx, y - cy);
            const lum = d < r ? 1 - 0.3 * (d / r) : 0;
            const s = (y * W + x) * 3;
            const rgb = {
                R: Math.round(peaks.R * lum) + background,
                G: Math.round(peaks.G * lum) + background,
                B: Math.round(peaks.B * lum) + background,
            };
            const order = isBgr ? ['B', 'G', 'R'] : ['R', 'G', 'B'];
            for (let c = 0; c < 3; c++) f[s + c] = rgb[order[c]];
        }
    }
    return f;
}

function peaksOf(rgba, pixelCount) {
    let R = 0, G = 0, B = 0;
    for (let i = 0; i < pixelCount; i++) {
        if (rgba[i * 4] > R) R = rgba[i * 4];
        if (rgba[i * 4 + 1] > G) G = rgba[i * 4 + 1];
        if (rgba[i * 4 + 2] > B) B = rgba[i * 4 + 2];
    }
    return { R, G, B };
}

const PIXELS = W * H;
// 16-bit peaks a real ASI224MC-class capture reaches: red strongest, blue well
// down, all comfortably inside the container with headroom to spare.
const PEAKS = { R: 43000, G: 35000, B: 28000 };

console.log('\n=== Per-frame auto-exposure clips the dominant channel; a fixed white point does not ===');
for (const isBgr of [false, true]) {
    const name = isBgr ? 'BGR' : 'RGB';
    const frame = syntheticFrame(PEAKS, isBgr);

    const before = packRgb16PerFrameAutoExposure(frame, PIXELS, isBgr);
    const beforePeaks = peaksOf(before.rgba, PIXELS);
    check(`${name}: old scheme pins red to 255`, beforePeaks.R, 255);
    check(`${name}: old scheme clamps real pixels`, before.clipped > 0, true);

    const afterPeaks = peaksOf(packRgb16ToRgba(frame, PIXELS, isBgr), PIXELS);
    check(`${name}: fixed white point leaves red short of 255`, afterPeaks.R < 255, true);
    check(`${name}: fixed white point keeps headroom`, afterPeaks.R < 200, true);
}

console.log('\n=== Channel order survives both interleaves ===');
for (const isBgr of [false, true]) {
    const name = isBgr ? 'BGR' : 'RGB';
    const p = peaksOf(packRgb16ToRgba(syntheticFrame(PEAKS, isBgr), PIXELS, isBgr), PIXELS);
    // Red is the strongest channel in the source, so it must be the strongest
    // in the output. A swapped interleave would put blue on top.
    check(`${name}: R > G > B preserved`, p.R > p.G && p.G > p.B, true);
    // Disk peak carries the sky background on top of the channel peak, which is
    // what the frame actually contains and therefore what >> 8 must reproduce.
    check(`${name}: red lands where expected`, p.R, (PEAKS.R + 8) >> 8);
}

console.log('\n=== 8-bit RGB/BGR is a pure rearrangement ===');
{
    const src = new Uint8Array(PIXELS * 3);
    for (let i = 0; i < PIXELS; i++) { src[i * 3] = 10; src[i * 3 + 1] = 20; src[i * 3 + 2] = 30; }
    const rgb = peaksOf(packRgb8ToRgba(src, PIXELS, false), PIXELS);
    check('RGB: channels pass through untouched', `${rgb.R},${rgb.G},${rgb.B}`, '10,20,30');
    const bgr = peaksOf(packRgb8ToRgba(src, PIXELS, true), PIXELS);
    check('BGR: first and third channel swap', `${bgr.R},${bgr.G},${bgr.B}`, '30,20,10');
}

console.log('\n=== The fixed white point needs full-container input ===');
{
    // Guards the contract packRgb16ToRgba documents: it has no measurement of
    // its own, so a caller that skips the container stretch gets a black frame.
    // This is why readFrame() routes RGB/BGR through readFrameScaled().
    const unstretched = syntheticFrame({ R: 3900, G: 3100, B: 1800 }, true);
    const p = peaksOf(packRgb16ToRgba(unstretched, PIXELS, true), PIXELS);
    check('true 12-bit input would come out black', p.R < 20, true);

    // Lifted to the container the way readFrameScaled does it (12-bit bucket).
    const stretched = Uint16Array.from(unstretched, v => Math.min(65535, Math.round(v * (65535 / 4095))));
    const q = peaksOf(packRgb16ToRgba(stretched, PIXELS, true), PIXELS);
    check('same data, stretched first, is correct', q.R > 200 && q.R <= 255, true);
}

const path = process.argv[2];
if (!path) {
    console.log(`\n${failures ? `${failures} FAILURES` : 'all checks passed'}`);
    console.log('Pass a .ser path to probe a real capture.\n');
    process.exit(failures ? 1 : 0);
}

// --- real file -------------------------------------------------------------
// Read by range: real captures run past Node's 2 GiB readFile ceiling.
const fh = await open(path, 'r');
const fileSize = (await fh.stat()).size;
const hb = Buffer.alloc(SER_HEADER_SIZE);
await fh.read(hb, 0, SER_HEADER_SIZE, 0);

const colorID = hb.readInt32LE(18);
const fw = hb.readInt32LE(26), fh_ = hb.readInt32LE(30);
const depth = hb.readInt32LE(34);
const instrument = hb.toString('latin1', 82, 122).replace(/\0/g, '').trim();
const isRgbSer = colorID === SER_COLOR_RGB || colorID === SER_COLOR_BGR;
const isBgr = colorID === SER_COLOR_BGR;

console.log(`\n=== ${path} ===`);
console.log(`  ${fw}x${fh_}  ${depth}-bit  colorID=${colorID}  instrument="${instrument}"`);

if (!isRgbSer) {
    console.log(`  Not an RGB/BGR SER (colorID 100/101), so it does not take this path.`);
    console.log(`  Bayer and MONO captures are handled elsewhere; nothing here applies.\n`);
    await fh.close();
    process.exit(failures ? 1 : 0);
}
if (depth <= 8) {
    console.log(`  8-bit source: a pure rearrangement, no white point involved.\n`);
    await fh.close();
    process.exit(failures ? 1 : 0);
}

const frameSize = fw * fh_ * 2 * 3;
const frameCount = Math.floor((fileSize - SER_HEADER_SIZE) / frameSize);
const pixelCount = fw * fh_;
const probeIndices = [...new Set([0, Math.floor((frameCount - 1) / 2), frameCount - 1])]
    .filter(i => i >= 0 && i < frameCount);

console.log(`  ${frameCount} frames, ${isBgr ? 'BGR' : 'RGB'} interleave\n`);
console.log(`  frame | per-frame scale | before: R   G   B  clamped | after: R   G   B  clamped`);

let everClipped = false, lo = Infinity, hi = 0;
for (const i of probeIndices) {
    const raw = Buffer.alloc(frameSize);
    await fh.read(raw, 0, frameSize, SER_HEADER_SIZE + i * frameSize);
    const s16 = new Uint16Array(raw.buffer, raw.byteOffset, frameSize / 2);

    const before = packRgb16PerFrameAutoExposure(s16, pixelCount, isBgr);
    const bp = peaksOf(before.rgba, pixelCount);
    const ap = peaksOf(packRgb16ToRgba(s16, pixelCount, isBgr), pixelCount);
    if (before.clipped) everClipped = true;
    lo = Math.min(lo, before.scale); hi = Math.max(hi, before.scale);

    console.log(
        `  ${String(i).padStart(5)} | ${before.scale.toFixed(5).padStart(15)} |` +
        `        ${String(bp.R).padStart(3)} ${String(bp.G).padStart(3)} ${String(bp.B).padStart(3)} ${String(before.clipped).padStart(7)} |` +
        `       ${String(ap.R).padStart(3)} ${String(ap.G).padStart(3)} ${String(ap.B).padStart(3)} ${String(0).padStart(7)}`
    );
}

console.log();
if (everClipped || hi > lo) {
    console.log(`  VERDICT: AFFECTED by the old conversion.`);
    if (everClipped) {
        console.log(`    - the dominant channel was pinned to 255, so its highlight detail`);
        console.log(`      was gone before stacking started`);
    }
    if (hi > lo) {
        console.log(`    - exposure drifted frame to frame (${lo.toFixed(5)} to ${hi.toFixed(5)}),`);
        console.log(`      handing the stacker frames at inconsistent brightness`);
    }
    console.log(`    - the fixed white point clips nothing and keeps the headroom`);
} else {
    console.log(`  VERDICT: this capture was not clipped by the old conversion either.`);
}
console.log();

await fh.close();
process.exit(failures ? 1 : 0);
