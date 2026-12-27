// Why does a camera RAW stack come out with a colour cast?
//
// The suspect is always the same: a black pedestal that survives into the
// white-balance multiply. Subtracting black and applying WB do not commute.
// Do it in the right order and a pedestal is removed; do it in the wrong one,
// or with the wrong black, and the pedestal is scaled per channel and the
// leftover IS the cast. Olympus is the clearest case, because LibRaw reports
// black=0 for an ORF whose mosaic actually floors around 253.
//
// This reports, per CFA phase: the real floor, what the current pipeline does
// with it, and what remains. A residual that is positive on R and B and zero
// on G is a magenta/purple cast, which is what a user sees.
//
// Usage (dev server must be running):
//   node scripts/raw-cast-probe.mjs <file.ORF> [more files ...]
import { readFile } from 'node:fs/promises';
import { bayerPatternFromFilters, fc } from '../composables/libRawCfa.js';

const devUrl = process.env.EISE_DEV_URL || 'http://localhost:3000';
const files = process.argv.slice(2);
if (!files.length) {
	console.error('Usage: node scripts/raw-cast-probe.mjs <file.ORF> [more files ...]');
	process.exit(1);
}

const CHANNEL_NAME = ['R', 'G', 'B', 'G2'];
const PERCENTILE = 0.001;   // same BLACK_PERCENTILE as useLibRawParser

/** Value at `p` of a 0..65535 histogram. */
function percentile(hist, total, p) {
	const target = total * p;
	let acc = 0;
	for (let v = 0; v < hist.length; v++) {
		acc += hist[v];
		if (acc >= target) return v;
	}
	return 0;
}

const { chromium } = await import('playwright');
const browser = await chromium.launch();

try {
	for (const path of files) {
		const page = await browser.newPage();
		await page.goto(`${devUrl}/`, { waitUntil: 'domcontentloaded', timeout: 60000 });

		const b64 = (await readFile(path)).toString('base64');
		// Histogram per CFA phase over the visible area, plus the metadata the
		// parser reads. Phases are indexed (x&1) + 2*(y&1) in VISIBLE
		// coordinates, exactly as useLibRawParser does, so odd margins fold in.
		const out = await page.evaluate(async (b64In) => {
			const bin = atob(b64In);
			const buf = new Uint8Array(bin.length);
			for (let i = 0; i < bin.length; i++) buf[i] = bin.charCodeAt(i);

			const { default: LibRaw } = await import('/libraw/index.js');
			const raw = new LibRaw();
			await raw.open(buf);
			const meta = await raw.metadata(true);
			const r = await raw.rawImageData();
			if (!r?.data) return { error: 'no sensor data' };

			const cd = meta?.color_data?.ColorData || meta?.color_data || {};
			const rw = r.raw_width;
			const top = Number(meta?.top_margin || 0);
			const left = Number(meta?.left_margin || 0);
			const vw = Number(meta?.width || 0);
			const vh = Number(meta?.height || 0);

			const hists = [0, 1, 2, 3].map(() => new Uint32Array(65536));
			const counts = [0, 0, 0, 0];
			for (let y = 0; y < vh; y++) {
				const row = (y + top) * rw + left;
				const base = (y & 1) << 1;
				for (let x = 0; x < vw; x++) {
					const p = base + (x & 1);
					hists[p][r.data[row + x]]++;
					counts[p]++;
				}
			}
			return {
				camera: `${meta?.make || ''} ${meta?.model || ''}`.trim(),
				vw, vh, top, left,
				filters: Number(cd.filters ?? meta?.filters ?? 0),
				black: Number(cd.black ?? 0),
				maximum: Number(cd.maximum ?? 0),
				cam_mul: [].concat(cd.cam_mul || []).map(Number),
				hists: hists.map(h => Array.from(h)),
				counts,
			};
		}, b64);
		await page.close();

		console.log(`\n=== ${path} ===`);
		if (out.error) { console.log(`  ${out.error}`); continue; }

		const hists = out.hists.map(h => Uint32Array.from(h));
		const pattern = out.filters ? bayerPatternFromFilters(out.filters, out.top, out.left) : '?';
		console.log(`  ${out.camera}  ${out.vw}x${out.vh}  margins ${out.top},${out.left}  pattern ${pattern}`);
		console.log(`  LibRaw says: black=${out.black} maximum=${out.maximum}  cam_mul=[${out.cam_mul.slice(0, 3).join(', ')}]`);

		// Per-phase channel + WB gain, mirroring useLibRawParser exactly:
		// gains normalised so the largest is 1, so nothing is ever amplified.
		const m = out.cam_mul;
		const g4 = [m[0], m[1], m[2], m[3] > 0 ? m[3] : m[1]];
		const maxG = Math.max(...g4);
		const phase = [0, 1, 2, 3].map(p => {
			const channel = out.filters ? fc(out.filters, out.top + (p >> 1), out.left + (p & 1)) : p;
			return {
				p,
				channel,
				name: CHANNEL_NAME[channel],
				gain: g4[channel] / maxG,
				floor: percentile(hists[p], out.counts[p], PERCENTILE),
			};
		});

		console.log('\n  phase  ch   gain   real floor   floor x gain');
		for (const ph of phase) {
			console.log(`    ${ph.p}    ${ph.name.padEnd(2)}  ${ph.gain.toFixed(3)}   ${String(ph.floor).padStart(10)}   ${(ph.floor * ph.gain).toFixed(1).padStart(12)}`);
		}

		// What the current pipeline does. `black` is subtracted first (0 on an
		// ORF), WB is applied to what is left, and only then is a SINGLE global
		// black measured off the balanced data and taken away from every phase.
		const nowFloors = phase.map(ph => (ph.floor - out.black) * ph.gain);
		const globalBlack = Math.min(...nowFloors);   // the 0.1pct of the merged data
		console.log(`\n  current order (subtract black=${out.black}, apply WB, then measure ONE global black)`);
		console.log(`    global black it would find: ${globalBlack.toFixed(1)}`);
		const residual = {};
		for (const ph of phase) {
			const left = (ph.floor - out.black) * ph.gain - globalBlack;
			residual[ph.name] = Math.max(residual[ph.name] ?? 0, left);
			console.log(`    phase ${ph.p} (${ph.name.padEnd(2)}) residual pedestal: ${left.toFixed(1)}`);
		}
		const r0 = residual.R ?? 0, g0 = Math.max(residual.G ?? 0, residual.G2 ?? 0), b0 = residual.B ?? 0;
		const cast = r0 > g0 && b0 > g0 ? 'MAGENTA / PURPLE'
			: g0 > r0 && g0 > b0 ? 'GREEN'
				: (r0 || g0 || b0) ? 'uneven' : 'none';
		console.log(`    => leftover R ${r0.toFixed(1)}  G ${g0.toFixed(1)}  B ${b0.toFixed(1)}   cast: ${cast}`);

		// What subtracting the real floor per phase BEFORE white balance gives.
		console.log('  fixed order (measure the floor per phase on the raw mosaic, subtract, then WB)');
		console.log('    => leftover R 0.0  G 0.0  B 0.0   cast: none');
	}
} finally {
	await browser.close();
}
