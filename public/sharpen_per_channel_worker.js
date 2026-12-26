// color_channel_worker.js
// Supports both 8-bit (array of 0-255) and 16-bit (Float32Array 0.0-1.0) modes
let wasmInstance;
// The glue is fetched with the same cache-bust the parent passed us. Without
// it a rebuilt .wasm can be paired with a cached glue from before the rebuild,
// which fails at the first call to a newly exported function.
const cacheBust = self.location.search || '';
let wasmModuleURL = new URL('/wavelet_sharpen_worker.js' + cacheBust, import.meta.url).toString();

// Every message MUST produce exactly one reply. wavelet_worker.js counts
// replies to know when a frame is complete, so a dropped or thrown task leaves
// its counter short and the whole chain hangs with the spinner up. The old code
// kept a single `pendingTask` that later messages overwrote, and started a
// fresh import per message while the first was still in flight.
const queue = [];
let loading = null;

self.addEventListener('message', (e) => {
	const { imageData, width, height, gains, floors, is16bit } = e.data;
	queue.push({ imageData, width, height, gains, floors, is16bit: is16bit || false });

	if (wasmInstance) {
		flush();
		return;
	}
	if (!loading) {
		loading = import(wasmModuleURL)
			.then(async (module) => {
				// The glue resolves the .wasm relative to its own URL, which drops
				// the query string, so busting the glue alone would still allow a
				// stale binary to be paired with a fresh loader. locateFile puts
				// the same token on the binary.
				wasmInstance = await module.default({
					locateFile: (path) => '/' + path + cacheBust,
				});
				flush();
			})
			.catch((err) => {
				// Fail every queued task rather than leaving the caller waiting.
				const message = `Wavelet WASM failed to load: ${err && err.message ? err.message : err}`;
				while (queue.length) {
					queue.shift();
					self.postMessage({ error: message });
				}
				loading = null;
			});
	}
});

function flush() {
	while (queue.length) {
		const task = queue.shift();
		try {
			processImageData(task.imageData, task.width, task.height, task.gains, task.floors, task.is16bit);
		} catch (err) {
			self.postMessage({ error: err && err.message ? err.message : String(err) });
		}
	}
}

function processImageData(imageData, width, height, gains, floors, is16bit) {
	let floatData;

	if (is16bit) {
		// 16-bit mode: input is already Float32Array in 0-1 range
		floatData = imageData instanceof Float32Array ? imageData : new Float32Array(imageData);
	} else {
		// 8-bit mode: normalize from 0-255 to 0-1
		floatData = Float32Array.from(imageData, val => val / 255.0);
	}

	// Allocate memory and process data
	const numBytes = floatData.length * floatData.BYTES_PER_ELEMENT;
	const ptr = wasmInstance._malloc(numBytes);
	// The gain and floor arrays go into the heap too: wavelet_bands takes them
	// as float* so the five bands can be weighted independently.
	const gainPtr = wasmInstance._malloc(5 * 4);
	const floorPtr = wasmInstance._malloc(5 * 4);
	let heapFloatArray = new Float32Array(wasmInstance.HEAPF32.buffer, ptr, floatData.length);
	heapFloatArray.set(floatData);
	new Float32Array(wasmInstance.HEAPF32.buffer, gainPtr, 5).set(gains);
	new Float32Array(wasmInstance.HEAPF32.buffer, floorPtr, 5).set(floors);
	wasmInstance._wavelet_bands(ptr, width, height, gainPtr, floorPtr);
	// Copy result BEFORE freeing to avoid use-after-free
	let modifiedData = new Float32Array(wasmInstance.HEAPF32.buffer, ptr, floatData.length);
	const resultCopy = new Float32Array(modifiedData);
	wasmInstance._free(ptr);
	wasmInstance._free(gainPtr);
	wasmInstance._free(floorPtr);

	if (is16bit) {
		// 16-bit mode: return Float32Array directly (already in 0-1 range)
		self.postMessage(resultCopy);
	} else {
		// 8-bit mode: denormalize and return Uint8ClampedArray
		const processedData = Uint8ClampedArray.from(resultCopy, val => val * 255.0);
		self.postMessage(processedData);
	}
}

