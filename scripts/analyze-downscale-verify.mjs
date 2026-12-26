// Verifies public/gpu/analyzeScale.js, the sizing maths behind the automatic
// analysis downscale. Pure functions, no GPU, so this runs anywhere:
//
//   node scripts/analyze-downscale-verify.mjs
//
// What it is guarding against, in order of how badly each would bite:
//   1. A device that CAN analyse a frame being told it cannot (the regression
//      that sent 12MP Android RAW to "open this on a desktop" on a phone).
//   2. decimateBayerFrames rotating the CFA phase. Swap the phase and red and
//      blue trade places silently, which is the exact class of bug
//      composables/libRawCfa.js exists to prevent on the other side.
//   3. Decimating instead of averaging, which aliases, and aliasing is what
//      Tenengrad scores, which would scramble the frame ranking.
import {
    ANALYZE_FACTOR_MAX,
    calcLargestPerFrameBufferBytes,
    chooseAnalyzeFactor,
    decimateBayerFrames,
} from '../public/gpu/analyzeScale.js';
import * as shaders from '../public/gpu/shaders.js';

const MB = 1048576;
let failures = 0;
const check = (name, cond, detail = '') => {
    if (cond) { console.log(`  ok    ${name}`); return; }
    failures++;
    console.log(`  FAIL  ${name}${detail ? '  ' + detail : ''}`);
};

console.log('\nchooseAnalyzeFactor');
// Real device limits observed in analytics: 43% of Android reports 128MB,
// 29% reports 256MB, iOS reports 683-1024MB.
const fits = (w, h, bd, f, lim) =>
    calcLargestPerFrameBufferBytes(Math.ceil(w / f), Math.ceil(h / f), bd) * 1.2 <= lim;

for (const [label, w, h, bd, lim] of [
    ['1080p 8-bit on 128MB', 1920, 1080, 8, 128 * MB],
    ['4K 8-bit on 128MB', 3840, 2160, 8, 128 * MB],
    ['12.6MP RAW 16-bit on 128MB', 4096, 3072, 16, 128 * MB],
    ['12.6MP RAW 16-bit on 256MB', 4096, 3072, 16, 256 * MB],
    ['24.2MP RAW 16-bit on 128MB', 6024, 4020, 16, 128 * MB],
    ['50.3MP RAW 16-bit on 128MB', 8192, 6144, 16, 128 * MB],
    ['24.2MP RAW 16-bit on 1024MB', 6024, 4020, 16, 1024 * MB],
]) {
    const f = chooseAnalyzeFactor(w, h, bd, lim, 1);
    check(`${label} -> factor ${f} fits`, fits(w, h, bd, f, lim),
        `needs ${(calcLargestPerFrameBufferBytes(Math.ceil(w / f), Math.ceil(h / f), bd) * 1.2 / MB).toFixed(0)}MB`);
}

// Smallest factor that works, so a roomy device loses no precision.
check('full res kept when it fits', chooseAnalyzeFactor(1920, 1080, 8, 2048 * MB, 1) === 1);
check('factor is the SMALLEST that fits',
    chooseAnalyzeFactor(4096, 3072, 16, 128 * MB, 1) === 2,
    `got ${chooseAnalyzeFactor(4096, 3072, 16, 128 * MB, 1)}`);
// The checkbox is a floor, never a ceiling.
check('manual floor raises a factor of 1', chooseAnalyzeFactor(1920, 1080, 8, 2048 * MB, 2) === 2);
check('manual floor never lowers what the device needs',
    chooseAnalyzeFactor(6024, 4020, 16, 128 * MB, 2) >= 4);
check('never exceeds ANALYZE_FACTOR_MAX',
    chooseAnalyzeFactor(40000, 30000, 16, 1, 1) <= ANALYZE_FACTOR_MAX);
check('tiny frames are not shrunk', chooseAnalyzeFactor(80, 80, 8, 1, 1) === 1,
    `got ${chooseAnalyzeFactor(80, 80, 8, 1, 1)}`);

console.log('\ndecimateBayerFrames');
// Build an RGGB mosaic with a distinct constant per phase. If the phase is
// preserved, every output phase must come back as its own constant.
const W = 64, H = 48;
const PHASE = { R: 1000, G1: 2000, G2: 3000, B: 4000 };
const mosaic = new Uint16Array(W * H);
for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
        const even = (y % 2 === 0);
        mosaic[y * W + x] = even ? (x % 2 === 0 ? PHASE.R : PHASE.G1)
                                 : (x % 2 === 0 ? PHASE.G2 : PHASE.B);
    }
}
for (const factor of [2, 4]) {
    const out = decimateBayerFrames([{ data: mosaic, index: 0 }], W, H, factor);
    const d = out.frames[0].data;
    check(`f=${factor} output dims even`, out.width % 2 === 0 && out.height % 2 === 0,
        `${out.width}x${out.height}`);
    check(`f=${factor} output dims = src/${factor}`,
        out.width === W / factor && out.height === H / factor, `${out.width}x${out.height}`);
    let phaseOk = true;
    for (let y = 0; y < out.height && phaseOk; y++) {
        for (let x = 0; x < out.width; x++) {
            const even = (y % 2 === 0);
            const want = even ? (x % 2 === 0 ? PHASE.R : PHASE.G1)
                              : (x % 2 === 0 ? PHASE.G2 : PHASE.B);
            if (d[y * out.width + x] !== want) { phaseOk = false; break; }
        }
    }
    check(`f=${factor} CFA phase preserved (no R/B swap)`, phaseOk);
    check(`f=${factor} index carried through`, out.frames[0].index === 0);
    check(`f=${factor} type preserved`, d instanceof Uint16Array);
}

// Averaging, not stride sampling: a ramp on one phase must come back as the
// mean of the block, which stride sampling would get wrong.
const ramp = new Uint16Array(W * H);
for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) ramp[y * W + x] = x;
const rOut = decimateBayerFrames([{ data: ramp, index: 0 }], W, H, 2);
// Output red at (0,0) averages source red columns 0 and 2 of rows 0 and 2 => 1.
check('box average, not stride sample', rOut.frames[0].data[0] === 1,
    `got ${rOut.frames[0].data[0]}, stride sampling would give 0`);

check('factor 1 is a passthrough',
    decimateBayerFrames([{ data: mosaic, index: 0 }], W, H, 1).width === W);
check('declines rather than producing a degenerate frame',
    decimateBayerFrames([{ data: mosaic, index: 0 }], W, H, 64).width === W);

console.log('\nrgbaDownscaleShader');
// Both of these have already shipped as bugs once each, and neither is caught
// by `node --check` (it does not follow imports) nor by any JS test, because a
// broken shader only fails when a GPU tries to compile it — which in practice
// means "every stack on the machine dies and you find out from the app".
const ds = shaders.rgbaDownscaleShader;
check('shader export exists', typeof ds === 'string' && ds.length > 0);
// A backtick inside the WGSL closes the template literal early, which turns
// the rest of shaders.js into a syntax error and takes the whole worker with it.
check('no backtick inside the WGSL literal', !ds.includes('`'));
// `f` is the frame index from gid.z. Redeclaring it for the factor is a WGSL
// compile error AND shadows srcFrameStride's frame offset.
const declaresF = (ds.match(/^\s*let\s+f\s*=/gm) || []).length;
check('declares `f` exactly once (frame index)', declaresF === 1, `found ${declaresF}`);
check('factor variable is named fac', /let\s+fac\s*=\s*max\(params\.factor/.test(ds));
check('frame stride still uses the frame index', ds.includes('f * srcFrameStride'));
check('params struct carries factor', /factor:\s*u32/.test(ds));
// 8 u32 fields = the 32-byte uniform buffer the worker allocates.
const fieldCount = (ds.match(/^\s+\w+:\s*u32,$/gm) || []).length;
check('params struct is still 8 u32 (32-byte uniform)', fieldCount === 8, `found ${fieldCount}`);

console.log(failures === 0 ? '\nAll checks passed.\n' : `\n${failures} CHECK(S) FAILED.\n`);
process.exit(failures === 0 ? 0 : 1);
