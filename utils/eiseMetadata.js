/**
 * What eise.app writes into, and reads out of, an image's metadata.
 *
 * One vocabulary shared by three consumers, so they can never drift:
 *   - PNG exports (8-bit canvas, 16-bit fast-png)   via utils/pngMetadata.js
 *   - gallery uploads                               via components/PublishModal.vue
 *   - the gallery database                          via gallery-api submissions
 *
 * The point is that an image can answer "was this stacked here, post-processed
 * here, or neither?" on its own, without a server-side join against analytics.
 * Metadata is strippable and any re-save through another editor drops it, so
 * the database keeps its own copy at publish time; this is the half that
 * survives leaving the site and coming back.
 */

export const SOFTWARE = 'eise.app';

export const PIPELINE = {
	STACKED_POST: 'stacked+postprocessed',
	STACKED: 'stacked',
	POST: 'postprocessed',
	IMPORTED: 'imported',
	UNKNOWN: 'unknown',
};

export const PIPELINE_VALUES = Object.values(PIPELINE);

export const KEYS = {
	software: 'Software',
	description: 'Description',
	created: 'Creation Time',
	pipeline: 'Eise-Pipeline',
	stack: 'Eise-Stack',
	post: 'Eise-Post',
	source: 'Eise-Source',
	history: 'Eise-History',
};

const EISE_KEYS = new Set([KEYS.pipeline, KEYS.stack, KEYS.post, KEYS.source, KEYS.history]);

export const PIPELINE_LABEL = {
	[PIPELINE.STACKED_POST]: 'Stacked and post-processed in Eise',
	[PIPELINE.STACKED]: 'Stacked in Eise',
	[PIPELINE.POST]: 'Post-processed in Eise',
	[PIPELINE.IMPORTED]: 'Opened in Eise, nothing applied',
	[PIPELINE.UNKNOWN]: 'Unknown',
};

export function pipelineFrom({ stacked, postApplied }) {
	if (stacked && postApplied) return PIPELINE.STACKED_POST;
	if (stacked) return PIPELINE.STACKED;
	if (postApplied) return PIPELINE.POST;
	return PIPELINE.IMPORTED;
}

function compactJson(value, limit = 1800) {
	if (!value) return null;
	try {
		const str = JSON.stringify(value);
		// A tEXt chunk has no practical size limit, but an unbounded settings
		// blob in every export is not worth it. Truncation drops the field
		// rather than writing invalid JSON someone downstream has to guard.
		return str && str.length <= limit ? str : null;
	} catch {
		return null;
	}
}

/**
 * Prior Eise provenance, as a short arrow-joined trail. Re-importing an export
 * and publishing it again should still show that the pixels were stacked here
 * once, which is exactly the case the gallery could not previously see.
 */
function buildHistory(inheritedText) {
	if (!inheritedText) return null;
	const previous = inheritedText[KEYS.pipeline];
	if (!previous) return null;
	const trail = inheritedText[KEYS.history] ? `${inheritedText[KEYS.history]} > ${previous}` : previous;
	// Keep the most recent steps when a file has been round-tripped often.
	return trail.length <= 400 ? trail : trail.slice(trail.length - 400).replace(/^[^>]*>\s*/, '');
}

/**
 * Build the metadata for an outgoing PNG.
 *
 * @param {object} opts
 * @param {object|null} opts.stackSettings   stack parameters, null if not stacked here
 * @param {object|null} opts.postSettings    { applied: boolean, ...params }
 * @param {string|null} opts.sourceName      the file the post-processor opened
 * @param {object|null} opts.inherited       readImageMetadata() of that file
 * @param {string|null} opts.createdAt       ISO timestamp, caller-supplied so this stays pure
 * @returns {{ text: Record<string,string>, exif: Uint8Array|null, pipeline: string }}
 */
export function buildEiseMetadata({
	stackSettings = null,
	postSettings = null,
	sourceName = null,
	inherited = null,
	createdAt = null,
} = {}) {
	// `completed_at` is the only honest marker that a stack ran: recordStackOutcome
	// writes it at the end of every stacking path, so a run that threw never gets
	// one. A non-empty stackSettings proves nothing, because FileUploader records
	// drizzle_requested/pixfrac_requested/lite_mode the moment a file is SELECTED
	// (see the mergeStackSettings call there). Testing truthiness meant every
	// image merely opened in Eise and re-exported was stamped "Stacked in Eise",
	// and PIPELINE.IMPORTED was unreachable. That is how a user's own composite,
	// assembled elsewhere and only opened here, reached the gallery claiming a
	// stack it never had.
	const stacked = !!(stackSettings && stackSettings.completed_at);
	const pipeline = pipelineFrom({
		stacked,
		postApplied: !!(postSettings && postSettings.applied),
	});

	// Start from whatever the opened file carried, so a camera's own tags and
	// another tool's notes survive the trip through here. Our own keys are
	// dropped first: they describe the previous generation and are re-derived
	// below, with the old pipeline value folded into Eise-History instead.
	const text = {};
	for (const [key, value] of Object.entries(inherited?.text || {})) {
		if (!EISE_KEYS.has(key) && key !== KEYS.software && key !== KEYS.description) text[key] = value;
	}

	text[KEYS.software] = SOFTWARE;
	text[KEYS.description] = PIPELINE_LABEL[pipeline];
	text[KEYS.pipeline] = pipeline;
	if (createdAt) text[KEYS.created] = createdAt;
	if (sourceName) text[KEYS.source] = String(sourceName).slice(0, 200);

	const history = buildHistory(inherited?.text);
	if (history) text[KEYS.history] = history;

	// Only describe a stack that happened. Without the guard an unstacked export
	// carried the pre-stack intent fields as if they were results, which is what
	// the gallery then stored and displayed.
	const stackJson = stacked ? compactJson(stackSettings) : null;
	if (stackJson) text[KEYS.stack] = stackJson;
	const postJson = compactJson(postSettings);
	if (postJson) text[KEYS.post] = postJson;

	return { text, exif: inherited?.exif || null, pipeline };
}

/** Read our own fields back out of a { keyword: value } map. */
export function parseEiseMetadata(text) {
	if (!text) return null;
	const pipeline = text[KEYS.pipeline] || null;
	const isEise = !!pipeline || text[KEYS.software] === SOFTWARE;
	if (!isEise) return null;
	const parse = key => {
		if (!text[key]) return null;
		try { return JSON.parse(text[key]); } catch { return null; }
	};
	return {
		pipeline: PIPELINE_VALUES.includes(pipeline) ? pipeline : PIPELINE.UNKNOWN,
		software: text[KEYS.software] || null,
		source: text[KEYS.source] || null,
		history: text[KEYS.history] || null,
		created: text[KEYS.created] || null,
		stackSettings: parse(KEYS.stack),
		postSettings: parse(KEYS.post),
	};
}

/** One-line summary for the processing log. */
export function describeMetadata(metadata) {
	if (!metadata) return 'no metadata';
	const parts = [];
	const eise = parseEiseMetadata(metadata.text);
	if (eise) {
		parts.push(`Eise provenance: ${PIPELINE_LABEL[eise.pipeline] || eise.pipeline}`);
		if (eise.history) parts.push(`history ${eise.history}`);
		if (eise.source) parts.push(`source ${eise.source}`);
	}
	const foreign = Object.keys(metadata.text || {}).filter(k => !EISE_KEYS.has(k));
	if (foreign.length) parts.push(`text chunks: ${foreign.join(', ')}`);
	if (metadata.exif) parts.push(`EXIF ${metadata.exif.length} bytes`);
	return parts.length ? parts.join(' | ') : 'no metadata';
}

export { EISE_KEYS };

// ---------------------------------------------------------------------------
// Rendering settings for people rather than for machines. Lives here with the
// vocabulary it labels, so a key added to one of the recorders has exactly one
// place to be named.
// ---------------------------------------------------------------------------

const SETTING_LABELS = {
	// Stack
	frames_stacked: 'Frames stacked',
	frames_available: 'Frames analysed',
	quality_percent: 'Best frames kept',
	ap_count: 'Alignment points',
	ap_patch_size: 'AP patch size',
	ap_search_radius: 'AP search radius',
	ap_spacing: 'AP spacing',
	ap_min_quality: 'AP min quality',
	surface_mode: 'Surface mode',
	drizzle_scale: 'Drizzle',
	pixfrac: 'Pixfrac',
	drizzle_requested: 'Drizzle requested',
	pixfrac_requested: 'Pixfrac requested',
	lite_mode: 'Lite mode',
	gpu: 'GPU',
	// Post-processing
	gain: 'Gain',
	contrast: 'Contrast',
	gamma: 'Gamma',
	saturation: 'Saturation',
	saturationRepeats: 'Saturation passes',
	vibrance: 'Vibrance',
	autoColorBalance: 'Auto colour balance',
	autoStretch: 'Auto stretch',
	autoStretchAmount: 'Auto stretch amount',
	preNoiseReduction: 'Noise reduction (pre)',
	postNoiseReduction: 'Noise reduction (post)',
	waveletsRadius: 'Wavelet radius',
	waveletsAmount: 'Wavelet amount',
	advancedSharpen: 'Advanced sharpening',
	waveletBands: 'Wavelet band gains',
	waveletFloor: 'Wavelet noise floor',
	deconvRadius: 'Deconvolution radius',
	deconvIterations: 'Deconvolution iterations',
	usmRadius: 'Unsharp radius',
	usmAmount: 'Unsharp amount',
	usmThreshold: 'Unsharp threshold',
	bilateralFraction: 'Bilateral fraction',
	bilateralRange: 'Bilateral range',
	blueDown: 'Blue reduction',
	sharpeningMethod: 'Sharpening',
	sharpenLuminanceOnly: 'Luminance only',
	rotation: 'Rotation',
	edgeMaskEnabled: 'Edge mask',
	cropped: 'Cropped',
	rotated: 'Rotated',
	rgbAligned: 'RGB alignment',
};

// Bookkeeping, not settings: these say when and whether, which the surrounding
// UI already shows.
const HIDDEN_SETTINGS = new Set(['applied', 'completed_at', 'output_width', 'output_height', 'redShift', 'blueShift']);

// The radio button's own wording, so a row reads back as the choice that was made.
const DRIZZLE_REQUEST_LABEL = {
	normal: 'off',
	bicubic: 'bicubic drizzle',
	drizzle: 'pixfrac drizzle',
};

// The panel's tab names, so a row reads as the control the user actually used.
const SHARPENING_LABEL = {
	wavelets: 'wavelets',
	usm: 'unsharp mask',
	deconv: 'deconvolution',
	bands: 'wavelet bands',
	none: 'none',
};

const SETTING_UNITS = {
	quality_percent: '%',
	rotation: '°',
	ap_patch_size: ' px',
	ap_search_radius: ' px',
	ap_spacing: ' px',
};

/**
 * A settings object as an ordered list of { label, value } display rows.
 * Unknown keys fall through with their raw name rather than being hidden, so a
 * setting added later still shows up instead of silently vanishing.
 */
export function formatSettings(settings) {
	if (!settings || typeof settings !== 'object') return [];
	const rows = [];
	const hidden = new Set(HIDDEN_SETTINGS);

	// What the user asked for is worth a row only when the pipeline did
	// something else: lite mode pins the scale to 1 whatever was picked. The
	// pair is recorded on every job so that downgrade is detectable, which is
	// not a reason to show "requested: off" next to "drizzle: off".
	const drizzled = Number(settings.drizzle_scale) > 1;
	if (!drizzled) hidden.add('pixfrac');
	const downgraded = settings.drizzle_requested && settings.drizzle_requested !== 'normal' && !drizzled;
	if (!downgraded) hidden.add('drizzle_requested');
	if (!downgraded || settings.drizzle_requested !== 'drizzle') hidden.add('pixfrac_requested');

	// Same reasoning, same place it comes from: FileUploader records lite_mode
	// when a job STARTS, alongside the requested pair, so it rides along even
	// when no stack ever ran. "Lite mode: yes" is real provenance -- it says a
	// phone made this and the frame budget was capped. "Lite mode: no" states
	// that nothing unusual happened, which is not a setting worth a row. A
	// manual gallery upload of an image that was never stacked carries only
	// these three keys, and hiding the other two left "Lite mode: no" standing
	// alone as the entire stacking-parameter list.
	if (!settings.lite_mode) hidden.add('lite_mode');

	// The panel keeps every sharpening method's sliders alive behind its tabs,
	// and records that predate the recorder's own pruning carry all of them. A
	// run that band-sharpened would otherwise read as wavelets, unsharp mask
	// and deconvolution applied together, which the pipeline never does.
	if (settings.sharpeningMethod !== undefined || settings.advancedSharpen) {
		const method = settings.advancedSharpen ? 'bands' : settings.sharpeningMethod;
		// Advanced mode drives the bands from the per-band gains, so the simple
		// tab's radius/amount pair is inert there; deconvolution runs alongside
		// the bands, and alone in its own tab.
		if (method !== 'wavelets') hidden.add('waveletsRadius').add('waveletsAmount');
		if (method !== 'usm') hidden.add('usmRadius').add('usmAmount').add('usmThreshold');
		if (method !== 'bands' && method !== 'deconv') hidden.add('deconvRadius').add('deconvIterations');
	}

	// Output size reads as one fact, not two columns.
	if (settings.output_width && settings.output_height) {
		rows.push({ label: 'Output size', value: `${settings.output_width} × ${settings.output_height}` });
	}

	for (const [key, raw] of Object.entries(settings)) {
		if (hidden.has(key) || raw === null || raw === undefined || raw === '') continue;
		let value;
		if (typeof raw === 'boolean') value = raw ? 'yes' : 'no';
		else if (key === 'drizzle_scale') value = drizzled ? `${raw}×` : 'off';
		else if (key === 'drizzle_requested') value = DRIZZLE_REQUEST_LABEL[raw] || raw;
		else if (key === 'sharpeningMethod') value = SHARPENING_LABEL[raw] || raw;
		// Per-band settings are arrays of five. Checked before the object test
		// below, which would otherwise drop them from the display entirely.
		else if (Array.isArray(raw)) value = raw.join(' / ');
		else if (typeof raw === 'object') continue;
		else value = `${raw}${SETTING_UNITS[key] || ''}`;
		rows.push({ label: SETTING_LABELS[key] || key, value });
	}
	return rows;
}

export { SETTING_LABELS, HIDDEN_SETTINGS };
