/**
 * 16-bit PNG encoder using fast-png
 *
 * Exports Float32Array image data as 16-bit PNG files.
 * fast-png is dynamically imported to avoid bundling overhead when not used.
 */

import { writePngMetadata } from './pngMetadata.js';

let fastPng = null;

/**
 * Load fast-png library
 * @returns {Promise<Object>} fast-png module
 */
async function loadFastPng() {
	if (fastPng) return fastPng;

	// Dynamic import of fast-png
	const module = await import('fast-png');
	fastPng = module;
	return fastPng;
}

/**
 * Encode Float32Array image data as 16-bit PNG (RGB, 48-bit)
 * @param {Float32Array} data - RGBA data in 0.0-1.0 range
 * @param {number} width - Image width
 * @param {number} height - Image height
 * @param {{text?: object, exif?: Uint8Array}|null} metadata - provenance/settings
 *        chunks to splice in (see utils/eiseMetadata.js). Omitted means a bare
 *        PNG, which is what every export produced before this existed.
 * @returns {Promise<Blob>} PNG blob
 */
export async function encode16BitPNG(data, width, height, metadata = null) {
	const { encode } = await loadFastPng();

	// Convert Float32Array RGBA (0.0-1.0) to Uint16Array RGB (0-65535)
	// Skip alpha channel for compatibility with astro software (LSW, etc.)
	const pixelCount = width * height;
	const uint16Data = new Uint16Array(pixelCount * 3);
	const scale = 65535;

	for (let i = 0; i < pixelCount; i++) {
		const srcIdx = i * 4;
		const dstIdx = i * 3;
		uint16Data[dstIdx] = Math.round(Math.max(0, Math.min(1, data[srcIdx])) * scale);
		uint16Data[dstIdx + 1] = Math.round(Math.max(0, Math.min(1, data[srcIdx + 1])) * scale);
		uint16Data[dstIdx + 2] = Math.round(Math.max(0, Math.min(1, data[srcIdx + 2])) * scale);
	}

	// fast-png encode with 16-bit depth, RGB (48-bit, compatible with AutoStakkert/LSW)
	const pngBuffer = encode({
		width,
		height,
		data: uint16Data,
		depth: 16,
		channels: 3  // RGB
	});

	// Chunks are spliced in afterwards rather than handed to fast-png's `text`
	// option, so that text, iTXt (non-ASCII values) and eXIf all go through one
	// implementation shared with the 8-bit canvas exports.
	return new Blob([metadata ? writePngMetadata(pngBuffer, metadata) : pngBuffer], { type: 'image/png' });
}

/**
 * Encode Uint16Array image data as 16-bit PNG (RGB, 48-bit)
 * @param {Uint16Array} uint16Data - RGBA data in 0-65535 range
 * @param {number} width - Image width
 * @param {number} height - Image height
 * @returns {Promise<Blob>} PNG blob
 */
export async function encode16BitPNGFromUint16(uint16Data, width, height) {
	const { encode } = await loadFastPng();

	// Convert RGBA to RGB (skip alpha channel)
	const pixelCount = width * height;
	const rgbData = new Uint16Array(pixelCount * 3);

	for (let i = 0; i < pixelCount; i++) {
		const srcIdx = i * 4;
		const dstIdx = i * 3;
		rgbData[dstIdx] = uint16Data[srcIdx];
		rgbData[dstIdx + 1] = uint16Data[srcIdx + 1];
		rgbData[dstIdx + 2] = uint16Data[srcIdx + 2];
	}

	const pngBuffer = encode({
		width,
		height,
		data: rgbData,
		depth: 16,
		channels: 3  // RGB
	});

	return new Blob([pngBuffer], { type: 'image/png' });
}

/**
 * Encode Image16 object as 16-bit PNG
 * @param {import('./Image16.js').Image16} image16 - Image16 object
 * @returns {Promise<Blob>} PNG blob
 */
export async function encode16BitPNGFromImage16(image16) {
	return encode16BitPNG(image16.data, image16.width, image16.height);
}

/**
 * Download Float32Array image as 16-bit PNG
 * @param {Float32Array} data - RGBA data in 0.0-1.0 range
 * @param {number} width - Image width
 * @param {number} height - Image height
 * @param {string} filename - Download filename
 * @param {{text?: object, exif?: Uint8Array}|null} metadata - see encode16BitPNG
 */
export async function download16BitPNG(data, width, height, filename = 'image_16bit.png', metadata = null) {
	const blob = await encode16BitPNG(data, width, height, metadata);
	const url = URL.createObjectURL(blob);

	const link = document.createElement('a');
	link.href = url;
	link.download = filename;
	document.body.appendChild(link);
	link.click();
	document.body.removeChild(link);

	URL.revokeObjectURL(url);
}

/**
 * Download Image16 object as 16-bit PNG
 * @param {import('./Image16.js').Image16} image16 - Image16 object
 * @param {string} filename - Download filename
 */
export async function download16BitPNGFromImage16(image16, filename = 'image_16bit.png') {
	return download16BitPNG(image16.data, image16.width, image16.height, filename);
}

/**
 * Decode a PNG file and return info about its bit depth
 * @param {ArrayBuffer} buffer - PNG file data
 * @returns {Promise<{width: number, height: number, depth: number, channels: number, data: Uint8Array|Uint16Array, float32Data: Float32Array|null}>}
 */
export async function decodePNG(buffer) {
	const { decode } = await loadFastPng();
	const result = decode(new Uint8Array(buffer));

	// If 16-bit, convert to Float32Array (0.0-1.0 range)
	let float32Data = null;
	if (result.depth === 16) {
		const uint16Data = result.data instanceof Uint16Array
			? result.data
			: new Uint16Array(result.data.buffer, result.data.byteOffset, result.data.byteLength / 2);

		// Convert to float based on channel count
		const pixelCount = result.width * result.height;
		const scale = 1 / 65535;

		if (result.channels === 4) {
			// RGBA - direct conversion
			float32Data = new Float32Array(uint16Data.length);
			for (let i = 0; i < uint16Data.length; i++) {
				float32Data[i] = uint16Data[i] * scale;
			}
		} else if (result.channels === 3) {
			// RGB to RGBA
			float32Data = new Float32Array(pixelCount * 4);
			for (let i = 0; i < pixelCount; i++) {
				float32Data[i * 4] = uint16Data[i * 3] * scale;
				float32Data[i * 4 + 1] = uint16Data[i * 3 + 1] * scale;
				float32Data[i * 4 + 2] = uint16Data[i * 3 + 2] * scale;
				float32Data[i * 4 + 3] = 1.0;
			}
		} else if (result.channels === 2) {
			// Grayscale+Alpha to RGBA
			float32Data = new Float32Array(pixelCount * 4);
			for (let i = 0; i < pixelCount; i++) {
				const v = uint16Data[i * 2] * scale;
				float32Data[i * 4] = v;
				float32Data[i * 4 + 1] = v;
				float32Data[i * 4 + 2] = v;
				float32Data[i * 4 + 3] = uint16Data[i * 2 + 1] * scale;
			}
		} else if (result.channels === 1) {
			// Grayscale to RGBA
			float32Data = new Float32Array(pixelCount * 4);
			for (let i = 0; i < pixelCount; i++) {
				const v = uint16Data[i] * scale;
				float32Data[i * 4] = v;
				float32Data[i * 4 + 1] = v;
				float32Data[i * 4 + 2] = v;
				float32Data[i * 4 + 3] = 1.0;
			}
		}
	}

	return {
		width: result.width,
		height: result.height,
		depth: result.depth,
		channels: result.channels,
		data: result.data,
		float32Data
	};
}
