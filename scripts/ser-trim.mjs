// Copy the first N frames of a SER capture into a new SER.
//
// Usage:
//   node scripts/ser-trim.mjs <in.ser> <out.ser> [frames=120] [--spread]
//
// Why: the sweep wants real captures, and some of them are enormous. The Mars
// capture CROP_OVERHANG_WIP.md is written about is 1.4GB / 14124 frames, which
// is not something to run on every sweep. ffmpeg cannot help here - SER is not
// a container it knows - so this does the one thing needed.
//
// --spread takes the frames evenly across the whole capture instead of off the
// front, which matters more than it sounds. The defect CROP_OVERHANG_WIP.md is
// about is driven by how far the planet's centroid wanders from the frame
// centre, and that envelope builds up over a 14000-frame capture. The first 150
// frames of the Mars file stack cleanly at a 55% margin - the exact margin the
// full file stripes at - because a prefix carries almost none of the drift.
// A strided trim keeps the envelope in a file small enough to run every time.
//
// SER layout (same fields scripts/limb-ser.mjs reads):
//   0..177     header; frame count is an int32 at offset 38
//   178..      frameCount * (width * height * bytesPerPixel * planes)
//   then       OPTIONAL trailer of frameCount int64 timestamps
//
// The trailer is optional in the format and absent in some writers, so its
// presence is derived from the file size rather than assumed. Getting that
// wrong would silently append frame bytes as timestamps, or truncate the last
// frame, and the reader would still open the file.
import { openSync, readSync, writeSync, closeSync, statSync } from 'node:fs';

const argv = process.argv.slice(2);
const spread = argv.includes('--spread') && argv.splice(argv.indexOf('--spread'), 1);
const [inPath, outPath, framesArg] = argv;
if (!inPath || !outPath) {
    console.error('usage: node scripts/ser-trim.mjs <in.ser> <out.ser> [frames=120]');
    process.exit(2);
}
const wanted = Number(framesArg || 120);

const fd = openSync(inPath, 'r');
const header = Buffer.alloc(178);
readSync(fd, header, 0, 178, 0);

const colorId = header.readInt32LE(18);
const width = header.readInt32LE(26);
const height = header.readInt32LE(30);
const depth = header.readInt32LE(34);
const frameCount = header.readInt32LE(38);

// colorID 100 (RGB) and 101 (BGR) carry three planes; everything else is one,
// mono or Bayer alike - a Bayer frame is still one sample per pixel.
const planes = (colorId === 100 || colorId === 101) ? 3 : 1;
const bytesPerPixel = depth > 8 ? 2 : 1;
const frameBytes = width * height * bytesPerPixel * planes;

const fileBytes = statSync(inPath).size;
const pixelBytes = frameCount * frameBytes;
const trailerBytes = fileBytes - 178 - pixelBytes;
const hasTimestamps = trailerBytes === frameCount * 8;
if (trailerBytes !== 0 && !hasTimestamps) {
    console.error(`unexpected trailing ${trailerBytes} bytes (expected 0 or ${frameCount * 8}); refusing to guess`);
    closeSync(fd);
    process.exit(1);
}

const take = Math.min(wanted, frameCount);
console.log(`${inPath}`);
console.log(`  ${width}x${height}, ${depth}-bit, colorID ${colorId}, ${planes} plane(s), ${frameCount} frames`);
// Which source frames to copy. Strided sampling keeps the first and last
// frames, so the drift envelope survives.
const stride = spread && take > 1 ? (frameCount - 1) / (take - 1) : 1;
const sourceIndex = (i) => (spread ? Math.min(frameCount - 1, Math.round(i * stride)) : i);
console.log(`  timestamps: ${hasTimestamps ? 'yes' : 'no'}  ->  taking ${take} frames` +
    (spread ? ` spread across all ${frameCount} (stride ~${stride.toFixed(1)})` : ' from the front'));

const out = openSync(outPath, 'w');
const patched = Buffer.from(header);
patched.writeInt32LE(take, 38);
writeSync(out, patched, 0, 178, 0);

// Streamed in frame-sized chunks: the whole point is not to hold 1.4GB.
const buf = Buffer.alloc(frameBytes);
for (let i = 0; i < take; i++) {
    readSync(fd, buf, 0, frameBytes, 178 + sourceIndex(i) * frameBytes);
    writeSync(out, buf, 0, frameBytes, 178 + i * frameBytes);
}

if (hasTimestamps) {
    const ts = Buffer.alloc(take * 8);
    const one = Buffer.alloc(8);
    for (let i = 0; i < take; i++) {
        readSync(fd, one, 0, 8, 178 + pixelBytes + sourceIndex(i) * 8);
        one.copy(ts, i * 8);
    }
    writeSync(out, ts, 0, take * 8, 178 + take * frameBytes);
}

closeSync(fd);
closeSync(out);
console.log(`  wrote ${outPath} (${(statSync(outPath).size / 1048576).toFixed(1)}MB)`);
