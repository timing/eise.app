<template>
<div class="batch-post-processor">
	<!-- Everything this component contributes now lives in the post processor's
	     toolbar, canvas and export modal (the #nav, #status and #export-* slots
	     below), so there is no bar of its own above the canvas any more. -->

	<!-- Main post processor wrapper (grows to fill space) -->
	<div class="post-processor-wrapper">
		<!-- Main post processor (no :key so settings persist across navigation) -->
		<PostProcessor
			ref="postProcessorRef"
			v-if="currentResult"
			:file="currentBlob"
			:float32Data="currentFloat32Data"
			:imageDimensions="currentDimensions"
			@processed="onProcessed"
		>
			<template #nav>
				<div class="nav-group">
					<div class="variant-nav">
						<button class="variant-arrow" aria-label="Previous stack" @click="prevImage" :disabled="currentIndex <= 0 || isNavigating">
							<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 6l-6 6 6 6" /></svg>
						</button>
						<div class="variant-label">
							<div class="variant-title">
								<span class="variant-name">{{ currentResult?.name || 'Image' }}</span>
								<span class="variant-index">{{ currentIndex + 1 }}/{{ results.length }}</span>
							</div>
							<div v-if="isNavigating" class="variant-sub is-saving">saving…</div>
							<div v-else-if="isContinuousMode && currentResult" class="variant-sub">sharpness <span class="variant-score">{{ formatScore(currentResult.sharpness) }}</span></div>
						</div>
						<button class="variant-arrow" aria-label="Next stack" @click="nextImage" :disabled="currentIndex >= results.length - 1 || isNavigating">
							<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 6l6 6-6 6" /></svg>
						</button>
					</div>
					<!-- Aligns the stacks you step through with those arrows, so it
					     belongs beside them. The export modal carries the same
					     button, on the same state, for whoever meets it there
					     first. -->
					<span v-if="canAlign" class="align-wrap" :title="alignTitle">
						<button class="align-btn" @click="alignAllStacks" :disabled="alignDisabled">
							{{ alignLabel }}
						</button>
					</span>
				</div>
			</template>

			<!-- Progress for a whole-set export. Over the canvas, opposite the
			     zoom pill, because it comes and goes for minutes at a time and
			     must not move anything when it does. -->
			<template #status>
				<span v-if="exportStatus" class="export-status">{{ exportStatus }}</span>
			</template>

			<!-- Separate images tab of the Export modal: the whole set, under the
			     single-image exports it belongs with. -->
			<template #export-batch>
				<div v-if="canAlign" class="batch-field">
					<span class="batch-label">Alignment</span>
					<span class="batch-align" :title="alignTitle">
						<button class="batch-btn" @click="alignAllStacks" :disabled="alignDisabled">
							{{ alignLabel }}
						</button>
					</span>
					<p class="batch-note">{{ alignNote }}</p>
				</div>

				<div class="batch-field">
					<span class="batch-label">All {{ results.length }} stacks</span>
					<div class="batch-destination">
						<button v-if="supportsDirectoryPicker" class="batch-btn batch-folder-btn" @click="selectExportDirectory">
							<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M3 7.5A1.5 1.5 0 0 1 4.5 6h4l2 2.5h7A1.5 1.5 0 0 1 19 10v7a1.5 1.5 0 0 1-1.5 1.5h-13A1.5 1.5 0 0 1 3 17z" /></svg>
							{{ exportDirHandle ? 'Change folder' : 'Choose folder' }}
						</button>
						<span class="batch-destination-text">
							<template v-if="exportDirName">Saving into <strong>{{ exportDirName }}</strong></template>
							<template v-else-if="supportsDirectoryPicker">No folder picked yet, so {{ results.length }} files download one by one.</template>
							<template v-else>{{ results.length }} files download one by one. This browser cannot save straight into a folder.</template>
						</span>
					</div>
					<div class="batch-buttons">
						<button class="batch-btn primary" @click="exportAll('processed')" :disabled="isProcessingAll || isExporting">
							<svg class="batch-dl" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 4v11m0 0-4.5-4.5M12 15l4.5-4.5M4 19h16" /></svg>
							Export all processed
						</button>
						<button class="batch-btn" @click="exportAll('unprocessed')" :disabled="isExporting">
							<svg class="batch-dl" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 4v11m0 0-4.5-4.5M12 15l4.5-4.5M4 19h16" /></svg>
							Export all unprocessed
						</button>
					</div>
					<p class="batch-note">
						Processed exports carry your current adjustments, so any stack you have not opened yet is processed first and that takes a moment each. Unprocessed exports are the stacks straight out of stacking, in 16-bit PNG.
					</p>
					<p v-if="exportStatus" class="batch-progress">{{ exportStatus }}</p>
					<p v-else-if="lastExportNote" class="batch-progress is-done">{{ lastExportNote }}</p>
				</div>
			</template>

			<!-- Rotation video tab. Its presence is what gives the Export modal
			     tabs at all, so it is bound to whether a video is really possible:
			     an encoder, more than one stack, and a set that is not one
			     continuous run of the same frames. -->
			<template v-if="canExportVideo" #export-video-media>
				<div class="video-preview-frame">
					<canvas ref="videoPreviewCanvas"></canvas>
					<span v-if="!videoPreviewReady" class="video-preview-note">Preparing preview…</span>
				</div>
				<p class="video-preview-hint">
					{{ videoFrameCount }} frames, {{ videoDurationLabel }} per loop. {{ videoPreviewCoverage }}
				</p>
			</template>

			<template v-if="canExportVideo" #export-video-controls>
				<div class="batch-field">
					<span class="batch-label">Frame rate</span>
					<div class="batch-presets">
						<button v-for="fps in videoFpsPresets" :key="fps" type="button"
							class="batch-preset" :class="{ active: videoFps === fps }" @click="videoFps = fps">
							{{ fps }} fps
						</button>
					</div>
				</div>

				<label class="batch-check">
					<input type="checkbox" v-model="videoPingPong" />
					<span class="batch-check-text">
						Play back and forth
						<small>Runs the set forwards then backwards so the loop never jumps.</small>
					</span>
				</label>

				<div v-if="canAlign" class="batch-field">
					<span class="batch-label">Alignment</span>
					<span class="batch-align" :title="alignTitle">
						<button class="batch-btn" @click="alignAllStacks" :disabled="alignDisabled">
							{{ alignLabel }}
						</button>
					</span>
					<p class="batch-note">{{ alignNote }}</p>
				</div>

				<div class="batch-field">
					<span class="batch-label">Video</span>
					<button class="batch-btn primary" @click="exportVideo" :disabled="isEncodingVideo || isProcessingAll">
						<svg class="batch-dl" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 4v11m0 0-4.5-4.5M12 15l4.5-4.5M4 19h16" /></svg>
						Export video (MP4)
					</button>
					<p v-if="exportStatus" class="batch-progress">{{ exportStatus }}</p>
				</div>
			</template>
		</PostProcessor>
	</div>
</div>
</template>

<script setup>
import { ref, computed, watch, onMounted, onUnmounted, nextTick } from 'vue';
import PostProcessor from '@/components/PostProcessor.vue';
import { alignStackedImages, commonFrameSize, float32ToBlob } from '@/utils/stackAlignment.js';
import { useProcessingState } from '@/composables/useProcessingState.js';
import { isVideoEncodingSupported, encodeFramesToMP4, downloadBlob as downloadVideoBlob } from '@/utils/videoEncoder.js';

const props = defineProps({
	results: {
		type: Array,
		required: true,
		default: () => []
	}
});

const emit = defineEmits(['close']);

// Get setInputFilename to update export filename when navigating
const { setInputFilename, getBatchStartIndex, setBatchStartIndex } = useProcessingState();

// State
const currentIndex = ref(0);

onMounted(() => {
    // Set initial index if provided via state
    const startIndex = getBatchStartIndex();
    if (startIndex >= 0 && startIndex < props.results.length) {
        currentIndex.value = startIndex;
        // Reset it so it doesn't affect future sessions
        setBatchStartIndex(0);
    }
});

// Check if we are in continuous stacking mode (filenames like "5% Stack")
const isContinuousMode = computed(() => {
    return props.results.some(r => r.name && r.name.includes('% Stack'));
});

function formatScore(val) {
    if (val === undefined || val === null) return 'N/A';
    return typeof val === 'number' ? val.toFixed(4) : val;
}

const isExporting = ref(false);
const isAligning = ref(false);
const isEncodingVideo = ref(false);
const videoProgress = ref('');
const videoEncodingSupported = ref(false);
const alignedResults = ref(null); // Store aligned versions
const processedResults = ref({}); // Store post-processed versions keyed by result id
const exportDirHandle = ref(null); // File System Access API directory handle
const exportDirName = ref(null);
const supportsDirectoryPicker = ref(false);
const postProcessorRef = ref(null);

// Rotation video tab. The slots that carry it are bound to this, and their
// presence is what gives the export modal its tabs, so a set that cannot
// become a video shows no video tab at all rather than a dead button.
const canExportVideo = computed(() =>
	videoEncodingSupported.value && !isContinuousMode.value && props.results.length >= 2
);
// Aligning is a set-wide export concern now, so it lives in the export modal
// next to the things it changes rather than in the toolbar. A continuous run
// already shares one reference frame, and alignment runs once: after that the
// button is a statement of fact rather than an action.
const canAlign = computed(() => !isContinuousMode.value && props.results.length >= 2);
const isAligned = computed(() => !!alignedResults.value);
const alignDisabled = computed(() => isAligning.value || isAligned.value);
const alignLabel = computed(() => {
	if (isAligning.value) return 'Aligning…';
	return isAligned.value ? 'Stacks aligned' : 'Align Stacks';
});
const alignTitle = computed(() =>
	isAligned.value ? 'The stacks are already aligned on the same reference frame' : 'Line every stack up on the same reference frame'
);
const alignNote = computed(() =>
	isAligned.value
		? 'Every stack sits on the same reference frame, so the set holds still.'
		: 'Lines every stack up on the same reference frame, so the set does not wobble from one to the next.'
);

const videoFpsPresets = [8, 12, 24];
const videoFps = ref(12);
const videoPingPong = ref(true);
// Matches encodeFramesToMP4's defaults: half a second parked on each end so a
// loop has a readable start and finish.
const VIDEO_HOLD_FRAMES = 6;

// Current result (use aligned if available)
const currentResult = computed(() => {
	if (props.results.length === 0 || currentIndex.value < 0) return null;
	const original = props.results[currentIndex.value];

	// If we have aligned results, merge the aligned data
	if (alignedResults.value && alignedResults.value[currentIndex.value]) {
		return {
			...original,
			result: {
				...original.result,
				...alignedResults.value[currentIndex.value]
			}
		};
	}
	return original;
});

// Current blob for PostProcessor
const currentBlob = computed(() => {
	return currentResult.value?.result?.blob || null;
});

// Current float32 data for PostProcessor
const currentFloat32Data = computed(() => {
	return currentResult.value?.result?.float32Data || null;
});

// Current dimensions
const currentDimensions = computed(() => {
	const result = currentResult.value?.result;
	if (!result) return { width: 0, height: 0 };
	return { width: result.width, height: result.height };
});

// The adjustments the post processor last produced a frame with. Every stack
// kept in processedResults carries the signature it was made under, so a copy
// made before the panel changed can be told apart from a current one. Without
// this, changing a slider and exporting again would ship the set as it looked
// before the change for every stack but the one on screen.
const liveSettings = ref(null);
function isCurrent(result) {
	const stored = processedResults.value[result.id];
	return !!stored?.float32Data && stored.settings === liveSettings.value;
}

// Save current processed data to processedResults (waits for processing to complete)
async function saveCurrentProcessedData() {
	// Wait for any in-progress processing to complete
	if (postProcessorRef.value?.waitForProcessing) {
		await postProcessorRef.value.waitForProcessing();
	}

	const result = props.results[currentIndex.value];
	if (result?.id && postProcessorRef.value?.getProcessedData) {
		const processed = postProcessorRef.value.getProcessedData();
		if (processed?.float32Data) {
			processedResults.value[result.id] = processed;
			liveSettings.value = processed.settings ?? liveSettings.value;
			console.log(`[Batch] Saved processed data for ${result.name}`);
		}
	}
}

// Navigation state to prevent double-clicks during async save
const isNavigating = ref(false);

// Navigation
async function prevImage() {
	if (currentIndex.value > 0 && !isNavigating.value) {
		isNavigating.value = true;
		await saveCurrentProcessedData();
		currentIndex.value--;
		isNavigating.value = false;
	}
}

async function nextImage() {
	if (currentIndex.value < props.results.length - 1 && !isNavigating.value) {
		isNavigating.value = true;
		await saveCurrentProcessedData();
		currentIndex.value++;
		isNavigating.value = false;
	}
}

// Handle processed data from PostProcessor
function onProcessed(data) {
	// The image on screen is re-processed on every change, so its signature is
	// the live one by definition.
	liveSettings.value = data.settings ?? null;
	const result = props.results[currentIndex.value];
	if (result?.id) {
		processedResults.value[result.id] = data;
		console.log(`[Batch] Stored processed result for ${result.name}`);
	}
}

// Process all images by visiting each one and waiting for processing
const isProcessingAll = ref(false);
const processingAllProgress = ref('');

async function processAllImages(onProgress = null) {
	if (props.results.length === 0) return;

	const originalIndex = currentIndex.value;
	isProcessingAll.value = true;

	try {
		for (let i = 0; i < props.results.length; i++) {
			const result = props.results[i];

			// Skip only what was processed under the settings now on screen.
			// A copy made before the last slider move has to be redone, or the
			// set goes out with one stack adjusted and the rest as they were.
			if (isCurrent(result)) {
				console.log(`[Batch] Skipping ${result.name} (already processed)`);
				continue;
			}

			const msg = `Processing ${i + 1}/${props.results.length}: ${result.name}`;
			processingAllProgress.value = msg;
			if (onProgress) onProgress(i + 1, props.results.length, msg);
			console.log(`[Batch] ${msg}`);

			// Navigate to this image
			currentIndex.value = i;

			// Wait for Vue to update the PostProcessor with new props
			await nextTick();

			// Wait a small moment for PostProcessor to start processing
			await new Promise(r => setTimeout(r, 100));

			// Wait for processing to complete
			if (postProcessorRef.value?.waitForProcessing) {
				await postProcessorRef.value.waitForProcessing();
			}

			// Save the processed data
			await saveCurrentProcessedData();
		}

		// Restore original index
		currentIndex.value = originalIndex;
		await nextTick();

		console.log(`[Batch] All ${props.results.length} images processed`);
	} finally {
		isProcessingAll.value = false;
		processingAllProgress.value = '';
	}
}

// What the leftover header bar reports while a whole-set export runs. The menu
// that starts these lives in the post processor toolbar now, so the progress
// can no longer ride on its button label.
const exportStatus = computed(() => {
	if (isProcessingAll.value) return processingAllProgress.value;
	if (isEncodingVideo.value) return videoProgress.value;
	if (isExporting.value) return 'Exporting…';
	return '';
});

// Writing a handful of stacks into a folder can finish in well under a second,
// so 'Exporting…' is gone before anyone has read it and nothing on screen says
// the files exist. This line stays put until the next export replaces it.
const lastExportNote = ref('');

function formatExportTime(date) {
	return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

// Select export directory using File System Access API
async function selectExportDirectory() {
	try {
		const handle = await window.showDirectoryPicker({ mode: 'readwrite' });
		exportDirHandle.value = handle;
		exportDirName.value = handle.name;
		console.log('[Export] Selected directory:', handle.name);
	} catch (err) {
		if (err.name === 'AbortError') {
			return;
		}
		console.warn('[Export] Directory picker failed:', err.message);
		alert('Directory selection failed. Exports will download normally instead.');
	}
}

// Export all images (processed or unprocessed)
async function exportAll(type) {
	// Process all images first when exporting processed
	if (type === 'processed') {
		await processAllImages();
	}

	// Try to select export folder if not already selected
	if (!exportDirHandle.value) {
		try {
			const handle = await window.showDirectoryPicker({ mode: 'readwrite' });
			exportDirHandle.value = handle;
			exportDirName.value = handle.name;
			console.log('[Export] Selected directory:', handle.name);
		} catch (err) {
			// User cancelled or API not available - continue with downloads
			if (err.name !== 'AbortError') {
				console.log('[Export] Directory picker not available, using downloads');
			}
		}
	}

	isExporting.value = true;
	lastExportNote.value = '';
	let written = 0;
	// Remembered here because a revoked folder clears exportDirName before the
	// note is written, and files already on disk still went somewhere.
	let destination = null;
	let stoppedEarly = false;

	try {
		for (let i = 0; i < props.results.length; i++) {
			const result = props.results[i];
			let blob;
			let suffix = '';

			if (type === 'processed') {
				let processed;

				// For current image, get directly from PostProcessor
				if (i === currentIndex.value && postProcessorRef.value?.getProcessedData) {
					processed = postProcessorRef.value.getProcessedData();
				} else {
					processed = processedResults.value[result.id];
				}

				if (processed?.float32Data) {
					blob = await float32ToBlob(processed.float32Data, processed.width, processed.height);
					suffix = '_processed';
				} else {
					console.warn(`[Export] No processed data for ${result.name} - using original. Visit image to process it.`);
					if (alignedResults.value?.[i]?.blob) {
						blob = alignedResults.value[i].blob;
						suffix = '_aligned';
					} else {
						blob = result.result?.blob;
					}
				}
			} else {
				// Unprocessed: re-encode from float32 so the export keeps the full
				// 16-bit stack. result.blob is an 8-bit canvas PNG, which throws
				// away most of the range on a dim linear stack.
				if (result.result?.float32Data) {
					blob = await float32ToBlob(result.result.float32Data, result.result.width, result.result.height);
				} else {
					blob = result.result?.blob;
				}
			}

			if (!blob) continue;

			const baseName = result.name.replace(/\.[^/.]+$/, '');
			const index = String(i + 1).padStart(3, '0');
			const filename = `${baseName}_eise_stacked${suffix}_${index}.png`;

			if (exportDirHandle.value) {
				// Write directly to selected directory
				destination = exportDirHandle.value.name;
				await writeToDirectory(exportDirHandle.value, filename, blob);
			} else {
				// Fallback to download
				await downloadBlob(blob, filename);
			}
			written++;
		}
		console.log(`[Export] Completed exporting ${props.results.length} images`);
	} catch (err) {
		console.error('[Export] Failed:', err);
		stoppedEarly = true;
		// If directory access was revoked, clear the handle
		if (err.name === 'NotAllowedError') {
			exportDirHandle.value = null;
			exportDirName.value = null;
		}
	} finally {
		isExporting.value = false;
		if (written > 0) {
			const files = `${written} ${written === 1 ? 'file' : 'files'}`;
			const at = formatExportTime(new Date());
			const where = destination
				? `Saved ${files} into ${destination} at ${at}`
				: `Downloaded ${files} at ${at}`;
			lastExportNote.value = stoppedEarly ? `${where}, then the export stopped early.` : where;
		}
	}
}

// Write blob to directory using File System Access API
async function writeToDirectory(dirHandle, filename, blob) {
	const fileHandle = await dirHandle.getFileHandle(filename, { create: true });
	const writable = await fileHandle.createWritable();
	await writable.write(blob);
	await writable.close();
}

// Download blob as file (fallback)
async function downloadBlob(blob, filename) {
	const url = URL.createObjectURL(blob);
	const a = document.createElement('a');
	a.href = url;
	a.download = filename;
	document.body.appendChild(a);
	a.click();
	document.body.removeChild(a);
	URL.revokeObjectURL(url);
	// Small delay between downloads
	await new Promise(resolve => setTimeout(resolve, 300));
}

// Export video (MP4) from all processed frames
async function exportVideo() {
	if (props.results.length < 2) {
		console.warn('[Video] Need at least 2 frames for video');
		return;
	}

	isEncodingVideo.value = true;
	videoProgress.value = 'Processing all images...';

	try {
		// Process all images first to ensure we have processed data
		await processAllImages((current, total, msg) => {
			videoProgress.value = msg;
		});

		// Collect all frames (prefer processed, fall back to aligned, then original)
		const frames = [];
		for (let i = 0; i < props.results.length; i++) {
			const result = props.results[i];
			let frameData = null;

			// Try processed data first
			const processed = processedResults.value[result.id];
			if (processed?.float32Data) {
				frameData = processed;
			}
			// Try aligned data
			else if (alignedResults.value?.[i]?.float32Data) {
				frameData = alignedResults.value[i];
			}
			// Fall back to original
			else if (result.result?.float32Data) {
				frameData = result.result;
			}

			if (frameData?.float32Data) {
				frames.push({
					float32Data: frameData.float32Data,
					width: frameData.width,
					height: frameData.height
				});
			}
		}

		if (frames.length < 2) {
			console.warn('[Video] Not enough frames with data');
			alert('Not enough frames with image data. Please ensure images are loaded.');
			return;
		}

		console.log(`[Video] Encoding ${frames.length} frames to MP4...`);

		// Encode to MP4
		const videoBlob = await encodeFramesToMP4(frames, {
			fps: videoFps.value,
			pingPong: videoPingPong.value,
			holdFirstFrame: VIDEO_HOLD_FRAMES,
			holdLastFrame: VIDEO_HOLD_FRAMES,
			onProgress: (current, total, message) => {
				videoProgress.value = message;
			}
		});

		// Generate filename from first result
		const baseName = props.results[0]?.name?.replace(/\.[^/.]+$/, '') || 'eise_video';
		const filename = `${baseName}_eise_animation.mp4`;

		// Download the video
		downloadVideoBlob(videoBlob, filename);

		console.log(`[Video] Export complete: ${filename} (${(videoBlob.size / 1024 / 1024).toFixed(1)} MB)`);
	} catch (err) {
		console.error('[Video] Export failed:', err);
		alert(`Video export failed: ${err.message}`);
	} finally {
		isEncodingVideo.value = false;
		videoProgress.value = '';
	}
}

// Align all stacks for wobble-free animation
async function alignAllStacks() {
	if (props.results.length < 2) return;

	isAligning.value = true;

	try {
		// Collect results with float32Data (include blob for export)
		const stackedResults = props.results
			.filter(r => r.result?.float32Data)
			.map(r => ({
				float32Data: r.result.float32Data,
				width: r.result.width,
				height: r.result.height,
				blob: r.result.blob
			}));

		if (stackedResults.length < 2) {
			console.warn('[Alignment] Not enough images with float32Data');
			return;
		}

		console.log(`[Alignment] Aligning ${stackedResults.length} stacks...`);

		// Run alignment
		const aligned = await alignStackedImages(stackedResults, {
			onProgress: (current, total, message) => {
				console.log(`[Alignment] ${message}`);
			}
		});

		// Store aligned results
		alignedResults.value = aligned;

		// Every processed version was derived from an unaligned stack, so keeping
		// them would pin the set back where it was: the export and the preview
		// both prefer processed data over aligned data. Drop them and let them be
		// built again from the aligned stacks.
		processedResults.value = {};

		console.log('[Alignment] Complete!');
	} catch (err) {
		console.error('[Alignment] Failed:', err);
	} finally {
		isAligning.value = false;
		// Only while the loop is on screen: anywhere else this would run a long
		// pass nobody asked for.
		if (videoPreviewCanvas.value) processAllForPreview();
	}
}

// Keyboard navigation
function handleKeydown(e) {
	if (e.key === 'ArrowLeft') {
		prevImage();
	} else if (e.key === 'ArrowRight') {
		nextImage();
	}
}

onMounted(async () => {
	window.addEventListener('keydown', handleKeydown);
	supportsDirectoryPicker.value = typeof window !== 'undefined' && 'showDirectoryPicker' in window;
	// Check if video encoding is supported
	videoEncodingSupported.value = await isVideoEncodingSupported();
});

onUnmounted(() => {
	window.removeEventListener('keydown', handleKeydown);
	stopVideoPreview();
});

// ---------------------------------------------------------------------------
// Rotation video preview
//
// The modal's media column plays the set the way the encoder will lay it out,
// which is the only thing worth looking at while deciding whether to export it.
// It picks each frame the same way exportVideo() does: the post-processed
// version when there is one, then the aligned stack, then the raw stack. A
// stack nobody has opened has no processed version yet, so the preview says how
// many frames are showing adjustments and offers to fill in the rest; running
// that is the same pass the export runs anyway.
//
// Frames are decoded down to PREVIEW_MAX_DIM. Full-size bitmaps for a whole set
// would hold a second copy of every stack in GPU memory for a preview that is
// never larger than half a modal.
// ---------------------------------------------------------------------------
const PREVIEW_MAX_DIM = 960;
const videoPreviewCanvas = ref(null);
const videoPreviewReady = ref(false);
// Seeded from the set so the duration line reads correctly before the frames
// have finished decoding; corrected after, in case one failed to decode.
const videoFrameCount = ref(props.results.length);
let previewBitmaps = [];
let previewTimer = null;
let previewPos = 0;
let previewToken = 0;
let previewResizeObserver = null;

// How many stacks currently carry the post processor's adjustments. Drives both
// the preview's wording and whether it offers to process the rest.
const processedCount = computed(() => props.results.filter(isCurrent).length);
const videoPreviewCoverage = computed(() => {
	if (isProcessingAll.value) return 'Applying your adjustments to every stack…';
	if (processedCount.value >= props.results.length) return 'Every frame carries your current adjustments.';
	return `${processedCount.value} of ${props.results.length} frames carry your adjustments.`;
});

// Same precedence as exportVideo(): processed, then aligned, then as stacked.
// The size travels with the source so the preview can crop the set to one
// frame without decoding everything first.
function previewSourceFor(index) {
	const result = props.results[index];
	const processed = processedResults.value[result.id];
	if (processed?.float32Data) return { float32: processed, width: processed.width, height: processed.height };
	const aligned = alignedResults.value?.[index];
	if (aligned?.blob) return { blob: aligned.blob, width: aligned.width, height: aligned.height };
	if (aligned?.float32Data) return { float32: aligned, width: aligned.width, height: aligned.height };
	if (result.result?.blob) return { blob: result.result.blob, width: result.result.width, height: result.result.height };
	if (result.result?.float32Data) return { float32: result.result, width: result.result.width, height: result.result.height };
	return null;
}

// The encoder crops a mixed-size set to its smallest frame, centred, and so
// does alignment. The preview has to do the same or it would play a set the
// export will not produce.
async function makePreviewBitmap(source, frame) {
	let bitmap;
	if (source.blob) {
		bitmap = await createImageBitmap(source.blob);
	} else {
		// Same conversion the encoder does: RGBA 0-1 to 0-255, with the clamping
		// and rounding left to Uint8ClampedArray.
		const { float32Data, width, height } = source.float32;
		const rgba = new Uint8ClampedArray(width * height * 4);
		const n = Math.min(rgba.length, float32Data.length);
		for (let i = 0; i < n; i++) rgba[i] = float32Data[i] * 255;
		bitmap = await createImageBitmap(new ImageData(rgba, width, height));
	}

	const cropW = Math.min(Number.isFinite(frame?.width) ? frame.width : bitmap.width, bitmap.width);
	const cropH = Math.min(Number.isFinite(frame?.height) ? frame.height : bitmap.height, bitmap.height);
	const sx = Math.round((bitmap.width - cropW) / 2);
	const sy = Math.round((bitmap.height - cropH) / 2);
	const crops = cropW !== bitmap.width || cropH !== bitmap.height;

	const scale = PREVIEW_MAX_DIM / Math.max(cropW, cropH);
	if (scale >= 1 && !crops) return bitmap;
	const resize = scale < 1
		? {
			resizeWidth: Math.max(1, Math.round(cropW * scale)),
			resizeHeight: Math.max(1, Math.round(cropH * scale)),
			resizeQuality: 'high'
		}
		: {};
	try {
		const small = await createImageBitmap(bitmap, sx, sy, cropW, cropH, resize);
		bitmap.close?.();
		return small;
	} catch {
		// Older Safari ignores the resize options and throws instead.
		return bitmap;
	}
}

// Same shape as buildFrameSequence() in videoEncoder.js, as indices: hold the
// first frame, run forward, hold the last, then walk back for the ping-pong.
function buildPreviewSequence(count, pingPong) {
	const seq = [];
	if (count === 0) return seq;
	for (let i = 0; i < VIDEO_HOLD_FRAMES; i++) seq.push(0);
	for (let i = 0; i < count; i++) seq.push(i);
	for (let i = 0; i < VIDEO_HOLD_FRAMES; i++) seq.push(count - 1);
	if (pingPong && count > 2) {
		for (let i = count - 2; i > 0; i--) seq.push(i);
	}
	return seq;
}

const videoDurationLabel = computed(() => {
	const frames = buildPreviewSequence(videoFrameCount.value, videoPingPong.value).length;
	if (!frames) return '0s';
	return `${(frames / videoFps.value).toFixed(1)}s`;
});

function drawPreviewFrame() {
	const dst = videoPreviewCanvas.value;
	if (!dst || previewBitmaps.length === 0) return;
	const seq = buildPreviewSequence(previewBitmaps.length, videoPingPong.value);
	if (seq.length === 0) return;
	const bitmap = previewBitmaps[seq[previewPos % seq.length]];
	previewPos = (previewPos + 1) % seq.length;
	if (!bitmap) return;

	// Measured on the canvas itself and scaled by devicePixelRatio, for the same
	// reason as the still preview: a CSS-sized canvas renders the stack soft.
	const box = dst.getBoundingClientRect();
	if (!box.width || !box.height) return;
	const dpr = window.devicePixelRatio || 1;
	const cw = Math.max(1, Math.round(box.width * dpr));
	const ch = Math.max(1, Math.round(box.height * dpr));
	if (dst.width !== cw || dst.height !== ch) {
		dst.width = cw;
		dst.height = ch;
	}
	const ctx = dst.getContext('2d');
	ctx.clearRect(0, 0, cw, ch);
	const scale = Math.min(cw / bitmap.width, ch / bitmap.height);
	const w = Math.max(1, Math.round(bitmap.width * scale));
	const h = Math.max(1, Math.round(bitmap.height * scale));
	ctx.imageSmoothingEnabled = true;
	ctx.imageSmoothingQuality = 'high';
	ctx.drawImage(bitmap, Math.round((cw - w) / 2), Math.round((ch - h) / 2), w, h);
}

function restartPreviewTimer() {
	if (previewTimer) clearInterval(previewTimer);
	previewTimer = null;
	if (!videoPreviewReady.value) return;
	previewTimer = setInterval(drawPreviewFrame, 1000 / videoFps.value);
}

async function startVideoPreview() {
	const token = ++previewToken;
	// Paused while the new bitmaps decode: the old ones are closed the moment
	// they are replaced, and drawing a closed bitmap throws.
	if (previewTimer) clearInterval(previewTimer);
	previewTimer = null;
	videoPreviewReady.value = false;
	const sources = [];
	for (let i = 0; i < props.results.length; i++) {
		const source = previewSourceFor(i);
		if (source) sources.push(source);
	}
	const frame = sources.length ? commonFrameSize(sources) : null;
	const bitmaps = [];
	for (const source of sources) {
		try {
			bitmaps.push(await makePreviewBitmap(source, frame));
		} catch (err) {
			console.warn('[Video] Preview frame failed to decode:', err.message);
		}
	}
	// The tab was left, or a rebuild overtook this one, while it was decoding.
	if (token !== previewToken) {
		bitmaps.forEach(b => b.close?.());
		return;
	}
	previewBitmaps.forEach(b => b.close?.());
	previewBitmaps = bitmaps;
	videoFrameCount.value = bitmaps.length;
	videoPreviewReady.value = bitmaps.length >= 2;
	previewPos = 0;
	if (!videoPreviewReady.value) return;
	drawPreviewFrame();
	restartPreviewTimer();
}

function stopVideoPreview() {
	previewToken++;
	if (previewTimer) clearInterval(previewTimer);
	previewTimer = null;
	previewResizeObserver?.disconnect();
	previewResizeObserver = null;
	previewBitmaps.forEach(b => b.close?.());
	previewBitmaps = [];
	videoPreviewReady.value = false;
	previewPos = 0;
}

// The canvas only exists while the video tab is the one on screen, so its ref
// appearing and disappearing is the signal to start and stop playing.
watch(videoPreviewCanvas, (el) => {
	stopVideoPreview();
	if (!el) return;
	if (typeof ResizeObserver !== 'undefined') {
		previewResizeObserver = new ResizeObserver(() => drawPreviewFrame());
		previewResizeObserver.observe(el);
	}
	// Play what we have straight away, then fill in the rest. A stack nobody has
	// opened has no processed version yet, and a preview of frames that are
	// sharp only where you happen to have clicked is worse than no preview. The
	// export runs this same pass anyway, so it costs nothing extra.
	startVideoPreview();
	processAllForPreview();
});

function processAllForPreview() {
	if (isProcessingAll.value || isEncodingVideo.value) return;
	if (processedCount.value >= props.results.length) return;
	processAllImages().catch(err => console.warn('[Video] Preview processing failed:', err.message));
}

watch(videoFps, restartPreviewTimer);
watch(videoPingPong, () => { previewPos = 0; });

// Processing a stack changes which frames the preview should be playing. One
// rebuild per change, except during a bulk pass: that fires once per image, so
// it waits for the pass to finish rather than re-decoding the set N times.
watch([processedCount, isProcessingAll], () => {
	if (!videoPreviewCanvas.value || isProcessingAll.value) return;
	startVideoPreview();
});

// Update export filename when navigating between images
watch(currentResult, (result) => {
	if (result?.name) {
		// Remove extension for cleaner export filename
		const baseName = result.name.replace(/\.[^/.]+$/, '');
		setInputFilename(baseName);
	}
}, { immediate: true });
</script>

<style scoped>
.batch-post-processor {
	display: flex;
	flex-direction: column;
	min-height: 100vh;
	width: 100%;
}

/* The navigator and the action that operates on what it steps through. */
.nav-group {
	display: flex;
	align-items: center;
	gap: 8px;
}

/* Matches the toolbar's other secondary buttons (Rate, Publish). Styled here
   rather than in PostProcessor because scoped CSS does not reach into another
   component's slot content. The tooltip hangs on the wrapper: a disabled
   button receives no hover, so the aligned state would be the one state with
   no explanation. */
.align-wrap {
	display: inline-flex;
}
.align-btn {
	padding: 8px 15px;
	border-radius: 7px;
	background: rgba(255, 255, 255, 0.06);
	border: 1px solid rgba(255, 255, 255, 0.16);
	color: var(--eise-bright);
	font: inherit;
	font-size: 14px;
	font-weight: 500;
	line-height: 1;
	cursor: pointer;
	transition: background 120ms ease;
}
.align-btn:hover:not(:disabled) {
	background: rgba(255, 255, 255, 0.11);
}
.align-btn:disabled {
	opacity: 0.5;
	cursor: not-allowed;
}

.variant-nav {
	display: flex;
	align-items: center;
	gap: 2px;
	height: 38px;
	box-sizing: border-box;
	padding: 3px;
	border-radius: 7px;
	background: rgba(0, 0, 0, 0.22);
	border: 1px solid rgba(217, 169, 74, 0.3);
}

.variant-arrow {
	width: 24px;
	height: 30px;
	display: grid;
	place-items: center;
	padding: 0;
	border: none;
	border-radius: 6px;
	background: transparent;
	color: var(--eise-gilt-lt);
	cursor: pointer;
}

.variant-arrow:hover:not(:disabled) {
	background: rgba(217, 169, 74, 0.16);
}

.variant-arrow:disabled {
	opacity: 0.35;
	cursor: not-allowed;
}

.variant-label {
	padding: 0 2px;
	text-align: center;
	line-height: 1.2;
}

.variant-title {
	display: flex;
	align-items: baseline;
	justify-content: center;
	gap: 7px;
}

.variant-name {
	font-size: 14px;
	font-weight: 600;
	color: #ffffff;
	white-space: nowrap;
}

.variant-index {
	font-family: var(--eise-mono);
	font-size: 11px;
	color: var(--eise-muted);
}

.variant-sub {
	font-family: var(--eise-mono);
	font-size: 11px;
	color: var(--eise-muted-2);
	white-space: nowrap;
}

.variant-score {
	color: #8CCF7E;
}

.variant-sub.is-saving {
	color: var(--eise-gilt-lt);
}

/* The set's half of the Export modal. The modal is PostProcessor's, but this
   content is slotted in from here, so it is styled here too: scoped CSS does
   not reach across into another component's slot content. Everything below
   mirrors the modal's own fields and buttons rather than inventing a second
   look for the same panel. */
.batch-field {
	display: flex;
	flex-direction: column;
	gap: 9px;
	min-width: 0;
}
.batch-label {
	font-size: 11px;
	font-weight: 600;
	letter-spacing: 0.08em;
	text-transform: uppercase;
	color: var(--eise-label);
}
.batch-destination {
	display: flex;
	align-items: center;
	flex-wrap: wrap;
	gap: 10px;
}
.batch-destination-text {
	flex: 1 1 140px;
	min-width: 0;
	font-size: 12px;
	line-height: 1.5;
	color: var(--eise-muted-2);
}
.batch-destination-text strong {
	color: var(--eise-bright);
	font-weight: 600;
}
.batch-buttons {
	display: flex;
	flex-wrap: wrap;
	gap: 8px;
}
.batch-btn {
	flex: 1 1 auto;
	display: inline-flex;
	align-items: center;
	justify-content: center;
	gap: 7px;
	height: 40px;
	padding: 0 14px;
	border-radius: 7px;
	background: rgba(255, 255, 255, 0.06);
	border: 1px solid rgba(255, 255, 255, 0.18);
	color: var(--eise-bright);
	font-family: inherit;
	font-size: 14px;
	font-weight: 600;
	white-space: nowrap;
	cursor: pointer;
	transition: background-color 0.15s, border-color 0.15s;
}
.batch-btn:hover:not(:disabled) {
	background: rgba(255, 255, 255, 0.12);
	border-color: rgba(255, 255, 255, 0.3);
}
.batch-btn:disabled {
	opacity: 0.5;
	cursor: not-allowed;
}
.batch-btn.primary {
	background: var(--eise-gilt);
	border-color: transparent;
	color: var(--eise-panel);
}
.batch-btn.primary:hover:not(:disabled) { background: #f3d290; }
.batch-dl {
	flex: 0 0 auto;
	color: var(--eise-gilt-lt);
}
.batch-btn.primary .batch-dl { color: currentColor; }
/* The tooltip lives on this wrapper rather than the button: a disabled button
   receives no hover, so the one state that most needs explaining would be the
   one state with no tooltip. */
.batch-align {
	display: block;
}
.batch-align .batch-btn {
	width: 100%;
}
/* The folder is a destination, not an export: it sizes to its label and sits
   beside the sentence that says where files will land. */
.batch-folder-btn {
	flex: 0 0 auto;
	height: 34px;
	font-size: 13px;
}
.batch-note {
	margin: 0;
	font-size: 12px;
	line-height: 1.55;
	color: var(--eise-muted-2);
}
.batch-progress {
	margin: 0;
	font-size: 12px;
	font-weight: 600;
	color: var(--eise-gilt-lt);
}
/* The export is over, so this reads as a settled fact rather than as the
   gilt-coloured progress it replaces. */
.batch-progress.is-done {
	color: var(--eise-body);
}

/* Frame rate, as the three speeds anyone actually picks. */
.batch-presets {
	display: flex;
	gap: 6px;
}
.batch-preset {
	flex: 1 1 0;
	height: 36px;
	border-radius: 7px;
	background: rgba(255, 255, 255, 0.04);
	border: 1px solid var(--eise-panel-border);
	color: var(--eise-body);
	font-family: inherit;
	font-size: 13px;
	font-weight: 600;
	cursor: pointer;
	transition: background-color 0.15s, border-color 0.15s;
}
.batch-preset:hover:not(.active) { background: rgba(255, 255, 255, 0.06); }
.batch-preset.active {
	background: rgba(217, 169, 74, 0.16);
	border-color: rgba(217, 169, 74, 0.6);
	color: var(--eise-bright);
}
.batch-check {
	display: flex;
	align-items: flex-start;
	gap: 10px;
	cursor: pointer;
}
.batch-check input {
	margin: 2px 0 0;
	accent-color: var(--eise-gilt);
	cursor: pointer;
}
.batch-check-text {
	font-size: 14px;
	color: var(--eise-body);
}
.batch-check-text small {
	display: block;
	margin-top: 2px;
	font-size: 12px;
	line-height: 1.5;
	color: var(--eise-muted-2);
}

/* The loop playing in the modal's media column. Same frame as the still
   preview it replaces, so switching tabs does not resize the modal. */
.video-preview-frame {
	position: relative;
	display: grid;
	place-items: center;
	aspect-ratio: 4 / 3;
	padding: 10px;
	box-sizing: border-box;
	background: #000000;
	border: 1px solid rgba(255, 255, 255, 0.09);
	border-radius: 10px;
	overflow: hidden;
}
.video-preview-frame canvas {
	display: block;
	width: 100%;
	height: 100%;
}
.video-preview-note {
	position: absolute;
	font-size: 13px;
	color: var(--eise-muted);
}
.video-preview-hint {
	margin: 8px 0 0;
	font-size: 12px;
	line-height: 1.55;
	color: var(--eise-muted-2);
	text-align: center;
}
@media (max-width: 860px) {
	/* Matches the still preview's behaviour in the stacked layout: the loop is
	   there to confirm the motion, not to be studied. */
	.video-preview-frame {
		aspect-ratio: auto;
		height: 160px;
		max-width: 240px;
		margin: 0 auto;
	}
}

/* Progress for a whole-set export. A floating pill in the canvas's top-right,
   mirroring the zoom pill opposite it, so showing and hiding it reflows
   nothing — an export runs for minutes and the page used to jump twice. */
.export-status {
	position: absolute;
	top: 12px;
	right: 12px;
	z-index: 3;
	display: inline-flex;
	align-items: center;
	padding: 6px 12px;
	border-radius: 8px;
	background: rgba(9, 52, 66, 0.88);
	backdrop-filter: blur(8px);
	border: 1px solid rgba(217, 169, 74, 0.3);
	box-shadow: 0 4px 14px rgba(0, 0, 0, 0.3);
	font-family: var(--eise-mono);
	font-size: 12px;
	color: var(--eise-gilt-lt);
	white-space: nowrap;
}

/* PostProcessor wrapper - fills available space */
.post-processor-wrapper {
	flex: 1;
	min-height: 0;
	overflow: auto;
}
</style>
