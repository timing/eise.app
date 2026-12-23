#!/usr/bin/env node
/**
 * avi-codec-probe.mjs - report the codec FourCC of one or more AVI files.
 *
 * Reads only the RIFF header chunks (no frame data), so it is instant even on
 * multi-gigabyte captures. Prints the stream handler from `strh` and the
 * biCompression field from the `strf` BITMAPINFOHEADER, which together decide
 * whether a platform decoder (AVFoundation on macOS, Media Foundation on
 * Windows) can open the file at all. Astro capture software writes raw FourCCs
 * such as Y800, Y16 or DIB (biCompression 0) that no OS decoder handles.
 *
 * Usage: node scripts/avi-codec-probe.mjs <file.avi> [more.avi ...]
 */

import { open } from 'node:fs/promises';

const HEADER_BYTES = 8192;

function fourCC(buf, offset) {
    return String.fromCharCode(...buf.subarray(offset, offset + 4)).replace(/\0/g, ' ').trim();
}

async function probe(path) {
    const fh = await open(path, 'r');
    const buf = Buffer.alloc(HEADER_BYTES);
    const { bytesRead } = await fh.read(buf, 0, HEADER_BYTES, 0);
    await fh.close();
    const head = buf.subarray(0, bytesRead);

    if (fourCC(head, 0) !== 'RIFF' || fourCC(head, 8) !== 'AVI') {
        return { path, error: 'not a RIFF/AVI file' };
    }

    const out = { path, handler: null, compression: null, width: null, height: null, bitCount: null };

    // Walk for the video stream's strh / strf pair.
    for (let i = 12; i + 8 < bytesRead; i += 2) {
        if (fourCC(head, i) !== 'strh') continue;
        const body = i + 8;
        if (fourCC(head, body) !== 'vids') continue;
        out.handler = fourCC(head, body + 4) || '(empty)';

        const strhSize = head.readUInt32LE(i + 4);
        let j = body + strhSize;
        if (j + 8 < bytesRead && fourCC(head, j) === 'strf') {
            const bih = j + 8; // BITMAPINFOHEADER
            out.width = head.readInt32LE(bih + 4);
            out.height = head.readInt32LE(bih + 8);
            out.bitCount = head.readUInt16LE(bih + 14);
            const comp = head.readUInt32LE(bih + 16);
            out.compression = comp === 0 ? 'DIB (uncompressed, 0)' : fourCC(head, bih + 16) || String(comp);
        }
        break;
    }
    return out;
}

const files = process.argv.slice(2);
if (!files.length) {
    console.error('Usage: node scripts/avi-codec-probe.mjs <file.avi> [more.avi ...]');
    process.exit(1);
}

for (const f of files) {
    const r = await probe(f).catch((e) => ({ path: f, error: e.message }));
    if (r.error) {
        console.log(`${r.path}\n  ERROR: ${r.error}`);
        continue;
    }
    console.log(`${r.path}
  handler:     ${r.handler}
  compression: ${r.compression}
  frame:       ${r.width}x${Math.abs(r.height)} @ ${r.bitCount} bpp`);
}
