// Threshold check for utils/stackBrightness.js.
//
//   node scripts/stack-brightness-check.mjs
//
// The detector's whole job is to fire on dead stacks and stay silent on real
// ones, and the cost of a false positive is a popup accusing someone of a
// broken stack while they look at a perfectly good planet. So the cases below
// are mostly the near misses: a small subject, a dim subject, a dark frame
// with hot pixels. Synthetic, because the point is the boundary, not realism.
import {
	measureStackBrightness,
	describeStackBrightness,
	LIT_LEVEL,
	NEAR_BLACK_MAX,
	MIN_LIT_FRACTION,
} from '../utils/stackBrightness.js';

const W = 4096, H = 3072;

/** Blank RGBA float32 frame, every pixel at `level`/255. */
function frame(level = 0, w = W, h = H) {
	const d = new Float32Array(w * h * 4);
	const v = level / 255;
	for (let i = 0; i < w * h; i++) {
		d[i * 4] = v; d[i * 4 + 1] = v; d[i * 4 + 2] = v; d[i * 4 + 3] = 1;
	}
	return d;
}

/** Paint a filled disk of `level`/255 centred in the frame. */
function disk(d, diameterPx, level, w = W, h = H) {
	const cx = w / 2, cy = h / 2, r = diameterPx / 2, v = level / 255;
	for (let y = Math.max(0, Math.floor(cy - r)); y < Math.min(h, Math.ceil(cy + r)); y++) {
		for (let x = Math.max(0, Math.floor(cx - r)); x < Math.min(w, Math.ceil(cx + r)); x++) {
			if ((x - cx) ** 2 + (y - cy) ** 2 > r * r) continue;
			const i = (y * w + x) * 4;
			d[i] = v; d[i + 1] = v; d[i + 2] = v;
		}
	}
	return d;
}

/** Scatter `n` stuck-bright pixels, the way a long exposure on a warm sensor does. */
function hotPixels(d, n, w = W, h = H) {
	for (let k = 0; k < n; k++) {
		const i = (Math.floor((k * 7919) % (w * h))) * 4;
		d[i] = 1; d[i + 1] = 1; d[i + 2] = 1;
	}
	return d;
}

const cases = [
	// --- must fire ---
	['all-zero stack (the 39 real cases)',            frame(0),                              'black'],
	// NOT in this list: a dead frame carrying a few hundred stuck-bright
	// pixels. See the silent case below.
	['uniform 2/255 murk',                            frame(2),                              'near_black'],
	['3/255 with a 20px smudge at 18/255',            disk(frame(3), 20, 18),                'near_black'],

	// --- must stay silent ---
	['bright planet, 200px disk',                     disk(frame(2), 200, 220),              null],
	['small planet, 40px disk at 180/255',            disk(frame(1), 40, 180),               null],
	['tiny 12px planet, still obviously there',       disk(frame(0), 12, 240),               null],
	['dim but real: 30/255 full-frame surface',       frame(30),                             null],
	['underexposed moon, 1200px disk at 26/255',      disk(frame(1), 1200, 26),              null],
	['faint 300px disk at 10/255 on black',           disk(frame(0), 300, 10),               null],
	['white frame',                                   frame(255),                            null],
	// Deliberate miss. 500 isolated white pixels on black is either a sensor
	// full of hot pixels over a dead frame, or a star field, and nothing short
	// of spatial analysis tells those apart. Staying silent is the safe half of
	// that trade: we would rather miss a dead stack than accuse someone of one.
	// In the DNG cases we actually saw, black-level subtraction had already
	// zeroed the hot pixels by this point, so they land in the 'black' rule.
	['dead frame + 500 hot pixels (known miss)',      hotPixels(frame(0), 500),              null],
];

let failed = 0;
console.log(`LIT_LEVEL=${LIT_LEVEL}/255  NEAR_BLACK_MAX=${NEAR_BLACK_MAX}/255  MIN_LIT_FRACTION=${MIN_LIT_FRACTION}\n`);
for (const [name, data, want] of cases) {
	const stats = measureStackBrightness(data, W, H);
	const ok = stats.verdict === want;
	if (!ok) failed++;
	console.log(`${ok ? 'ok  ' : 'FAIL'}  ${name.padEnd(42)} ${String(stats.verdict)
		.padEnd(11)} (want ${String(want)})`);
	console.log(`        ${describeStackBrightness(stats)}`);
}

// A NaN-poisoned accumulator is one of the two known ways a stack goes black
// with healthy input; it must read as black, not as an exception.
const nan = frame(0);
nan.fill(NaN);
const nanStats = measureStackBrightness(nan, W, H);
const nanOk = nanStats.verdict === 'black';
if (!nanOk) failed++;
console.log(`${nanOk ? 'ok  ' : 'FAIL'}  ${'NaN-poisoned buffer'.padEnd(42)} ${String(nanStats.verdict).padEnd(11)} (want black)`);

// Sampling must not change the verdict on a frame small enough to read whole.
const small = disk(frame(0, 320, 240), 24, 200, 320, 240);
const smallStats = measureStackBrightness(small, 320, 240);
const smallOk = smallStats.verdict === null && smallStats.sampled === 320 * 240;
if (!smallOk) failed++;
console.log(`${smallOk ? 'ok  ' : 'FAIL'}  ${'small frame read in full'.padEnd(42)} ${String(smallStats.verdict).padEnd(11)} (want null, every px sampled)`);

console.log(failed ? `\n${failed} case(s) FAILED` : '\nall cases pass');
process.exit(failed ? 1 : 0);
