// Round-trip tests for utils/pngMetadata.js and utils/eiseMetadata.js.
//
// This is byte-level chunk surgery on files users download, so it gets tested
// outside the browser where a failure is cheap. Run: node scripts/png-metadata-test.mjs
import { encode, decode } from 'fast-png';
import {
	isPng, readChunks, readPngText, readPngExif, readImageMetadata,
	writePngMetadata, readJpegExif,
} from '../utils/pngMetadata.js';
import {
	buildEiseMetadata, parseEiseMetadata, describeMetadata, formatSettings, PIPELINE, KEYS,
} from '../utils/eiseMetadata.js';

let failures = 0;
function check(name, cond, extra = '') {
	if (cond) { console.log(`  ok   ${name}`); return; }
	failures++;
	console.log(`  FAIL ${name}${extra ? ` — ${extra}` : ''}`);
}

function samplePng({ depth = 8, channels = 3, width = 4, height = 3 } = {}) {
	const Arr = depth === 16 ? Uint16Array : Uint8Array;
	const data = new Arr(width * height * channels);
	for (let i = 0; i < data.length; i++) data[i] = (i * 37) % (depth === 16 ? 65535 : 255);
	return new Uint8Array(encode({ width, height, data, depth, channels }));
}

console.log('chunk basics');
const base = samplePng();
check('sample is a PNG', isPng(base));
check('bare encode has no text', Object.keys(await readPngText(base)).length === 0);
check('rejects non-PNG', !isPng(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8])));
check('readChunks on garbage is empty', readChunks(new Uint8Array(20)).length === 0);

console.log('\nwrite and read back');
const written = writePngMetadata(base, {
	text: { Software: 'eise.app', 'Eise-Pipeline': 'stacked+postprocessed', 'Eise-Stack': '{"frames":120}' },
});
const text = await readPngText(written);
check('Software survives', text.Software === 'eise.app');
check('pipeline survives', text['Eise-Pipeline'] === 'stacked+postprocessed');
check('JSON value survives verbatim', text['Eise-Stack'] === '{"frames":120}');
check('still decodes as an image', (() => {
	const d = decode(written);
	return d.width === 4 && d.height === 3;
})());
check('text lands after IHDR', readChunks(written)[1].type === 'tEXt');
check('pixels unchanged', (() => {
	const a = decode(base), b = decode(written);
	return a.data.length === b.data.length && a.data.every((v, i) => v === b.data[i]);
})());

console.log('\nnon-ASCII and overwrite');
const uni = writePngMetadata(written, { text: { 'Eise-Source': 'Mặt trăng_处理.png', 'Eise-Pipeline': 'postprocessed' } });
const uniText = await readPngText(uni);
check('UTF-8 value round-trips via iTXt', uniText['Eise-Source'] === 'Mặt trăng_处理.png');
check('iTXt chunk used for non-ASCII', readChunks(uni).some(c => c.type === 'iTXt'));
check('rewritten keyword replaced, not duplicated', uniText['Eise-Pipeline'] === 'postprocessed');
check('exactly one pipeline chunk', (() => {
	let n = 0;
	for (const c of readChunks(uni)) {
		if (!['tEXt', 'iTXt', 'zTXt'].includes(c.type)) continue;
		const idx = c.data.indexOf(0);
		if (String.fromCharCode(...c.data.subarray(0, idx)) === 'Eise-Pipeline') n++;
	}
	return n === 1;
})(), 'duplicate keyword chunks');
check('untouched keyword kept', uniText.Software === 'eise.app');

console.log('\nEXIF carry');
const fakeExif = new Uint8Array([0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00, 0x00, 0x00]);
const withExif = writePngMetadata(base, { text: { Software: 'eise.app' }, exif: fakeExif });
const readBack = readPngExif(withExif);
check('eXIf written and read', !!readBack && readBack.length === fakeExif.length && readBack[0] === 0x49);
check('eXIf replaced not duplicated', readChunks(writePngMetadata(withExif, { exif: fakeExif })).filter(c => c.type === 'eXIf').length === 1);

// Minimal JPEG: SOI + APP1(Exif) + EOI.
console.log('\nJPEG EXIF extraction');
const payload = [...'Exif'].map(c => c.charCodeAt(0)).concat([0, 0], [...fakeExif]);
const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe1, ((payload.length + 2) >> 8) & 0xff, (payload.length + 2) & 0xff, ...payload, 0xff, 0xd9]);
const jpegExif = readJpegExif(jpeg);
check('APP1 payload found', !!jpegExif && jpegExif.length === fakeExif.length);
check('Exif prefix stripped', !!jpegExif && jpegExif[0] === 0x49);
check('JPEG without EXIF returns null', readJpegExif(new Uint8Array([0xff, 0xd8, 0xff, 0xd9])) === null);

console.log('\n16-bit path');
const png16 = samplePng({ depth: 16 });
const written16 = writePngMetadata(png16, { text: { 'Eise-Pipeline': 'stacked' } });
check('16-bit still decodes at depth 16', decode(written16).depth === 16);
check('16-bit metadata reads back', (await readPngText(written16))['Eise-Pipeline'] === 'stacked');

console.log('\nprovenance model');
const stacked = buildEiseMetadata({ stackSettings: { frames: 120 }, postSettings: { applied: true, gain: 1.4 } });
check('stacked + post', stacked.pipeline === PIPELINE.STACKED_POST);
check('stacked only', buildEiseMetadata({ stackSettings: { frames: 1 }, postSettings: { applied: false } }).pipeline === PIPELINE.STACKED);
check('post only', buildEiseMetadata({ postSettings: { applied: true } }).pipeline === PIPELINE.POST);
check('neither', buildEiseMetadata({}).pipeline === PIPELINE.IMPORTED);

console.log('\nre-import keeps history');
const firstGen = writePngMetadata(base, { text: buildEiseMetadata({ stackSettings: { frames: 120 }, postSettings: { applied: true } }).text });
const reopened = await readImageMetadata(firstGen);
const secondGen = buildEiseMetadata({ postSettings: { applied: true, gain: 2 }, inherited: reopened, sourceName: 'moon_processed_16bit.png' });
check('second generation is post-only', secondGen.pipeline === PIPELINE.POST);
check('history records the stack', secondGen.text[KEYS.history] === PIPELINE.STACKED_POST);
const thirdGen = buildEiseMetadata({
	inherited: { text: secondGen.text, exif: null },
});
check('history chains', thirdGen.text[KEYS.history] === `${PIPELINE.STACKED_POST} > ${PIPELINE.POST}`);

console.log('\nforeign metadata survives');
const foreign = writePngMetadata(base, { text: { Author: 'Jane', Comment: 'AutoStakkert 4' }, exif: fakeExif });
const foreignMeta = await readImageMetadata(foreign);
const carried = buildEiseMetadata({ postSettings: { applied: true }, inherited: foreignMeta });
check('foreign text kept', carried.text.Author === 'Jane' && carried.text.Comment === 'AutoStakkert 4');
check('foreign EXIF kept', !!carried.exif && carried.exif.length === fakeExif.length);
const exported = writePngMetadata(base, carried);
check('foreign text survives the write', (await readPngText(exported)).Author === 'Jane');
check('EXIF survives the write', readPngExif(exported).length === fakeExif.length);

console.log('\nparse and describe');
const parsed = parseEiseMetadata(await readPngText(exported));
check('parses as Eise', !!parsed && parsed.pipeline === PIPELINE.POST);
check('non-Eise file parses to null', parseEiseMetadata({ Author: 'Jane' }) === null);
check('settings JSON round-trips', (() => {
	const m = buildEiseMetadata({ stackSettings: { frames: 120, ap: { size: 20 } }, postSettings: { applied: true, gain: 1.4 } });
	const p = parseEiseMetadata(m.text);
	return p.stackSettings.ap.size === 20 && p.postSettings.gain === 1.4;
})());
check('oversized settings dropped, not truncated', (() => {
	const m = buildEiseMetadata({ stackSettings: { blob: 'x'.repeat(5000) } });
	return !m.text[KEYS.stack] && m.pipeline === PIPELINE.STACKED;
})());
check('describe mentions provenance', describeMetadata(await readImageMetadata(exported)).includes('Post-processed'));
check('describe handles bare files', describeMetadata(await readImageMetadata(base)) === 'no metadata');

console.log('\nsettings display');
const stackRows = formatSettings({
	frames_stacked: 120, quality_percent: 30, drizzle_scale: 1.5, gpu: true,
	output_width: 800, output_height: 800, completed_at: '2026-12-03T00:00:00Z',
});
const labels = stackRows.map(r => r.label);
check('output size combined into one row', stackRows[0].label === 'Output size' && stackRows[0].value === '800 × 800');
check('width/height not repeated', !labels.includes('output_width'));
check('timestamp hidden', !labels.includes('completed_at'));
check('percent gets a unit', stackRows.find(r => r.label === 'Best frames kept').value === '30%');
check('drizzle gets a unit', stackRows.find(r => r.label === 'Drizzle').value === '1.5×');
check('boolean reads as yes/no', stackRows.find(r => r.label === 'GPU').value === 'yes');
// A job that asked for no drizzle should say so once, not four times.
const noDrizzle = formatSettings({
	drizzle_scale: 1, pixfrac: 1, drizzle_requested: 'normal', pixfrac_requested: 1,
});
const noDrizzleLabels = noDrizzle.map(r => r.label);
check('drizzle off reads as off', noDrizzle.find(r => r.label === 'Drizzle').value === 'off');
check('pixfrac hidden without drizzle', !noDrizzleLabels.includes('Pixfrac'));
check('agreeing request hidden', !noDrizzleLabels.some(l => l.includes('requested')));
// Lite mode pins the scale to 1, and that disagreement is the whole point of
// recording the request.
const downgraded = formatSettings({
	drizzle_scale: 1, pixfrac: 1, lite_mode: true,
	drizzle_requested: 'drizzle', pixfrac_requested: 0.7,
});
check('downgrade shown', downgraded.find(r => r.label === 'Drizzle requested').value === 'pixfrac drizzle');
check('requested pixfrac shown with it', downgraded.find(r => r.label === 'Pixfrac requested').value === '0.7');
check('lite mode labelled', downgraded.some(r => r.label === 'Lite mode' && r.value === 'yes'));
// Bicubic carries no pixfrac of its own, so the requested pair stays a single row.
const bicubicDown = formatSettings({ drizzle_scale: 1, drizzle_requested: 'bicubic', pixfrac_requested: 1 });
check('bicubic downgrade keeps one row', bicubicDown.some(r => r.label === 'Drizzle requested')
	&& !bicubicDown.some(r => r.label === 'Pixfrac requested'));

// Records written before the post-processor pruned its own sharpening keys
// carry every method's sliders. Only the one that ran should show.
const bandsRow = formatSettings({
	applied: true, advancedSharpen: true, sharpeningMethod: 'bands',
	waveletBands: [2.5, 11.5, 1.3, 1, 1], deconvRadius: 0.6,
	waveletsRadius: 0.6, waveletsAmount: 9.8, usmRadius: 0.5, usmAmount: 0,
	postNoiseReduction: 3,
});
const bandLabels = bandsRow.map(r => r.label);
check('band run hides wavelet tab sliders', !bandLabels.some(l => l.startsWith('Wavelet r') || l.startsWith('Wavelet a')));
check('band run hides unsharp sliders', !bandLabels.some(l => l.startsWith('Unsharp')));
check('band run keeps its own gains', bandLabels.includes('Wavelet band gains'));
check('band run keeps deconvolution', bandLabels.includes('Deconvolution radius'));
check('noise reduction is not sharpening', bandLabels.includes('Noise reduction (post)'));
const usmRow = formatSettings({ applied: true, sharpeningMethod: 'usm', usmAmount: 2, waveletsAmount: 9.8, deconvRadius: 0.6 });
check('unsharp run hides the other two', usmRow.map(r => r.label).join() === 'Sharpening,Unsharp amount');
check('method reads as the tab name', usmRow[0].value === 'unsharp mask');

const postRows = formatSettings({ applied: true, gain: 1.4, rgbAligned: 'auto', redShift: { x: 1, y: 0 }, futureKey: 7 });
check('applied flag hidden', !postRows.some(r => r.label === 'applied'));
check('nested object skipped', !postRows.some(r => r.value === '[object Object]'));
check('unknown key still shown', postRows.some(r => r.label === 'futureKey' && r.value === '7'));
check('empty input is empty', formatSettings(null).length === 0 && formatSettings('x').length === 0);

console.log(failures ? `\n${failures} FAILED` : '\nall passed');
process.exit(failures ? 1 : 0);
