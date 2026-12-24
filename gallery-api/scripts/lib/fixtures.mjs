// Image fixtures and the upload handshake, shared by every script that posts
// to POST /submissions.
//
// Both halves used to be copy-pasted per script, and both have now moved
// under the API's guard rails: an image has to clear MIN_IMAGE_SIDE (so the
// inlined 1x1 PNGs no longer pass) and an upload has to carry a token from
// GET /submissions/token. Keeping them here means a change to either rule is
// one edit, not a hunt through scripts/.
import { deflateSync } from 'node:zlib';

const CRC_TABLE = (() => {
	const table = new Int32Array(256);
	for (let n = 0; n < 256; n++) {
		let c = n;
		for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
		table[n] = c;
	}
	return table;
})();

function crc32(buf) {
	let c = 0xffffffff;
	for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
	return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
	const len = Buffer.alloc(4);
	len.writeUInt32BE(data.length);
	const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
	const crc = Buffer.alloc(4);
	crc.writeUInt32BE(crc32(body));
	return Buffer.concat([len, body, crc]);
}

// A real 8-bit RGBA PNG of the requested size, mid grey so it is visible if a
// test image ever ends up on screen. Built rather than inlined as base64 so a
// test can ask for whatever size the rule under test needs.
export function pngOfSize(width, height, rgba = [128, 128, 128, 255]) {
	const ihdr = Buffer.alloc(13);
	ihdr.writeUInt32BE(width, 0);
	ihdr.writeUInt32BE(height, 4);
	ihdr[8] = 8;   // bit depth
	ihdr[9] = 6;   // colour type: RGBA
	const row = Buffer.alloc(1 + width * 4);
	for (let x = 0; x < width; x++) row.set(rgba, 1 + x * 4);  // row[0] = filter 0
	const raw = Buffer.concat(Array.from({ length: height }, () => row));
	return Buffer.concat([
		Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
		chunk('IHDR', ihdr),
		chunk('IDAT', deflateSync(raw)),
		chunk('IEND', Buffer.alloc(0)),
	]);
}

// The thumb is only checked for its RIFF/WEBP magic, never decoded, so the
// smallest valid file still does the job on that side.
export const WEBP_1X1 = Buffer.from('UklGRhoAAABXRUJQVlA4TA0AAAAvAAAAEAcQERGIiP4HAA==', 'base64');

// One upload token, from whichever fetch the caller is using: a live base URL
// for the smoke run, or `app.fetch` with an in-process Request for the
// roundtrip tests.
export async function uploadHeaders(fetchFn, base = '') {
	const res = await fetchFn(new Request(`${base}/submissions/token`));
	if (!res.ok) throw new Error(`could not get an upload token (${res.status})`);
	const { token } = await res.json();
	return { 'X-Upload-Token': token };
}
