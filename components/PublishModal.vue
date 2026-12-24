<template>
	<div class="publish-popup-overlay" @click.self="close">
		<div class="publish-popup" role="dialog" aria-label="Publish to Eise Gallery">
			<div class="modal-head">
				<div class="modal-head-text">
					<h3>Publish to Eise Gallery</h3>
					<p class="publish-intro">
						Share your stack with the world in the
						<a href="/gallery/" target="_blank" rel="noopener">Eise Gallery</a>.
						Submissions are reviewed before appearing publicly.
					</p>
				</div>
				<button class="popup-close-x" aria-label="Close" :disabled="submitting" @click="close">
					<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="M6 6l12 12M18 6 6 18" /></svg>
				</button>
			</div>

			<div v-if="submitted" class="publish-success">
				<p><strong>✓ Submitted for review!</strong></p>
				<p class="subtle">Your image will appear in the gallery once approved.</p>
			</div>

			<div v-else class="modal-grid">
				<div class="publish-preview">
					<img v-if="previewUrl" :src="previewUrl" alt="Preview of your stack" />
				</div>

				<div class="modal-controls">
					<div class="field-pair">
						<label class="publish-field">
							<span class="publish-label">Title <span class="optional">(optional)</span></span>
							<input type="text" v-model="title" maxlength="120" :disabled="submitting" placeholder="Jupiter and Ganymede" @keydown.enter="submit" />
						</label>
						<label class="publish-field">
							<span class="publish-label">Your name <span class="required">*</span></span>
							<input type="text" v-model="name" maxlength="80" :disabled="submitting" placeholder="Anonymous Astronomer" @keydown.enter="submit" />
						</label>
					</div>

					<label class="publish-field">
						<span class="publish-label">How was this image made? <span class="required">*</span></span>
						<select v-model="chosenPipeline" :disabled="submitting" :class="{ unanswered: !chosenPipeline }">
							<option value="" disabled>Choose one…</option>
							<option v-for="opt in PIPELINE_OPTIONS" :key="opt.value" :value="opt.value">{{ opt.label }}</option>
						</select>
					</label>
					<p v-if="detectedHint" class="publish-field-help">{{ detectedHint }}</p>

					<label class="publish-field">
						<span class="publish-label">Capture details <span class="optional">(optional)</span></span>
						<textarea v-model="description" maxlength="2000" rows="4" :disabled="submitting" placeholder="Telescope, camera, seeing conditions, notes..."></textarea>
					</label>

					<div class="field-pair field-pair-date">
						<label class="publish-field">
							<span class="publish-label">Date of capture <span class="optional">(optional)</span></span>
							<input type="date" v-model="capturedAt" :max="today" :disabled="submitting" />
						</label>
						<label class="publish-field">
							<span class="publish-label">Your Astrobin profile URL <span class="optional">(optional)</span></span>
							<input type="url" v-model="astrobinUrl" :disabled="submitting" placeholder="https://astrobin.com/users/yourname/" />
						</label>
					</div>
					<p class="publish-field-help">We'll link to your Astrobin profile from your gallery entry.</p>

					<div v-if="error" class="publish-error">{{ error }}</div>

					<div class="publish-popup-footer">
						<button class="publish-back" :disabled="submitting" @click="goBack">
							{{ fromExport ? 'Back' : 'Cancel' }}
						</button>
						<button class="publish-submit" @click="submit" :disabled="!canSubmit">
							{{ submitting ? 'Uploading...' : 'Publish' }}
						</button>
					</div>
				</div>
			</div>
		</div>
	</div>
</template>

<script setup>
import { ref, computed, onMounted, onBeforeUnmount, watch } from 'vue';
import { writePngMetadataToBlob } from '@/utils/pngMetadata.js';
import { PIPELINE, KEYS, parseEiseMetadata } from '@/utils/eiseMetadata.js';

const props = defineProps({
	canvas: { type: null, default: null },
	// { text, exif, pipeline } from utils/eiseMetadata.js. The canvas is pixels
	// only — re-drawing an image through a 2D context throws every chunk away —
	// so provenance has to be handed in alongside it, both to stamp onto the
	// uploaded PNG and to record on the gallery row.
	metadata: { type: Object, default: null },
	// Opened from the export modal rather than the toolbar, so the secondary
	// button returns there instead of dropping the user back on the image with
	// the export flow abandoned.
	fromExport: { type: Boolean, default: false },
});
const emit = defineEmits(['close', 'published', 'back']);

const API_BASE = 'https://gallery.eise.app';

const name = ref('');
const title = ref('');
const description = ref('');
const astrobinUrl = ref('');
const capturedAt = ref('');
const submitting = ref(false);
const submitted = ref(false);
const error = ref('');
const previewUrl = ref('');
let thumbBlob = null;

// Four, not three: "post-processed here but stacked elsewhere" is a real and
// common route (the backfill found 39 of them, several with AutoStakkert and
// PIPP filenames). Without it those uploads have to claim they were not made
// with Eise at all.
const PIPELINE_OPTIONS = [
	{ value: PIPELINE.STACKED_POST, label: 'Stacked and post-processed in Eise' },
	{ value: PIPELINE.STACKED, label: 'Stacked in Eise, no post-processing applied' },
	{ value: PIPELINE.POST, label: 'Stacked elsewhere, then post-processed in Eise' },
	{ value: PIPELINE.UNKNOWN, label: 'Not made with Eise' },
];
const chosenPipeline = ref('');
// Non-null when the file told us, which is what shows the "read from the file"
// hint. The user can still override it.
const detectedPipeline = ref(null);

// Two things can preselect this, and they are not equally certain:
//
//   session - the post-processor computed it from what actually happened here,
//             including a slider diff against defaults
//   file    - an Eise export carries its provenance in a PNG text chunk, so a
//             stack made here months ago identifies itself on re-upload
//
// Both are only a starting point. Someone who opens an unprocessed Eise export
// and sharpens it has an image that really was stacked AND post-processed here,
// across two sittings that neither source can see as one, so the answer stays
// theirs to change.
//
// `imported` never preselects: it means the post-processor opened a file and
// nothing was applied, which is not a claim to make on someone's behalf. It
// leaves the field empty, which the form then requires them to fill.
function detectPipeline(metadata) {
	const fromSession = metadata?.pipeline || null;
	const fromFile = metadata?.text ? parseEiseMetadata(metadata.text)?.pipeline : null;
	const pipeline = fromSession || fromFile;
	if (!PIPELINE_OPTIONS.some(o => o.value === pipeline) || pipeline === PIPELINE.UNKNOWN) return null;
	return { pipeline, source: fromSession ? 'session' : 'file' };
}

const detectedHint = computed(() => {
	if (!detectedPipeline.value) return '';
	return detectedPipeline.value.source === 'session'
		? 'Filled in from what you just did in Eise. Change it if that\'s not right.'
		: "Read from the file's own Eise metadata. Change it if that's not right.";
});

watch(() => props.metadata, metadata => {
	const detected = detectPipeline(metadata);
	detectedPipeline.value = detected;
	chosenPipeline.value = detected?.pipeline || '';
}, { immediate: true });

const today = new Date().toISOString().slice(0, 10);

const canSubmit = computed(() =>
	name.value.trim().length > 0 &&
	!!chosenPipeline.value &&
	!submitting.value &&
	!!props.canvas
);

function validAstrobin(url) {
	if (!url) return true;
	try {
		const u = new URL(url);
		return u.protocol === 'https:' && /(^|\.)astrobin\.com$/.test(u.hostname);
	} catch { return false; }
}

async function makeThumb(canvas) {
	const MAX = 400;
	const w = canvas.width;
	const h = canvas.height;
	const scale = Math.min(1, MAX / Math.max(w, h));
	const tw = Math.max(1, Math.round(w * scale));
	const th = Math.max(1, Math.round(h * scale));
	const off = new OffscreenCanvas(tw, th);
	off.getContext('2d').drawImage(canvas, 0, 0, tw, th);
	return await off.convertToBlob({ type: 'image/webp', quality: 0.85 });
}

async function makePng(canvas) {
	const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'));
	if (!blob || !props.metadata) return blob;
	return await writePngMetadataToBlob(blob, props.metadata);
}

// What the gallery row records. Falls back to the metadata's own pipeline for
// the "upload an Eise stack" path, where the file speaks for itself and this
// session did no work at all.
function provenanceFields() {
	const text = props.metadata?.text || null;
	// The field is always on screen and always required, so what it says is
	// what we record. It may differ from both the session and the file: only
	// the person knows the whole history of their own image.
	const pipeline = chosenPipeline.value || PIPELINE.UNKNOWN;

	// Someone who overrides a detected file down to "not made with Eise" is
	// telling us the chunks are stale. Storing settings underneath that answer
	// would contradict it on the gallery page.
	const keepSettings = pipeline !== PIPELINE.UNKNOWN;
	return {
		pipeline,
		stack_settings: keepSettings ? (text?.[KEYS.stack] || '') : '',
		post_settings: keepSettings ? (text?.[KEYS.post] || '') : '',
	};
}

async function refreshPreview(c) {
	if (!c || !c.width || !c.height) {
		console.warn('[PublishModal] no canvas or zero dimensions', c);
		return;
	}
	try {
		if (previewUrl.value) URL.revokeObjectURL(previewUrl.value);
		thumbBlob = await makeThumb(c);
		previewUrl.value = URL.createObjectURL(thumbBlob);
	} catch (e) {
		console.error('[PublishModal] thumb generation failed', e);
	}
}

onMounted(() => refreshPreview(props.canvas));
watch(() => props.canvas, c => refreshPreview(c));

onBeforeUnmount(() => {
	if (previewUrl.value) URL.revokeObjectURL(previewUrl.value);
});

// The API will only accept an upload that carries one of these. Fetched here
// rather than when the dialog opens, so the ten minute window covers the
// upload itself and never expires under a dialog someone left sitting open.
//
// Sent as a HEADER, which is the part that matters: it makes the POST a
// non-simple CORS request, so a page on another origin cannot fire the upload
// at all. Failure is not fatal here - the server decides whether a tokenless
// upload is allowed - so a deploy of this file ahead of the API does not take
// publishing down.
async function uploadToken() {
	try {
		const res = await fetch(`${API_BASE}/submissions/token`);
		if (!res.ok) return null;
		return (await res.json()).token || null;
	} catch {
		return null;
	}
}

async function submit() {
	if (!chosenPipeline.value) {
		error.value = 'Please say how this image was made';
		return;
	}
	if (!canSubmit.value) return;
	if (!validAstrobin(astrobinUrl.value.trim())) {
		error.value = 'Astrobin URL must be a https://astrobin.com/… link';
		return;
	}
	error.value = '';
	submitting.value = true;
	try {
		const image = await makePng(props.canvas);
		const thumb = thumbBlob || await makeThumb(props.canvas);
		const fd = new FormData();
		fd.set('name', name.value.trim());
		fd.set('title', title.value.trim());
		fd.set('description', description.value.trim());
		fd.set('astrobin_url', astrobinUrl.value.trim());
		fd.set('captured_at', capturedAt.value);
		fd.set('image', image, 'stack.png');
		fd.set('thumb', thumb, 'thumb.webp');
		const provenance = provenanceFields();
		fd.set('pipeline', provenance.pipeline);
		fd.set('stack_settings', provenance.stack_settings);
		fd.set('post_settings', provenance.post_settings);
		const token = await uploadToken();
		const res = await fetch(`${API_BASE}/submissions`, {
			method: 'POST',
			body: fd,
			headers: token ? { 'X-Upload-Token': token } : undefined,
		});
		if (!res.ok) {
			const body = await res.json().catch(() => ({}));
			throw new Error(body.error || `Upload failed (${res.status})`);
		}
		submitted.value = true;
		emit('published');
		setTimeout(close, 2500);
	} catch (e) {
		error.value = e.message || 'Upload failed';
	} finally {
		submitting.value = false;
	}
}

function close() {
	if (submitting.value) return;
	emit('close');
}

function goBack() {
	if (submitting.value) return;
	emit(props.fromExport ? 'back' : 'close');
}
</script>

<style scoped>
/* Clears the sticky chrome rather than fighting it: layouts/default.vue puts
   .app-content in its own stacking context (position: relative; z-index: 1),
   so the header (z-index 20) and the Logger bar (20) paint over any overlay
   rendered inside it no matter how high its z-index. Sitting below the header
   instead of behind it needs no z-index at all. */
.publish-popup-overlay {
	position: fixed;
	inset: 0;
	display: grid;
	place-items: center;
	padding: calc(var(--eise-topbar-h, 60px) + 12px) 16px 52px;
	box-sizing: border-box;
	background: rgba(3, 16, 22, 0.6);
	backdrop-filter: blur(3px);
	z-index: 1000;
}
.publish-popup {
	width: 100%;
	max-width: 1080px;
	max-height: 100%;
	overflow-y: auto;
	box-sizing: border-box;
	background: var(--eise-panel);
	border: 1px solid var(--eise-panel-border);
	border-radius: 14px;
	box-shadow: 0 24px 70px rgba(0, 0, 0, 0.5);
	color: var(--eise-body);
}
.modal-head {
	display: flex;
	align-items: flex-start;
	justify-content: space-between;
	gap: 20px;
	padding: 22px 24px 0;
}
.modal-head-text { min-width: 0; }
.publish-popup h3 {
	margin: 0 0 6px;
	font-size: 18px;
	font-weight: 600;
	letter-spacing: -0.01em;
	color: var(--eise-bright);
}
.publish-intro {
	margin: 0;
	max-width: 68ch;
	font-size: 14px;
	line-height: 1.55;
	color: var(--eise-muted-2);
	text-wrap: pretty;
}
.publish-intro a {
	color: var(--eise-link);
	text-decoration: none;
	border-bottom: 1px solid rgba(143, 207, 224, 0.35);
}
.publish-intro a:hover { color: #b7e4f2; }
.popup-close-x {
	flex: 0 0 auto;
	width: 32px;
	height: 32px;
	display: grid;
	place-items: center;
	padding: 0;
	border-radius: 7px;
	background: transparent;
	border: 1px solid var(--eise-panel-border);
	color: var(--eise-on-dark);
	cursor: pointer;
}
.popup-close-x:hover:not(:disabled) {
	background: rgba(255, 255, 255, 0.07);
	color: var(--eise-bright);
}
.popup-close-x:disabled { opacity: 0.4; cursor: not-allowed; }

/* Preview left, form right, same shell as the export modal. */
.modal-grid {
	display: grid;
	grid-template-columns: minmax(0, 1fr) minmax(0, 1.1fr);
	gap: 24px;
	padding: 20px 24px 24px;
}
.publish-preview {
	display: grid;
	place-items: center;
	min-height: 280px;
	aspect-ratio: 1 / 1;
	/* Inset so the stack never butts against the frame. Without it the image
	   grows to the full box and its own black background runs into the rounded
	   corners, which reads as a rendering fault rather than as a frame. */
	padding: 10px;
	box-sizing: border-box;
	background: #000000;
	border: 1px solid rgba(255, 255, 255, 0.1);
	border-radius: 10px;
	overflow: hidden;
}
.publish-preview img {
	/* A grid item's default min-height is auto, i.e. its intrinsic size, and
	   that beats max-height: 100%. A 400px-tall thumb in the 130px small-screen
	   frame therefore rendered at full height and was cropped by overflow
	   rather than scaled down. Zeroing both minimums restores the cap. */
	min-width: 0;
	min-height: 0;
	max-width: 100%;
	max-height: 100%;
	object-fit: contain;
	display: block;
}
.modal-controls {
	min-width: 0;
	display: flex;
	flex-direction: column;
	gap: 14px;
}
/* Short fields pair up so the form does not become one long column that pushes
   the Publish button below the fold. */
.field-pair {
	display: grid;
	grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
	gap: 12px;
}
.field-pair-date { grid-template-columns: minmax(0, 0.8fr) minmax(0, 1.2fr); }
.publish-field {
	display: flex;
	flex-direction: column;
	gap: 6px;
	min-width: 0;
}
.publish-label {
	font-size: 12px;
	font-weight: 500;
	color: var(--eise-body);
}
.publish-label .optional {
	font-weight: 400;
	color: var(--eise-muted);
}
.publish-field .required { color: var(--eise-gilt-lt); }
.publish-field input,
.publish-field select,
.publish-field textarea {
	width: 100%;
	box-sizing: border-box;
	padding: 0 11px;
	height: 38px;
	border-radius: 7px;
	background: rgba(255, 255, 255, 0.05);
	border: 1px solid var(--eise-panel-border);
	color: var(--eise-bright);
	font-family: inherit;
	font-size: 14px;
}
.publish-field input[type="date"],
.publish-field select { color-scheme: dark; }
.publish-field textarea {
	height: auto;
	padding: 9px 11px;
	line-height: 1.5;
	resize: vertical;
}
.publish-field input::placeholder,
.publish-field textarea::placeholder { color: #5d7580; }
.publish-field select.unanswered { color: #5d7580; }
.publish-field input:focus,
.publish-field select:focus,
.publish-field textarea:focus {
	outline: none;
	border-color: rgba(217, 169, 74, 0.6);
}
.publish-field input:disabled,
.publish-field select:disabled,
.publish-field textarea:disabled { opacity: 0.55; }
.publish-field-help {
	margin: -6px 0 0;
	font-size: 12px;
	color: var(--eise-muted-2);
}
.publish-error {
	padding: 9px 12px;
	border-radius: 7px;
	background: rgba(196, 78, 78, 0.14);
	border: 1px solid rgba(196, 78, 78, 0.4);
	color: #f0b4b4;
	font-size: 14px;
}
.publish-success {
	padding: 40px 24px 44px;
	text-align: center;
	color: var(--eise-bright);
}
.publish-success .subtle {
	margin-top: 5px;
	font-size: 14px;
	color: var(--eise-muted-2);
}
.publish-popup-footer {
	display: flex;
	justify-content: flex-end;
	align-items: center;
	gap: 8px;
	margin-top: auto;
	padding-top: 6px;
}
.publish-back {
	height: 38px;
	padding: 0 16px;
	border-radius: 7px;
	background: rgba(255, 255, 255, 0.06);
	border: 1px solid rgba(255, 255, 255, 0.16);
	color: var(--eise-bright);
	font-family: inherit;
	font-size: 14px;
	cursor: pointer;
}
.publish-back:hover:not(:disabled) { background: rgba(255, 255, 255, 0.11); }
.publish-back:disabled { opacity: 0.5; cursor: not-allowed; }
.publish-submit {
	height: 38px;
	padding: 0 20px;
	border: none;
	border-radius: 7px;
	background: var(--eise-gilt);
	color: var(--eise-panel);
	font-family: inherit;
	font-size: 14px;
	font-weight: 600;
	cursor: pointer;
}
.publish-submit:hover:not(:disabled) { background: #f3d290; }
.publish-submit:disabled {
	background: rgba(255, 255, 255, 0.08);
	color: #5d7580;
	cursor: not-allowed;
}
@media (max-width: 860px) {
	.modal-grid { grid-template-columns: minmax(0, 1fr); }
	/* Same reasoning as the export modal: stacked, a square preview buries the
	   form. It shrinks to a thumbnail so the fields and Publish stay reachable. */
	.publish-preview {
		aspect-ratio: auto;
		min-height: 0;
		height: 130px;
		max-width: 190px;
		margin: 0 auto;
	}
	/* Three rows shorter than stacking everything. The textarea gives up a row
	   too; it scrolls, and capture notes are usually one line. */
	.publish-field textarea { height: 76px; }
}
/* The pairs stay paired well below the point where the modal goes single
   column: at 860px two fields still have ~390px each, and collapsing them
   there pushed Publish below the fold. */
@media (max-width: 600px) {
	.field-pair,
	.field-pair-date { grid-template-columns: minmax(0, 1fr); }
}
</style>
