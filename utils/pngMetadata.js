/**
 * PNG and JPEG metadata: read text/EXIF out of an incoming file, write it back
 * into an outgoing one.
 *
 * Why this exists: every PNG eise.app produced before this was bare. Canvas
 * `toBlob`/`toDataURL` emit IHDR + IDAT + IEND and nothing else, and fast-png
 * was called without its `text` option, so neither an export nor a gallery
 * upload said anything about where the image came from. Worse, the gallery's
 * "upload an Eise stack" picker redraws the file through a 2D canvas, which
 * destroys whatever metadata the user's own file arrived with.
 *
 * Everything here works on raw bytes rather than through an encoder, so one
 * implementation covers all three export paths (canvas 8-bit, fast-png 16-bit,
 * gallery upload) and both directions.
 *
 * Chunk layout, for reference:
 *   length(4) type(4) data(length) crc(4)   // crc covers type + data
 *   tEXt: keyword \0 text                            (Latin-1)
 *   iTXt: keyword \0 flag(1) method(1) lang \0 translated \0 text   (UTF-8)
 *   zTXt: keyword \0 method(1) deflate(text)
 *   eXIf: a TIFF stream, byte-identical to a JPEG APP1 payload minus "Exif\0\0"
 */

const PNG_SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

// Chunks we carry across a re-encode. Text is provenance; eXIf is the camera
// data. Anything else (colour profiles, timestamps) is tied to the pixels we
// just replaced, so copying it forward would be a lie.
const CARRIED_TYPES = ['tEXt', 'iTXt', 'zTXt', 'eXIf'];

let crcTable = null;
function crc32(bytes) {
	if (!crcTable) {
		crcTable = new Int32Array(256);
		for (let n = 0; n < 256; n++) {
			let c = n;
			for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
			crcTable[n] = c;
		}
	}
	let c = -1;
	for (let i = 0; i < bytes.length; i++) c = crcTable[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
	return (c ^ -1) >>> 0;
}

export function isPng(bytes) {
	if (!bytes || bytes.length < 8) return false;
	return PNG_SIG.every((b, i) => bytes[i] === b);
}

export function isJpeg(bytes) {
	return !!bytes && bytes.length > 3 && bytes[0] === 0xff && bytes[1] === 0xd8;
}

/** Walk a PNG's chunks. Returns [{ type, data, start, end }]. */
export function readChunks(bytes) {
	if (!isPng(bytes)) return [];
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const chunks = [];
	let off = 8;
	while (off + 8 <= bytes.length) {
		const len = view.getUint32(off);
		// A corrupt length would otherwise walk us off the end or loop forever.
		if (len > bytes.length - off - 12) break;
		const type = String.fromCharCode(bytes[off + 4], bytes[off + 5], bytes[off + 6], bytes[off + 7]);
		chunks.push({ type, data: bytes.subarray(off + 8, off + 8 + len), start: off, end: off + 12 + len });
		if (type === 'IEND') break;
		off += 12 + len;
	}
	return chunks;
}

async function inflate(bytes) {
	if (typeof DecompressionStream === 'undefined') return null;
	try {
		const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate'));
		return new Uint8Array(await new Response(stream).arrayBuffer());
	} catch {
		return null;
	}
}

const latin1 = bytes => String.fromCharCode(...bytes);
const utf8 = bytes => new TextDecoder().decode(bytes);

function splitAtNull(data, from = 0) {
	const idx = data.indexOf(0, from);
	return idx < 0 ? null : { head: data.subarray(from, idx), rest: idx + 1 };
}

/**
 * All text chunks as a plain { keyword: value } map. Async because zTXt and
 * compressed iTXt need inflating; those are skipped if the browser has no
 * DecompressionStream rather than failing the read.
 */
export async function readPngText(bytes) {
	const out = {};
	for (const chunk of readChunks(bytes)) {
		const split = splitAtNull(chunk.data);
		if (!split) continue;
		const keyword = latin1(split.head);
		if (chunk.type === 'tEXt') {
			out[keyword] = latin1(chunk.data.subarray(split.rest));
		} else if (chunk.type === 'zTXt') {
			const raw = await inflate(chunk.data.subarray(split.rest + 1));
			if (raw) out[keyword] = latin1(raw);
		} else if (chunk.type === 'iTXt') {
			const compressed = chunk.data[split.rest] === 1;
			const lang = splitAtNull(chunk.data, split.rest + 2);
			if (!lang) continue;
			const translated = splitAtNull(chunk.data, lang.rest);
			if (!translated) continue;
			const body = chunk.data.subarray(translated.rest);
			const raw = compressed ? await inflate(body) : body;
			if (raw) out[keyword] = utf8(raw);
		}
	}
	return out;
}

/** The eXIf chunk's TIFF payload, or null. */
export function readPngExif(bytes) {
	const chunk = readChunks(bytes).find(c => c.type === 'eXIf');
	return chunk ? chunk.data.slice() : null;
}

/**
 * A JPEG's EXIF payload, stripped of the "Exif\0\0" prefix so it is already in
 * the form a PNG eXIf chunk wants.
 */
export function readJpegExif(bytes) {
	if (!isJpeg(bytes)) return null;
	let off = 2;
	while (off + 4 <= bytes.length) {
		if (bytes[off] !== 0xff) break;
		const marker = bytes[off + 1];
		// Standalone markers carry no length; SOS means pixel data from here on.
		if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { off += 2; continue; }
		if (marker === 0xda || marker === 0xd9) break;
		const len = (bytes[off + 2] << 8) | bytes[off + 3];
		if (len < 2) break;
		if (marker === 0xe1) {
			const seg = bytes.subarray(off + 4, off + 2 + len);
			if (latin1(seg.subarray(0, 4)) === 'Exif') return seg.subarray(6).slice();
		}
		off += 2 + len;
	}
	return null;
}

/** Everything we know how to read, from either format, in one shape. */
export async function readImageMetadata(bytes) {
	if (isPng(bytes)) {
		return { format: 'png', text: await readPngText(bytes), exif: readPngExif(bytes) };
	}
	if (isJpeg(bytes)) {
		return { format: 'jpeg', text: {}, exif: readJpegExif(bytes) };
	}
	return { format: 'unknown', text: {}, exif: null };
}

function buildChunk(type, data) {
	const out = new Uint8Array(12 + data.length);
	const view = new DataView(out.buffer);
	view.setUint32(0, data.length);
	for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
	out.set(data, 8);
	view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
	return out;
}

// PNG keywords are Latin-1, 1-79 chars, no leading/trailing/double spaces.
function normalizeKeyword(keyword) {
	const k = String(keyword).replace(/[^\x20-\x7e]/g, '').replace(/\s+/g, ' ').trim().slice(0, 79);
	return k || null;
}

function textChunk(keyword, value) {
	const str = String(value);
	// tEXt where the value survives Latin-1 intact, iTXt (uncompressed UTF-8)
	// otherwise. Uncompressed because these payloads are small and a plain
	// chunk stays readable in any hex dump or exiftool output.
	if (/^[\x20-\x7e\n\r\t]*$/.test(str)) {
		const kw = [...keyword].map(c => c.charCodeAt(0));
		const body = [...str].map(c => c.charCodeAt(0));
		return buildChunk('tEXt', new Uint8Array([...kw, 0, ...body]));
	}
	const enc = new TextEncoder();
	const kw = enc.encode(keyword);
	const body = enc.encode(str);
	return buildChunk('iTXt', new Uint8Array([...kw, 0, 0, 0, 0, 0, ...body]));
}

/**
 * Write text chunks (and optionally an eXIf chunk) into a PNG, replacing any
 * existing chunk with the same keyword. Chunks land right after IHDR, which is
 * where every decoder expects ancillary data and where exiftool reports from.
 *
 * @param {Uint8Array|ArrayBuffer} input
 * @param {{ text?: Record<string,string|null|undefined>, exif?: Uint8Array|null }} meta
 * @returns {Uint8Array} the original bytes if it is not a PNG
 */
export function writePngMetadata(input, meta = {}) {
	const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
	if (!isPng(bytes)) return bytes;

	const text = {};
	for (const [rawKey, rawValue] of Object.entries(meta.text || {})) {
		if (rawValue === null || rawValue === undefined || rawValue === '') continue;
		const key = normalizeKeyword(rawKey);
		if (key) text[key] = String(rawValue);
	}
	const replacing = new Set(Object.keys(text));
	const hasExif = meta.exif && meta.exif.length;

	const chunks = readChunks(bytes);
	if (!chunks.length) return bytes;

	const parts = [bytes.subarray(0, 8)];
	let injected = false;
	for (const chunk of chunks) {
		// Drop the old copy of any keyword we are about to rewrite, so a
		// re-export does not leave two conflicting Eise-Pipeline values behind.
		if (['tEXt', 'iTXt', 'zTXt'].includes(chunk.type)) {
			const split = splitAtNull(chunk.data);
			if (split && replacing.has(latin1(split.head))) continue;
		}
		if (hasExif && chunk.type === 'eXIf') continue;
		parts.push(bytes.subarray(chunk.start, chunk.end));
		if (chunk.type === 'IHDR' && !injected) {
			injected = true;
			for (const [key, value] of Object.entries(text)) parts.push(textChunk(key, value));
			if (hasExif) parts.push(buildChunk('eXIf', meta.exif));
		}
	}

	const total = parts.reduce((n, p) => n + p.length, 0);
	const out = new Uint8Array(total);
	let off = 0;
	for (const part of parts) { out.set(part, off); off += part.length; }
	return out;
}

/** Blob in, Blob out. Returns the original if it is not a PNG. */
export async function writePngMetadataToBlob(blob, meta) {
	if (!blob) return blob;
	const bytes = new Uint8Array(await blob.arrayBuffer());
	if (!isPng(bytes)) return blob;
	return new Blob([writePngMetadata(bytes, meta)], { type: 'image/png' });
}

/** Carry an incoming file's text + EXIF into an outgoing PNG unchanged. */
export function carriedFrom(metadata) {
	if (!metadata) return { text: {}, exif: null };
	return { text: { ...(metadata.text || {}) }, exif: metadata.exif || null };
}

export { CARRIED_TYPES };
