// Build a small synthetic SER capture.
//
// Usage:
//   node scripts/ser-synth.mjs <out.ser> [frames=1400] [size=100] [--no-timestamps]
//
// Why this exists: SER ends with an OPTIONAL trailer of one int64 timestamp per
// frame, and validateFrameCount() used to divide the whole payload by the frame
// size, counting that trailer as frames. It only invents a frame once the
// trailer exceeds one frame - above frameSize/8 frames - so the smallest file
// that reproduces it in the wild was a 1.4GB, 14124-frame Mars capture, and
// every trim of it was too short to show the bug.
//
// With a 100x100 frame the threshold is 1250 frames, so 1400 frames and 14MB
// reproduce exactly the same condition. The invented frame reads the timestamps
// as pixels: monotonically increasing counters, which look like regular
// vertical striping through a Bayer mosaic, and which score top on Tenengrad
// because noise is all gradient - so it sorts to the head of the quality
// selector and into the stack.
//
// The disc drifts a little frame to frame, so the file also exercises per-frame
// centring rather than sitting perfectly still.
import { openSync, writeSync, closeSync, statSync } from 'node:fs';

const argv = process.argv.slice(2);
const noTimestamps = argv.includes('--no-timestamps') && argv.splice(argv.indexOf('--no-timestamps'), 1);
const [outPath, framesArg, sizeArg] = argv;
if (!outPath) {
    console.error('usage: node scripts/ser-synth.mjs <out.ser> [frames=1400] [size=100] [--no-timestamps]');
    process.exit(2);
}
const frames = Number(framesArg || 1400);
const size = Number(sizeArg || 100);
const frameBytes = size * size;

const header = Buffer.alloc(178);
header.write('LUCAM-RECORDER', 0, 'latin1');
header.writeInt32LE(0, 14);        // LuID
header.writeInt32LE(8, 18);        // ColorID 8 = RGGB
header.writeInt32LE(0, 22);        // LittleEndian flag
header.writeInt32LE(size, 26);     // width
header.writeInt32LE(size, 30);     // height
header.writeInt32LE(8, 34);        // bits per plane
header.writeInt32LE(frames, 38);   // frame count - correct, on purpose
header.write('eise synthetic', 42, 'latin1');

const out = openSync(outPath, 'w');
writeSync(out, header, 0, 178, 0);

// A limb-darkened disc on a dark sky, laid down as an RGGB mosaic so the
// reader's demosaic has something real to do.
const radius = size * 0.3;
let seed = 7;
const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };

const frame = Buffer.alloc(frameBytes);
for (let f = 0; f < frames; f++) {
    // Drift up to a couple of pixels, so per-frame centring is exercised.
    const cx = size / 2 + Math.sin(f / 40) * 2;
    const cy = size / 2 + Math.cos(f / 55) * 2;
    for (let y = 0; y < size; y++) {
        for (let x = 0; x < size; x++) {
            const dx = x - cx, dy = y - cy;
            const d = Math.sqrt(dx * dx + dy * dy);
            let v;
            if (d <= radius) {
                const limb = Math.sqrt(Math.max(0, 1 - (d / radius) * (d / radius)));
                v = 40 + 190 * limb * (0.85 + 0.15 * Math.sin(x / 7) * Math.cos(y / 9));
            } else {
                v = 3 + rnd() * 4;
            }
            // RGGB: red at even/even, blue at odd/odd, green elsewhere. Give the
            // channels different levels so a phase error is visible as colour.
            const isR = (x % 2 === 0) && (y % 2 === 0);
            const isB = (x % 2 === 1) && (y % 2 === 1);
            const gain = isR ? 1.0 : (isB ? 0.55 : 0.8);
            frame[y * size + x] = Math.max(0, Math.min(255, Math.round(v * gain)));
        }
    }
    writeSync(out, frame, 0, frameBytes, 178 + f * frameBytes);
}

if (!noTimestamps) {
    // One int64 per frame, monotonically increasing: the exact content that got
    // read as a phantom frame.
    const ts = Buffer.alloc(frames * 8);
    let t = 0x08D0000000000000n;
    for (let f = 0; f < frames; f++) {
        ts.writeBigUInt64LE(t, f * 8);
        t += 100000n;
    }
    writeSync(out, ts, 0, ts.length, 178 + frames * frameBytes);
}

closeSync(out);

const bytes = statSync(outPath).size;
const trailer = bytes - 178 - frames * frameBytes;
console.log(`${outPath}: ${size}x${size}, ${frames} frames, ${(bytes / 1048576).toFixed(1)}MB`);
console.log(`  trailer ${trailer} bytes vs one frame ${frameBytes} bytes` +
    (trailer >= frameBytes
        ? `  -> reproduces the phantom-frame condition (${Math.floor(trailer / frameBytes)} invented)`
        : '  -> too short to invent a frame'));
console.log(`  naive (fileSize-178)/frameSize = ${Math.floor((bytes - 178) / frameBytes)}, header says ${frames}`);
