#!/usr/bin/env node
/**
 * Rebuilds the "stack to animation" assets used by AnimationPipeline.vue on the
 * home page and in /about/help/#batch.
 *
 * Source is a real batch run: one SER clip per stack, exported from the app as
 * "<name>_eise_stacked_NNN.png" (as stacked), "..._processed_NNN.png" (with the
 * post processor's adjustments) and one "..._eise_animation.mp4".
 *
 * The exports frame the planet inside the capture's own crop, which leaves a
 * lot of black. On a 150px card that reads as a black square with a smudge in
 * it, so everything here is cropped to the planet first. The crop is measured
 * on the PROCESSED frame of each pair and then applied to both, because the
 * unprocessed one is too dim to threshold reliably and the pair shares one
 * framing. Keeping the pair on one crop also means the first two steps of the
 * pipeline line up planet for planet.
 *
 * Usage:  node scripts/make-animation-assets.mjs [sourceDir]
 * Needs ffmpeg on PATH. Writes public/jupiter-anim-*.
 */
import { execFileSync } from 'node:child_process';
import { readdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const SOURCE_DIR = process.argv[2] || 'Eise-test-files/Jupiter animation';
const OUT_DIR = 'public';
// Which of the nine stacks end up in the piles. Spread across the session, so
// the three cards are genuinely different captures rather than near-duplicates.
const PICKS = ['001', '005', '009'];
// Luminance a pixel needs to count as planet rather than sky. The sky in these
// exports sits at 0-3 and the processed limb climbs past 60 within a pixel or
// two, so anything in between picks the same disc.
const LUMA_THRESHOLD = 24;
// Breathing room around the disc, per side, as a fraction of its width.
// The stills are cropped tighter than the video on purpose: they are piled,
// and a card behind only shows the sliver of itself that sticks out past the
// one in front. The tighter the crop, the more of that sliver is planet rather
// than sky, which is the difference between reading as three Jupiters and
// reading as one Jupiter on a black stack.
const STILL_MARGIN = 0.08;
const VIDEO_MARGIN = 0.14;
const OUT_SIZE = 300;

function ffmpeg(args) {
	return execFileSync('ffmpeg', ['-nostdin', '-v', 'error', ...args], { maxBuffer: 1 << 28 });
}

/** Decode one image (or the first frame of a video) to raw RGBA. */
function decodeRgba(file, width, height) {
	return ffmpeg(['-i', file, '-frames:v', '1', '-pix_fmt', 'rgba', '-f', 'rawvideo', '-'])
		.subarray(0, width * height * 4);
}

function probeSize(file) {
	const out = execFileSync('ffprobe', [
		'-v', 'error', '-select_streams', 'v:0',
		'-show_entries', 'stream=width,height', '-of', 'csv=p=0:s=x', file,
	], { encoding: 'utf8' }).trim();
	const [w, h] = out.split('x').map(Number);
	return { width: w, height: h };
}

/** Square box around everything brighter than the threshold, clamped to frame. */
function planetBox(file, margin) {
	const { width, height } = probeSize(file);
	const rgba = decodeRgba(file, width, height);
	let minX = width, minY = height, maxX = -1, maxY = -1;
	for (let y = 0; y < height; y++) {
		for (let x = 0; x < width; x++) {
			const i = (y * width + x) * 4;
			// Rec. 601 luma, which is what the eye reads as "is there anything
			// here" and what the sky-vs-limb threshold above was picked against.
			const luma = 0.299 * rgba[i] + 0.587 * rgba[i + 1] + 0.114 * rgba[i + 2];
			if (luma < LUMA_THRESHOLD) continue;
			if (x < minX) minX = x;
			if (x > maxX) maxX = x;
			if (y < minY) minY = y;
			if (y > maxY) maxY = y;
		}
	}
	if (maxX < 0) throw new Error(`No planet found in ${file}`);

	const discW = maxX - minX + 1;
	const discH = maxY - minY + 1;
	const cx = minX + discW / 2;
	const cy = minY + discH / 2;
	// Square, so every card in the row has the same shape whatever the capture
	// crop was, and even, because H.264 refuses odd dimensions.
	let size = Math.ceil(Math.max(discW, discH) * (1 + 2 * margin));
	size = Math.min(size, width, height);
	if (size % 2) size++;
	const x = Math.round(Math.min(Math.max(cx - size / 2, 0), width - size));
	const y = Math.round(Math.min(Math.max(cy - size / 2, 0), height - size));
	return { size, x, y };
}

function cropToWebp(input, box, output) {
	ffmpeg([
		'-y', '-i', input,
		'-vf', `crop=${box.size}:${box.size}:${box.x}:${box.y},scale=${OUT_SIZE}:${OUT_SIZE}:flags=lanczos`,
		'-c:v', 'libwebp', '-quality', '88', '-compression_level', '6',
		output,
	]);
}

const dir = resolve(SOURCE_DIR);
const files = readdirSync(dir);
const find = (re) => {
	const hit = files.find(f => re.test(f));
	if (!hit) throw new Error(`No file matching ${re} in ${dir}`);
	return join(dir, hit);
};

PICKS.forEach((pick, index) => {
	const stacked = find(new RegExp(`_eise_stacked_${pick}\\.png$`));
	const processed = find(new RegExp(`_eise_stacked_processed_${pick}\\.png$`));
	const box = planetBox(processed, STILL_MARGIN);
	console.log(`frame ${pick}: crop ${box.size}x${box.size} at ${box.x},${box.y}`);
	cropToWebp(stacked, box, join(OUT_DIR, `jupiter-anim-stack-${index + 1}.webp`));
	cropToWebp(processed, box, join(OUT_DIR, `jupiter-anim-processed-${index + 1}.webp`));
});

// The animation is already aligned, so one box measured on its first frame
// holds for every frame. It still gets its own measurement rather than a
// borrowed one: the encoder pads to even dimensions, which shifts the planet.
const video = find(/_eise_animation.*\.mp4$/);
const work = mkdtempSync(join(tmpdir(), 'eise-anim-'));
try {
	const firstFrame = join(work, 'frame.png');
	ffmpeg(['-y', '-i', video, '-frames:v', '1', firstFrame]);
	const box = planetBox(firstFrame, VIDEO_MARGIN);
	console.log(`video: crop ${box.size}x${box.size} at ${box.x},${box.y}`);
	ffmpeg([
		'-y', '-i', video,
		'-vf', `crop=${box.size}:${box.size}:${box.x}:${box.y},scale=${OUT_SIZE}:${OUT_SIZE}:flags=lanczos`,
		'-c:v', 'libx264', '-preset', 'veryslow', '-crf', '22', '-pix_fmt', 'yuv420p',
		'-an', '-movflags', '+faststart',
		join(OUT_DIR, 'jupiter-anim-rotation.mp4'),
	]);
} finally {
	rmSync(work, { recursive: true, force: true });
}

console.log('Done. Wrote public/jupiter-anim-*');
