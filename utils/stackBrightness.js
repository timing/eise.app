// Does a finished stack actually contain anything?
//
// A stack can complete every step and still hand the post-processor an image
// with no signal in it. Analytics put this at ~1.1% of all finished jobs
// (gallery-api/scripts/black-stack-scan.mjs): 42 of 3,941 in a 30-day window,
// concentrated in image sequences from phone cameras. Until now nothing in the
// pipeline noticed, so the user saw a black canvas and we saw a success.
//
// This measures the float32 stack output, which is the source of truth (the
// canvas is display-only), and classifies it. Deliberately dependency-free so
// `node scripts/stack-brightness-check.mjs` can exercise the thresholds
// without a browser.
//
// WHY THESE THRESHOLDS
//
// The healthy population is nowhere near the boundary: across 3,399 finished
// jobs carrying the reference-frame line, the median peak was 180-229/255
// depending on reader, and every reader's zero rate was under 3%. So the band
// between "obviously fine" and "obviously dead" is wide and empty, and the
// rules below sit deep inside the empty part rather than close to real data.
//
//   black       nothing at all. The brightest sampled pixel is 0/255.
//   near_black  nothing worth recovering: the peak is at or below 24/255 AND
//               fewer than 0.01% of pixels reach 4/255.
//
// The second rule needs both halves. `litFraction` alone would flag a small
// but perfectly good subject (a 40px planet on a 12 MP frame is 0.01% of the
// pixels), and the peak alone would flag a dim-but-real capture that stretches
// fine. A frame fails only when it is both dim overall and empty of subject.
//
// Hot pixels are handled by sampling rather than by a percentile: the stride
// skips most of them, and a handful of stuck pixels cannot lift `litFraction`
// above 1e-4 on any frame big enough for this to matter.
//
// KNOWN MISS: a dead frame carrying a few hundred stuck-bright pixels reads as
// not-black, because its peak is 255. That is the right call rather than a
// bug: sparse bright points on black is also exactly what a star field looks
// like, and separating the two needs spatial analysis this does not do. The
// real DNG cases are unaffected - black-level subtraction had already zeroed
// their hot pixels by the time the stack reached here, so they land in
// `black`. scripts/stack-brightness-check.mjs pins this case.

// Rec. 709 luma. Matches how the stack is flattened for the 8-bit preview, so
// "max 0/255" here means the same thing the user sees on the canvas.
const LUMA_R = 0.2126, LUMA_G = 0.7152, LUMA_B = 0.0722;

// Examine at most this many pixels. A 6960x4640 stack is 32 MP and this runs
// on the main thread right as the post-processor paints, so it has to be cheap;
// 500k samples is ~1.5% of that frame and still 500k independent chances to
// find a lit pixel.
const MAX_SAMPLES = 500_000;

// A pixel counts as "lit" at or above this 8-bit level. Below 4/255 is within
// the noise of a dark frame and survives no stretch worth doing.
export const LIT_LEVEL = 4;
// Peak at or below this, with nothing lit, is unrecoverable.
export const NEAR_BLACK_MAX = 24;
// Fraction of pixels that must be lit for the image to count as having content.
export const MIN_LIT_FRACTION = 1e-4;

/**
 * Measure an RGBA float32 stack result (channels 0.0-1.0).
 *
 * @param {Float32Array} data   RGBA, 4 floats per pixel, 0.0-1.0
 * @param {number} width
 * @param {number} height
 * @returns {{max8:number, mean8:number, litFraction:number, sampled:number,
 *            verdict:('black'|'near_black'|null)}}
 */
export function measureStackBrightness(data, width, height) {
	const pixels = width * height;
	if (!data || !pixels || data.length < pixels * 4) {
		throw new Error('measureStackBrightness: buffer does not match dimensions');
	}

	// Stride in pixels. Odd-ish strides avoid locking onto a column pattern
	// (Bayer phase, JPEG block edges) that a power-of-two stride would alias to.
	let stride = Math.max(1, Math.floor(pixels / MAX_SAMPLES));
	if (stride > 1 && stride % 2 === 0) stride++;

	const hist = new Uint32Array(256);
	let sampled = 0;
	for (let p = 0; p < pixels; p += stride) {
		const i = p * 4;
		const y = LUMA_R * data[i] + LUMA_G * data[i + 1] + LUMA_B * data[i + 2];
		// NaN fails both comparisons and lands in bin 0, which is the right
		// answer: a NaN-poisoned accumulator renders black.
		const v = y > 1 ? 255 : y > 0 ? Math.round(y * 255) : 0;
		hist[v]++;
		sampled++;
	}

	let max8 = 0, sum = 0, lit = 0;
	for (let v = 0; v < 256; v++) {
		const c = hist[v];
		if (!c) continue;
		max8 = v;
		sum += v * c;
		if (v >= LIT_LEVEL) lit += c;
	}

	const mean8 = sampled ? sum / sampled : 0;
	const litFraction = sampled ? lit / sampled : 0;

	let verdict = null;
	if (max8 === 0) verdict = 'black';
	else if (max8 <= NEAR_BLACK_MAX && litFraction < MIN_LIT_FRACTION) verdict = 'near_black';

	return { max8, mean8, litFraction, sampled, verdict };
}

/** One-line summary for the in-app log. */
export function describeStackBrightness(stats) {
	const lit = (stats.litFraction * 100).toFixed(4);
	const base = `peak ${stats.max8}/255, mean ${stats.mean8.toFixed(2)}/255, lit ${lit}% of ${stats.sampled.toLocaleString()} sampled px`;
	if (stats.verdict === 'black') return `${base} - the stack is black`;
	if (stats.verdict === 'near_black') return `${base} - the stack is almost black`;
	return base;
}
