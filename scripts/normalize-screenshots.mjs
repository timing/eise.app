// Normalises the /about carousel screenshots so clicking through them does not
// make the page jump: every shot ends up the same size, with the app's header
// and logo on exactly the same pixels.
//
// The shots are captured by hand at slightly different window sizes, so they
// differ by a pixel or two in both axes. Everything is at the same device pixel
// ratio (the logo measures 131x29 in all of them), so this aligns by cropping,
// never by rescaling - rescaling would soften the UI text.
//
// Two passes:
//   1. Find the gold "Eise.app" logo in each shot and crop so it lands on the
//      same coordinate in all of them.
//   2. For the two post-processor shots, refine that with a cross-correlation
//      over the file-name bar, which is identical in both. They have to line up
//      exactly: the only thing that may change between them is the planet and
//      the slider positions.
//
// Usage: node scripts/normalize-screenshots.mjs [--check] [--publish]
//   --check    re-measures the output and prints the alignment it achieved
//   --publish  also resizes to web width, encodes WebP + the og JPEG, and
//              installs them in public/
//
// Reads screenshots/app-flow/*.png, writes screenshots/web/*.png.

import { chromium } from 'playwright';
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const SRC = 'screenshots/app-flow';
const OUT = 'screenshots/web';

// Order matters only for reporting; the pair at the end must stay adjacent.
const SHOTS = [
	'upload.png',
	'analyzing.png',
	'select-frames.png',
	'stacking.png',
	'postprocessor-unprocessed.png',
	'postprocessor-processed.png',
];
// The two that must align to the pixel, and the reference of that pair.
const PAIR = ['postprocessor-unprocessed.png', 'postprocessor-processed.png'];
const PAIR_REF = 'postprocessor-processed.png';
// A region of the post-processor that is identical in both shots: the file
// name, size and date line above the canvas.
const PAIR_ANCHOR = { x: 780, y: 170, w: 470, h: 80 };

const check = process.argv.includes('--check');
const publish = process.argv.includes('--publish');

// Web width. Every normalised shot is the same size, so they all take the same
// scale factor and stay aligned after the resize.
const WEB_WIDTH = 1600;
// Carousel slide -> public/ name. The og card is built from the result shot.
const PUBLISHED = {
	'upload.png': 'screenshot-upload',
	'analyzing.png': 'screenshot-analyzing',
	'select-frames.png': 'screenshot-select-frames',
	'stacking.png': 'screenshot-stacking',
	'postprocessor-unprocessed.png': 'screenshot-postprocessor',
	'postprocessor-processed.png': 'screenshot-result',
};
const OG_SOURCE = 'postprocessor-processed.png';

const browser = await chromium.launch();
const page = await browser.newPage();
await page.goto('about:blank');

async function load(file) {
	const buf = await fs.readFile(path.join(SRC, file));
	return buf.toString('base64');
}

// Everything pixel-level runs inside the browser: it has a PNG decoder and a
// canvas, so the repo needs no image dependency.
await page.evaluate(() => {
	window.decode = async (b64) => {
		const img = new Image();
		img.src = 'data:image/png;base64,' + b64;
		await img.decode();
		const c = new OffscreenCanvas(img.width, img.height);
		const ctx = c.getContext('2d', { willReadFrequently: true });
		ctx.drawImage(img, 0, 0);
		return { canvas: c, ctx, w: img.width, h: img.height };
	};
	window.store = new Map();
});

async function measureLogo(file) {
	const b64 = await load(file);
	return page.evaluate(async ([b64, file]) => {
		const { canvas, ctx, w, h } = await window.decode(b64);
		window.store.set(file, { canvas, ctx, w, h });
		const RW = 700, RH = 220;
		const d = ctx.getImageData(0, 0, RW, RH).data;
		let x0 = Infinity, y0 = Infinity;
		for (let y = 0; y < RH; y++) {
			for (let x = 0; x < RW; x++) {
				const i = (y * RW + x) * 4;
				const r = d[i], g = d[i + 1], b = d[i + 2];
				// The gilt logotype: warm, clearly not the teal background.
				if (r > 170 && g > 120 && g < 210 && b < 130 && r - b > 70) {
					if (x < x0) x0 = x;
					if (y < y0) y0 = y;
				}
			}
		}
		return { w, h, logoX: x0, logoY: y0 };
	}, [b64, file]);
}

// Best (dx, dy) shift of `file` against `ref` over the anchor region.
async function refine(file, ref, anchor) {
	return page.evaluate(([file, ref, anchor]) => {
		const a = window.store.get(ref);
		const b = window.store.get(file);
		const base = a.ctx.getImageData(anchor.x, anchor.y, anchor.w, anchor.h).data;
		let best = { dx: 0, dy: 0, score: Infinity };
		for (let dy = -6; dy <= 6; dy++) {
			for (let dx = -6; dx <= 6; dx++) {
				const cmp = b.ctx.getImageData(anchor.x + dx, anchor.y + dy, anchor.w, anchor.h).data;
				let sum = 0;
				// Every 4th pixel is plenty to find a shift and keeps this quick.
				for (let i = 0; i < base.length; i += 16) {
					sum += Math.abs(base[i] - cmp[i]) + Math.abs(base[i + 1] - cmp[i + 1]) + Math.abs(base[i + 2] - cmp[i + 2]);
				}
				if (sum < best.score) best = { dx, dy, score: sum };
			}
		}
		return best;
	}, [file, ref, anchor]);
}

async function writeCrop(file, sx, sy, w, h, outFile) {
	const b64 = await page.evaluate(async ([file, sx, sy, w, h]) => {
		const src = window.store.get(file);
		const c = new OffscreenCanvas(w, h);
		const ctx = c.getContext('2d');
		ctx.drawImage(src.canvas, sx, sy, w, h, 0, 0, w, h);
		const blob = await c.convertToBlob({ type: 'image/png' });
		const buf = new Uint8Array(await blob.arrayBuffer());
		let s = '';
		for (let i = 0; i < buf.length; i += 0x8000) s += String.fromCharCode(...buf.subarray(i, i + 0x8000));
		return btoa(s);
	}, [file, sx, sy, w, h]);
	await fs.writeFile(outFile, Buffer.from(b64, 'base64'));
}

await fs.mkdir(OUT, { recursive: true });

const info = {};
for (const f of SHOTS) info[f] = await measureLogo(f);

// Pass 1: align every logo to the top-left-most one we measured.
const targetX = Math.min(...SHOTS.map((f) => info[f].logoX));
const targetY = Math.min(...SHOTS.map((f) => info[f].logoY));
for (const f of SHOTS) {
	info[f].sx = info[f].logoX - targetX;
	info[f].sy = info[f].logoY - targetY;
}

// Pass 2: the pair gets its offset from the content, not from the logo.
const other = PAIR.find((f) => f !== PAIR_REF);
const shift = await refine(other, PAIR_REF, PAIR_ANCHOR);
info[other].sx = info[PAIR_REF].sx + shift.dx;
info[other].sy = info[PAIR_REF].sy + shift.dy;
console.log(`pair alignment: ${other} shifted by dx=${shift.dx} dy=${shift.dy} against ${PAIR_REF}`);

// Negative offsets would read outside the source, so rebase if the refinement
// pushed anything above zero.
const minSx = Math.min(...SHOTS.map((f) => info[f].sx));
const minSy = Math.min(...SHOTS.map((f) => info[f].sy));
if (minSx < 0 || minSy < 0) {
	for (const f of SHOTS) {
		info[f].sx -= Math.min(0, minSx);
		info[f].sy -= Math.min(0, minSy);
	}
}

// One output size: the largest window that fits inside every shot.
const W = Math.min(...SHOTS.map((f) => info[f].w - info[f].sx));
const H = Math.min(...SHOTS.map((f) => info[f].h - info[f].sy));
console.log(`output size: ${W}x${H}`);

for (const f of SHOTS) {
	const { sx, sy } = info[f];
	await writeCrop(f, sx, sy, W, H, path.join(OUT, f));
	console.log(`  ${f.padEnd(32)} crop (${sx}, ${sy}) -> ${W}x${H}`);
}

if (check) {
	console.log('\nverifying output:');
	for (const f of SHOTS) {
		const b64 = (await fs.readFile(path.join(OUT, f))).toString('base64');
		const m = await page.evaluate(async ([b64, f]) => {
			const { canvas, ctx, w, h } = await window.decode(b64);
			window.store.set('out:' + f, { canvas, ctx, w, h });
			const RW = 700, RH = 220;
			const d = ctx.getImageData(0, 0, RW, RH).data;
			let x0 = Infinity, y0 = Infinity;
			for (let y = 0; y < RH; y++) {
				for (let x = 0; x < RW; x++) {
					const i = (y * RW + x) * 4;
					const r = d[i], g = d[i + 1], b = d[i + 2];
					if (r > 170 && g > 120 && g < 210 && b < 130 && r - b > 70) {
						if (x < x0) x0 = x;
						if (y < y0) y0 = y;
					}
				}
			}
			return { w, h, logoX: x0, logoY: y0 };
		}, [b64, f]);
		console.log(`  ${f.padEnd(32)} ${m.w}x${m.h} logo at (${m.logoX}, ${m.logoY})`);
	}
	// How much of the pair actually differs, and where.
	const diff = await page.evaluate(([a, b]) => {
		const A = window.store.get('out:' + a), B = window.store.get('out:' + b);
		const da = A.ctx.getImageData(0, 0, A.w, A.h).data;
		const db = B.ctx.getImageData(0, 0, B.w, B.h).data;
		let header = 0, headerPx = 0;
		const headerH = 110;
		for (let y = 0; y < headerH; y++) {
			for (let x = 0; x < A.w; x += 2) {
				const i = (y * A.w + x) * 4;
				const d = Math.abs(da[i] - db[i]) + Math.abs(da[i + 1] - db[i + 1]) + Math.abs(da[i + 2] - db[i + 2]);
				if (d > 24) header++;
				headerPx++;
			}
		}
		return { headerDiffPct: (100 * header / headerPx).toFixed(3) };
	}, PAIR);
	console.log(`  post-processor pair: ${diff.headerDiffPct}% of header pixels differ`);
}

await browser.close();

if (publish) {
	console.log('\npublishing to public/:');
	for (const [src, name] of Object.entries(PUBLISHED)) {
		const full = path.join(OUT, src);
		const scaled = path.join(OUT, `scaled-${src}`);
		// sips keeps the aspect ratio; -Z takes the longest edge.
		execFileSync('sips', ['-Z', String(WEB_WIDTH), full, '--out', scaled], { stdio: 'ignore' });
		const webp = path.join('public', `${name}.webp`);
		execFileSync('cwebp', ['-q', '86', '-quiet', scaled, '-o', webp]);
		const { size } = await fs.stat(webp);
		console.log(`  ${webp.padEnd(42)} ${(size / 1024).toFixed(0)} KB`);
		if (src === OG_SOURCE) {
			// JPEG for the social card: every link scraper handles it.
			execFileSync('sips', ['-s', 'format', 'jpeg', '-s', 'formatOptions', '88', scaled,
				'--out', 'public/screenshot-og.jpg'], { stdio: 'ignore' });
			const og = await fs.stat('public/screenshot-og.jpg');
			const dims = execFileSync('sips', ['-g', 'pixelWidth', '-g', 'pixelHeight', 'public/screenshot-og.jpg'])
				.toString().trim().split('\n').slice(1).map((l) => l.split(':')[1].trim()).join('x');
			console.log(`  ${'public/screenshot-og.jpg'.padEnd(42)} ${(og.size / 1024).toFixed(0)} KB (${dims})`);
		}
		await fs.unlink(scaled);
	}
}
