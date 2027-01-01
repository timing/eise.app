<template>
<div class="page-layout stack-layout">
	<div class="panel">
		<!-- What is being stacked, kept on screen for the whole run. -->
		<div v-if="isProcessing && sourceFile" class="panel-section">
			<FileMetaCard :file="sourceFile" :profile="sourceColorProfile" />
		</div>

		<!-- LoadingIndicator always mounted so it can receive events -->
		<LoadingIndicator />

		<!-- Cancel button during processing -->
		<div v-if="isProcessing" class="action-buttons processing-actions panel-section">
			<button class="cancel-btn" @click="cancelProcessing">Cancel</button>
			<p class="processing-hint">Stacking can take a while, but the results are hopefully worth the wait!</p>
		</div>

		<!-- Error message - always visible when set, regardless of processing state -->
		<div v-if="errorMessage" class="error-message panel-inset">
			<p>{{ errorMessage }}</p>
			<ul v-if="errorAlternatives.length" class="error-alternatives">
				<li v-for="(alt, i) in errorAlternatives" :key="i">
					<a v-if="alt.url" :href="alt.url" :target="alt.external ? '_blank' : undefined" :rel="alt.external ? 'noopener' : undefined">{{ alt.label }}</a>
					<span v-else>{{ alt.label }}</span>
					<small v-if="alt.description">{{ alt.description }}</small>
				</li>
			</ul>
			<p v-if="!errorIsUserFault" class="feedback-prompt">
				Something went wrong. Please
				<a href="https://github.com/timing/eise.app/issues" @click="openErrorFeedback">reach out</a>
				if you keep running into this issue. It could be there is an easy fix, but otherwise
				I could ask you to send (a part) of your data.
			</p>
			<button v-if="!errorIsUserFault" class="reload-button" @click="reloadPage">Start over</button>
		</div>

		<!-- Cancelled message -->
		<div v-if="showCancelledMessage" class="cancelled-message panel-inset">
			<p>Processing cancelled.</p>
			<p class="feedback-prompt">
				<a href="https://github.com/timing/eise.app/issues" @click="openCancelFeedback">Let me know</a>
				if you found it too slow, or you saw an issue right away. I want this to work!
			</p>
			<button class="reload-button" @click="reloadPage">Start over</button>
		</div>

		<!-- Batch info panel - always visible when in batch mode (even during processing) -->
		<BatchInfoPanel
			v-if="isBatchMode"
			:settings="batchSettings"
			@start="handleBatchStart"
			@clear="handleBatchClear"
		/>

		<!-- Initial state: file selection and settings (hidden during processing) -->
		<template v-if="!isProcessing && !isBatchMode">
			<div class="panel-section">
				<h3 class="panel-title">Select files</h3>
				<p class="panel-sub">For stacking and post processing.</p>
				<!-- With files chosen the zone gives way to the file cards below,
				     which name every file and its size, date and colour profile. -->
				<div v-if="selectedFiles.length === 0" class="file-input-wrapper">
					<input id="file-upload" ref="fileInput" type="file" accept="video/*,image/*,.ser,.dng,.cr2,.cr3,.nef,.arw,.orf,.rw2,.raf,.pef,.srw,.nrw,.sr2,.srf,.mrw,.rwl,.3fr,.iiq,.x3f" multiple @change="onFileChanged" title="" />
					<label for="file-upload" class="file-label drop-zone">
						<svg class="drop-icon" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
							<path d="M12 16V4m0 0L7.5 8.5M12 4l4.5 4.5" />
							<path d="M4 15v3a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-3" />
						</svg>
						<span class="drop-text">Drop files here</span>
						<span class="drop-sub">or <span class="drop-browse">browse</span> your computer</span>
						<span class="drop-formats" title="SER, AVI, MP4, MOV, WebM, camera RAW (CR2, CR3, NEF, ARW, RAF, DNG and more), PNG, JPEG, TIFF">SER · AVI · MP4 · RAW · PNG · TIFF</span>
						<span class="drop-privacy">Nothing is uploaded.</span>
					</label>
				</div>

				<p v-if="selectedFiles.length === 0" class="try-sample-line">
					<span>No footage of your own?</span>
					<a href="#" @click.prevent="loadSample('homepage')" :aria-busy="loadingSample" class="try-sample-link">{{ loadingSample ? 'Loading sample…' : 'Try a sample Jupiter clip →' }}</a>
				</p>

				<!-- Batch choice dialog -->
				<div v-if="showBatchChoice" class="batch-choice-dialog">
					<h4>{{ pendingBatchFiles.length }} files selected</h4>
					<p>How would you like to process them?</p>
					<div v-if="qualityMode === 'continuous'" class="lite-mode-warning">Continuous stacking is not available in batch mode. Batch files will be stacked using the percentage method instead.</div>
					<div class="batch-choice-buttons">
						<button class="btn-primary" @click="processBatchMode">
							Stack separately (batch)
							<small>Each file becomes its own stack</small>
						</button>
						<button class="btn-secondary" @click="processCombinedMode">
							Combine into one
							<small>All frames merged together</small>
						</button>
					</div>
					<button class="btn-text" @click="cancelBatchChoice">Cancel</button>
				</div>

				<div v-if="selectedFiles.length > 0 && !showBatchChoice && !isBatchMode" class="selected-files">
					<div class="selected-file-list">
						<div
							v-for="(file, index) in selectedFiles"
							:key="`${file.name}-${index}`"
							class="selected-file-item"
							:class="{ 'is-mismatched': mismatchedFileNames.has(file.name) }"
						>
							<FileMetaCard
								class="selected-file-meta"
								:file="file"
								:profile="selectedFiles.length === 1 ? sourceColorProfile : null"
								flat
							/>
							<button
								v-if="selectedFiles.length > 1"
								class="remove-btn"
								@click="removeSelectedFile(index)"
								:title="`Remove ${file.name}`"
							>&times;</button>
						</div>
					</div>

					<div v-if="showMemoryOptimization" class="memory-optimization-box">
						<p class="optimization-hint">
							Memory optimization options:
						</p>
						<label class="checkbox-option">
							<input type="checkbox" v-model="enablePreCrop" />
							Pre-crop video
							<span v-if="preCropAutoEnabled" class="auto-badge">auto</span>
						</label>
						<label class="checkbox-option">
							<input type="checkbox" v-model="enableMaxFrames" />
							Limit to
							<input type="number" v-model.number="selectedMaxFrames" min="100" max="5000" step="100" class="number-input" :disabled="!enableMaxFrames" />
							frames
						</label>
					</div>

					<div class="action-buttons">
						<button class="btn-primary" :disabled="startPending" @click="startProcessing">{{ startButtonText }}</button>
						<button class="btn-secondary" @click="clearSelection">Clear</button>
					</div>
				</div>
			</div>

			<div class="panel-section">
				<h4 class="panel-label">Target <span class="info-icon" @click="showTargetInfo = !showTargetInfo">ⓘ</span></h4>
				<div class="opt-group">
					<label class="opt-row">
						<input type="radio" v-model="targetType" value="planet" />
						<span>Planet (or Moon fully in frame)</span>
					</label>
					<label class="opt-row">
						<input type="radio" v-model="targetType" value="sun-moon" />
						<span>Surface: Closeup of Sun or Moon</span>
					</label>
				</div>
				<p v-if="showTargetInfo" class="info-text"><strong>Planet:</strong> For full-disk planets or Moon. Rejects frames where the object touches the edge.<br><strong>Surface:</strong> For Moon/Sun closeups. Disables edge detection and uses drift tracking for larger frame-to-frame motion.</p>
			</div>

			<!-- Frame selection hidden in lite mode (defaults to 30%) -->
			<div v-if="!liteModeClient" class="panel-section">
				<h4 class="panel-label">Frame selection <span class="info-icon" @click="showFrameSelectionInfo = !showFrameSelectionInfo">ⓘ</span></h4>
				<div class="opt-group">
					<label class="opt-row">
						<input type="radio" v-model="qualityMode" value="manual" />
						<span>Manually pick best frames threshold</span>
					</label>
					<label class="opt-row">
						<input type="radio" v-model="qualityMode" value="percentage" />
						<span class="opt-inline">Stack best
							<input type="number" v-model.number="stackPercentage" min="1" max="100" class="number-input" :disabled="qualityMode !== 'percentage'" />
							<span class="opt-unit">%</span>
						</span>
					</label>
					<label class="opt-row">
						<input type="radio" v-model="qualityMode" value="continuous" />
						<span>Continuous stacking (5% to 90%) <span class="opt-badge gilt">new</span></span>
					</label>
				</div>
				<p v-if="showFrameSelectionInfo" class="info-text">
					<strong>Manual:</strong> After analysis, you'll see a quality graph and can choose which frames to stack.<br>
					<strong>Percentage:</strong> Automatically selects the sharpest frames. Recommended if you run into memory issues.<br>
					<strong>Continuous:</strong> Stacks the same file multiple times, each time using more frames (5%, 10%, 15%, ... up to 90%). Helps you find the sweet spot between detail and noise without trial and error. Not the same as batch processing, which processes multiple files.
				</p>
			</div>

			<!-- Advanced toggle -->
			<div v-if="!liteModeClient" class="advanced-bar">
				<button type="button" class="advanced-toggle" @click="toggleAdvanced" :aria-expanded="advancedExpanded ? 'true' : 'false'">
					<span class="panel-label">Advanced</span>
					<span class="advanced-chevron" :class="{ open: advancedExpanded }">
						<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 9l6 6 6-6" /></svg>
					</span>
				</button>
			</div>

			<!-- Advanced options hidden in lite mode -->
			<template v-if="!liteModeClient && showAdvanced">
				<div class="panel-section panel-section-flush">
					<h4 class="panel-label">Stacking mode <span class="info-icon" @click="showStackingModeInfo = !showStackingModeInfo">ⓘ</span></h4>
					<div class="opt-group">
						<label class="opt-row">
							<input type="radio" v-model="drizzleMethod" value="normal" />
							<span>Normal (1x)</span>
						</label>
						<label class="opt-row">
							<input type="radio" v-model="drizzleMethod" value="bicubic" />
							<span>1.5x Bicubic drizzle</span>
						</label>
						<label class="opt-row">
							<input type="radio" v-model="drizzleMethod" value="drizzle" />
							<span>1.5x Pixfrac drizzle <span class="opt-badge">beta</span></span>
						</label>
					</div>

					<div v-if="drizzleMethod === 'drizzle'" class="field-grid">
						<label class="field-label" for="pixfrac-input">Pixfrac</label>
						<input id="pixfrac-input" type="number" min="0.3" max="0.95" step="0.05" v-model.number="pixfrac" class="number-input" />
					</div>
					<p v-if="showStackingModeInfo" class="info-text"><strong>Normal:</strong> Stacks at original resolution. Faster and uses less memory.<br><strong>Bicubic drizzle:</strong> 1.5x upscale using bicubic interpolation. Good general-purpose drizzle.<br><strong>Pixfrac drizzle:</strong> True Fruchter &amp; Hook drizzle with area-overlap accumulation. Each input pixel is shrunk by pixfrac before mapping to the output grid. Smaller pixfrac (0.5-0.7) recovers more sub-pixel detail but needs more frames for coverage.</p>
				</div>

				<div class="panel-section">
					<h4 class="panel-label">Alignment points <span class="info-icon" @click="showAlignmentPointsInfo = !showAlignmentPointsInfo">ⓘ</span></h4>
					<div class="field-grid">
						<label class="checkbox-option field-grid-full">
							<input type="checkbox" v-model="showApCheckerValue" />
							Show Alignment Points editor
						</label>
						<label class="field-label" for="ap-quality-input">AP quality threshold</label>
						<input id="ap-quality-input" type="number" min="0.1" max="0.9" step="0.05" v-model.number="minApQuality" class="number-input" />
					</div>
					<p v-if="showAlignmentPointsInfo" class="info-text"><strong>AP quality threshold:</strong> An alignment point whose match score falls below this is ignored for that frame, so one bad match cannot drag the de-warp. Default 0.3. Raising it to 0.5-0.6 only helps where a match genuinely scores low, such as a feature drifting outside the search window, and it cannot catch featureless patches, which score high against anything.<br><strong>Show Alignment Points editor:</strong> Pauses after the alignment points are chosen and draws them over the reference frame, so you can see where they landed before any frames are matched. AP size is measured automatically; the editor is also where you override it, since that is the one place you can see what the choice produces.</p>
				</div>

				<div v-if="targetType !== 'sun-moon'" class="panel-section">
					<h4 class="panel-label">Crop margin <span class="info-icon" @click="showCropMarginInfo = !showCropMarginInfo">ⓘ</span></h4>
					<div class="slider-row">
						<span class="slider-label">Margin</span>
						<input type="range" min="5" max="200" step="5" v-model="cropMarginPercent" />
						<span class="panel-value">{{ cropMarginPercent }}%</span>
					</div>
					<p v-if="showCropMarginInfo" class="info-text">Extra space around detected object. Increase for Saturn's rings, decrease for tighter crops.</p>
				</div>
			</template>

			<!-- Processing backend toggle - only meaningful when GPU is actually available -->
			<div v-if="useGPU && showAdvanced" class="panel-section">
				<h4 class="panel-label">Processing <span class="info-icon" @click="showProcessingBackendInfo = !showProcessingBackendInfo">ⓘ</span></h4>
				<div class="opt-group">
					<label class="opt-row">
						<input type="radio" v-model="processingBackend" value="gpu" />
						<span>GPU (fast)</span>
					</label>
					<label class="opt-row">
						<input type="radio" v-model="processingBackend" value="cpu" />
						<span>CPU (slow)</span>
					</label>
				</div>
				<p v-if="showProcessingBackendInfo" class="info-text">
					GPU is much faster and is the default. Only pick CPU if the GPU path produces bad results or crashes on your file. CPU processing can take many minutes even for short clips.
				</p>
			</div>

			<div v-if="!liteModeClient && showAdvanced" class="panel-section">
				<h4 class="panel-label">Color profile <span class="info-icon" @click="showColorPickerInfo = !showColorPickerInfo">ⓘ</span></h4>
				<label class="panel-check">
					<input type="checkbox" v-model="alwaysShowColorPickerValue" />
					Always show color profile picker
				</label>
				<p v-if="showColorPickerInfo" class="info-text">
					Raw files (SER, DNG, raw AVI) need debayering to become color. When the file states its Bayer pattern, Eise uses it and goes straight to stacking. When it doesn't, you get the picker anyway so you can choose the one with the right colors. Turn this on to always pick by hand, for example when a file declares the wrong pattern.
				</p>
			</div>

			<!-- Mobile optimizations: the three dials that trade stack quality for
			     memory/GPU headroom. Visible in lite mode too (that is where they
			     matter most), so this group is not behind the Advanced toggle on
			     mobile. -->
			<div v-if="showAdvanced || liteModeClient" class="panel-section">
				<h4 class="panel-label">Mobile optimizations <span class="info-icon" @click="showMobileOptInfo = !showMobileOptInfo">ⓘ</span></h4>
				<p v-if="showMobileOptInfo" class="info-text">
					These trade a little stack quality for memory and GPU headroom. Turn them on if stacking crashes, stalls, or runs out of memory on this device.<br>
					<strong>Limit frames:</strong> stacks only the first N frames of the file.<br>
					<strong>Low-res crop detection:</strong> runs the initial "where's the object" detection at half resolution. The final stack still uses your full-resolution frames, only the detection step is coarser. Helps against "GPU buffer would exceed device limit" errors on large photos. On by default on mobile, where per-buffer memory limits are tight.
				</p>

				<div class="check-stack">
					<label v-if="!showMemoryOptimization" class="panel-check">
						<input type="checkbox" v-model="enableMaxFrames" />
						Limit frames
						<input type="number" min="2" :max="liteModeClient ? 100 : 5000" step="1" v-model.number="selectedMaxFrames" class="number-input" :disabled="!enableMaxFrames" />
					</label>

					<label v-if="useGPU" class="panel-check">
						<input type="checkbox" v-model="lowResCropDetectValue" />
						Always use low-res analysis (faster, less memory)
					</label>
				</div>
			</div>
		</template>
	</div>

	<!-- Welcome content: only show when not processing -->
	<div class="content home-intro" v-if="!isProcessing">
		<h1 class="home-title">Welcome to Eise.app</h1>
		<p class="intro">Eise.app is a free browser-based planetary image stacker for astrophotography. Turn your video of Jupiter, Saturn, Mars, the Moon, or the Sun into a detailed image. Runs entirely in your browser or can be <NuxtLink to="/download/">downloaded</NuxtLink> for full offline use.</p>

		<div class="comparison-images">
			<figure class="comparison-figure">
				<img src="/jupiter-singleframe.png" alt="Single frame from video" width="150" height="150" />
				<figcaption>Single frame</figcaption>
			</figure>
			<span class="arrow" aria-hidden="true">
				<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12h13m0 0-5-5m5 5-5 5" /></svg>
			</span>
			<figure class="comparison-figure is-result">
				<img src="/jupiter-stacked.png" alt="Stacked and sharpened result" width="150" height="150" />
				<figcaption>Stacked + Sharpened</figcaption>
			</figure>
		</div>

		<p class="how-it-works-intro">After selecting your file(s), Eise.app quickly goes through all frames in your video and analyzes, crops, centers, and ranks them, then the best frames are stacked, to make your image sharper, and less noisy.
		This is called lucky imaging: the atmosphere is wobbly, so we only want to keep the good frames.
		After stacking, the post processor opens so you can sharpen the image or fix colors. All aligning and stacking algorithms are inspired on <NuxtLink to="/about/planetary-system-stacker-vs-eise/">Planetary System Stacker</NuxtLink>, created by Rolf Hempel.</p>
		<!-- Featured community stack. Falls back to hidden when the gallery API is unreachable. -->
		<NuxtLink v-if="featuredStack" to="/gallery/" class="gallery-pick">
			<span class="gallery-pick-thumb">
				<img :src="featuredStack.thumb_url" :alt="`${featuredStack.title || 'Planetary stack'} by ${featuredStack.name}, stacked with Eise.app`" loading="lazy" decoding="async" width="128" height="128" />
			</span>
			<span class="gallery-pick-body">
				<span class="gallery-pick-eyebrow">From the gallery</span>
				<span class="gallery-pick-title">{{ featuredStack.title || 'Untitled' }}</span>
				<span class="gallery-pick-by">by {{ featuredStack.name }}</span>
				<span class="gallery-pick-cta">See stacks from other astrophotographers
					<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12h13m0 0-5-5m5 5-5 5" /></svg>
				</span>
			</span>
		</NuxtLink>

		<!-- The batch route, told in the same three-step language as the hero
		     comparison above. Sits under the gallery pick because it is the
		     newest thing the app does, not part of the basic pitch. -->
		<section class="home-anim">
			<h2 class="home-h2">New: Full stack to animation pipeline</h2>
			<p>Drop in a whole evening of clips at once. Eise stacks each one, the post processor applies your adjustments to the entire set, and the export writes it out as a rotation video. One pass, no other software.</p>
			<AnimationPipeline />
			<p class="home-anim-link">
				<NuxtLink to="/about/help/#batch">More about the stack to animation pipeline
					<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12h13m0 0-5-5m5 5-5 5" /></svg>
				</NuxtLink>
			</p>
		</section>

		<h2 class="home-h2">File support (no PIPP needed!)</h2>
		<p>Eise supports a wide range of video files like SER, AVI, MP4, MOV and raw image formats. If you select a video, the frames will be stacked and the postprocessor opens. If you select multiple videos you can either start batch mode to have one stack per video, or you can combine all frames into one stack. In batch mode you can also export all separate frames as a video. Nice for a <NuxtLink to="/about/help/#batch">Jupiter rotation timelapse</NuxtLink>. Let me know if your file format does not work.</p>

		<dl class="spec-rows">
			<div class="spec-row">
				<dt>SER or AVI files</dt>
				<dd>For stacking + post processing. Multiple files open batch mode.</dd>
			</div>
			<div class="spec-row">
				<dt>Video files</dt>
				<dd>(MP4, MOV, etc.) for stacking + post processing.</dd>
			</div>
			<div class="spec-row">
				<dt>Camera RAW Image sequences <span class="opt-badge gilt">new</span></dt>
				<dd>(CR2, CR3, NEF, ARW, RAF, DNG) from a DSLR or mirrorless, no conversion needed.</dd>
			</div>
			<div class="spec-row">
				<dt>Image sequences (PNG, TIFF)</dt>
				<dd>Multiple images start a stack. A single image opens the <NuxtLink to="/post-processor/" :prefetch="false">post processor</NuxtLink>.</dd>
			</div>
		</dl>

		<h2 class="home-h2">Eise's post processor</h2>
		<p>Eise has its own <NuxtLink to="/post-processor/" :prefetch="false">post processor</NuxtLink> included and automatically opens after your stack is finished. There is however no need to go through the whole stacking pipeline to open Eise's postprocessor. You can also open images stacked with <NuxtLink to="/about/autostakkert-vs-eise/">AutoStakkert!</NuxtLink> if you have stacks lying around, or you prefer AutoStakkert! over Eise.</p>

		<h2 class="home-h2">Download Eise for offline use</h2>
		<p>Head over to the <NuxtLink to="/download/">Eise download page</NuxtLink> to get an offline version of Eise for OSX, Windows or Linux. For now these are free, but I'm considering making those paid.</p>

		<h2 class="home-h2">More information, bugs and feature requests?</h2>
		<p>Read more on the <NuxtLink to="/about/">About page</NuxtLink>, or head over to <a href="https://github.com/timing/eise.app" target="_blank">Eise.app on Github</a>. If you have feedback or you run into issues, <a href="https://github.com/timing/eise.app/issues" target="_blank" data-no-track @click="onLetMeKnowClick">Let me know!</a>. If you want to support this project, consider to <NuxtLink to="https://buymeacoffee.com/timing" target="_blank">buy me a coffee</NuxtLink>. <br/><br/>Happy stacking,<br/> Tijmen</p>

		<aside class="home-testimonial">
			<p class="home-testimonial-quote">"Very good app — it helped me massively improve my image of the Moon."</p>
			<p class="home-testimonial-cite">
				<span>— Santhiago, astrophotographer from Costa Rica</span>
				<NuxtLink to="/about/#testimonials">Read more testimonials &rarr;</NuxtLink>
			</p>
		</aside>
	</div>
</div>
</template>

<script setup>
import { fetchFile } from '@ffmpeg/ffmpeg';
import { computed, defineEmits, ref, onMounted, watch, inject } from 'vue';
import { useEventBus } from '@/composables/eventBus';
// useSerReader removed - now using useSerParser + useDebayerReader
import FileMetaCard from '@/components/FileMetaCard.vue';
import AnimationPipeline from '@/components/AnimationPipeline.vue';
import { useAviReader } from '@/composables/useAviReader';
import { useFFmpegReader } from '@/composables/useFFmpegReader';
import { useMediabunnyReader } from '@/composables/useMediabunnyReader';
import { useImageReader } from '@/composables/useImageReader';
import { useProcessingState } from '@/composables/useProcessingState';
import { useStackLogTelemetry } from '@/composables/useStackLogTelemetry';
import { useStackJobTelemetry } from '@/composables/useStackJobTelemetry';
import { useBatchProcessing } from '@/composables/useBatchProcessing';
import { reportError, UserError } from '@/composables/useSentryReporting';
import { FFmpegUnsupportedError } from '@/plugins/ffmpeg';
import { useFeedback } from '@/composables/useFeedback';
import { useTracking } from '@/composables/useTracking';
import {
	isRawFile,
	detectImageFormat,
	decodeHeicToBlob,
	useDirectImageLoad,
} from '@/composables/useDirectImageLoad';
import { getVariant } from '@/composables/useAbTest';
import { useLiteMemoryLimits } from '@/composables/useLiteMemoryLimits';
import { useDesktopSettings } from '@/composables/useDesktopSettings';

// Lite mode: auto-enabled on mobile OR when WebGPU unavailable
// Limitations: max 100 frames, no drizzle, 8-bit, limited UI
const liteMode = inject('liteMode', ref(false));

/// GPU vs CPU: use GPU when available (even in lite mode on mobile)
const useGPU = inject('useGPU', ref(false));
const webGPUStatus = inject('webGPUStatus', ref(null));
const refreshWebGpuStatus = inject('refreshWebGpuStatus', async () => webGPUStatus.value);
const detectedBrowser = inject('detectedBrowser', ref(''));
const isMobile = inject('isMobile', ref(false));
const liteModeClient = ref(false); // Only true after mount to avoid hydration mismatch

const { track } = useTracking();
const route = useRoute();
const { trackPostOpen, trackPostFailed } = useDirectImageLoad();
const advancedExpanded = ref(false);
const showAdvanced = computed(() => advancedExpanded.value);
function toggleAdvanced() {
	advancedExpanded.value = !advancedExpanded.value;
	try {
		localStorage.setItem('eise-advanced-expanded', advancedExpanded.value ? 'true' : 'false');
	} catch {}
}
const { detectPlatform, checkFileSize } = useLiteMemoryLimits();

const { openFeedback } = useFeedback();
const { $ffmpeg, $loadFFmpeg, $recycleFFmpeg } = useNuxtApp();
// Desktop shell facts, used to give FFmpeg failures the right advice: an old
// Electron build cannot run FFmpeg at all and the in-app updater cannot fix it.
const { isElectron, appVersion, hydrateDesktopSettings, isOutdatedDesktopShell } = useDesktopSettings();

async function openErrorFeedback(event) {
	const opened = await openFeedback({
		formTitle: 'Report an issue',
		messagePlaceholder: 'What were you trying to do when this error occurred?',
	});
	if (opened) {
		event.preventDefault();
	}
}

async function openCancelFeedback(event) {
	const opened = await openFeedback({
		formTitle: 'What went wrong?',
		messagePlaceholder: 'Why did you cancel? Was something not working or taking too long?',
	});
	if (opened) {
		event.preventDefault();
	}
}

async function onLetMeKnowClick(event) {
	// If Sentry feedback loads, open the modal in-place and cancel the link
	// navigation. If Sentry isn't available (dev, bots, init failure), the
	// href + target="_blank" fallback opens the GitHub issues page instead.
	// The link carries data-no-track so beacon.js skips its auto click_ext —
	// we only want to record navigations that actually reached GitHub.
	const opened = await openFeedback();
	if (opened) {
		event.preventDefault();
	} else if (typeof window !== 'undefined' && window.eise?.track) {
		window.eise.track('click_ext', { url: event.currentTarget.href });
	}
}

const enableMaxFrames = ref(false);
const selectedMaxFrames = ref(100);

const errorMessage = ref(null);
const errorIsUserFault = ref(false);
const errorAlternatives = ref([]); // [{ label, description, url?, external? }]
const mismatchedFileNames = ref(new Set());
const showCancelledMessage = ref(false);

// Info toggle state
const showCropMarginInfo = ref(false);
const showPreCropInfo = ref(false);
const showTargetInfo = ref(false);
const showFrameSelectionInfo = ref(false);
const showStackingModeInfo = ref(false);
const showAlignmentPointsInfo = ref(false);
const showContinuousInfo = ref(false);
const showProcessingBackendInfo = ref(false);
const showColorPickerInfo = ref(false);
const showMobileOptInfo = ref(false);

// Pull the shared processing state early: the watch() below references
// lowResCropDetectValue and hits a TDZ error if the destructure lives after.
// Only the reactive refs are pulled up here; the imperative helpers stay near
// their call sites for clarity.
const {
	setMinApQuality: setSharedMinApQuality,
	setShowApChecker: setSharedShowApChecker,
	setSurfaceMode: setSharedSurfaceMode,
	setApSpacingScale: setSharedApSpacingScale,
	setFrameBudget: setSharedFrameBudget,
	setPixfrac: setSharedPixfrac,
	getTrackingContext,
	setSelectedFileContext,
	sourceFile,
	setSourceFile,
	sourceColorProfile,
	setSourceColorProfile,
	lowResCropDetect: lowResCropDetectValue,
	setLowResCropDetect,
	alwaysShowColorPicker: alwaysShowColorPickerValue,
	setAlwaysShowColorPicker,
} = useProcessingState();

// User-selectable backend. Only takes effect when GPU is otherwise available;
// effectiveUseGpu below computes what actually gets used.
const processingBackend = ref('gpu');
const effectiveUseGpu = computed(() => useGPU.value && processingBackend.value !== 'cpu');

// Crop margin setting (percentage of detected object size to add as margin)
const cropMarginPercent = ref(10);

// Quality threshold mode: 'manual' for interactive selection, 'percentage' for automatic, 'continuous' for batch
const qualityMode = ref('manual');
const stackPercentage = ref(30);
const drizzleMode = ref('1.5x'); // kept for backward compat with saved settings migration
const minApQuality = ref(0.3); // Alignment point quality threshold (NCC score)
const showApCheckerValue = ref(false); // Pause on the AP grid before matching
// Alignment-point grid spacing multiplier. 1 = full density (current default).
// AP count scales with 1/scale², so this is the same kind of quality-for-
// headroom trade as maxFrames, aimed at the GPU rather than at memory.
const apSpacingScale = ref(1);
const drizzleMethod = ref('normal'); // 'normal', 'bicubic', or 'drizzle'
const pixfrac = ref(0.7); // Drizzle drop shrink factor (Fruchter & Hook)

// Target type: 'planet' or 'sun-moon' - affects cut-off frame detection
const targetType = ref('planet');
const surfaceMode = computed(() => targetType.value === 'sun-moon');

// Lite mode enforced settings (applies to mobile + no-GPU desktop)
const effectiveDrizzleScale = computed(() => liteMode.value ? 1.0 : (drizzleMethod.value === 'normal' ? 1.0 : 1.5));
const effectiveMaxFrames = computed(() => {
	// The control is a free-text number field, so it can legitimately be empty
	// or garbage mid-typing. Fall back to the default rather than handing NaN
	// or '' down the pipeline.
	const n = Number(selectedMaxFrames.value);
	const frames = Number.isFinite(n) && n >= 2 ? Math.round(n) : 100;
	// Lite mode caps at 100 but respects a lower value — the user can still
	// dial it down for extra headroom on very constrained devices.
	if (liteMode.value) return Math.min(100, frames);
	return enableMaxFrames.value ? frames : -1;
});
const effectiveCropMargin = computed(() => liteMode.value ? 15 : cropMarginPercent.value);
// Lite-mode floor, deliberately parked at 1 (no auto-reduction) until the NCC
// telemetry has had a week to describe the CURRENT regime. liteMode is on for
// every mobile visitor, so raising this floor changes the default for all of
// them at once and there is no mobile control group left to measure against —
// the watchdog kills we are trying to diagnose would likely vanish and we would
// never learn whether the diagnosis was right. Once stack_ncc_slow.at_floor has
// answered that, set LITE_AP_SPACING_FLOOR to 2 (about a quarter of the
// alignment points) and this becomes the deliberate fix. The checkbox below is
// already live either way, so users hitting crashes have a manual escape hatch.
const LITE_AP_SPACING_FLOOR = 1;
const effectiveApSpacingScale = computed(() =>
	liteMode.value
		? Math.max(LITE_AP_SPACING_FLOOR, apSpacingScale.value || 1)
		: (apSpacingScale.value || 1)
);
// No UI any more. Alignment-point density is set in pixels in the alignment-point
// editor, where the grid it produces is on screen next to it; a checkbox called
// "minimal alignment detail" asked a question nobody could answer by looking.
// The scale itself stays so persisted values from the old control still load,
// and so lite mode keeps a lever if it ever needs one.
const effectiveQualityMode = computed(() => {
	if (liteMode.value) return 'percentage';
	return qualityMode.value;
});
const effectiveStackPercentage = computed(() => liteMode.value ? 30 : stackPercentage.value);

// Memory optimized pre-crop for mobile videos
const enablePreCrop = ref(false);
const preCropAutoEnabled = ref(false); // Track if it was auto-enabled
// Load settings from localStorage
function loadSettings() {
	try {
		const saved = localStorage.getItem('eise-settings');
		if (saved) {
			const settings = JSON.parse(saved);
			if (settings.qualityMode) qualityMode.value = settings.qualityMode;
			if (settings.stackPercentage) stackPercentage.value = settings.stackPercentage;
			// Migrate old drizzleMode to drizzleMethod
			if (settings.drizzleMethod) {
				drizzleMethod.value = settings.drizzleMethod;
			} else if (settings.drizzleMode) {
				drizzleMethod.value = settings.drizzleMode === '1x' ? 'normal' : 'bicubic';
			}
			if (settings.cropMarginPercent) cropMarginPercent.value = settings.cropMarginPercent;
			if (settings.enableMaxFrames !== undefined) enableMaxFrames.value = settings.enableMaxFrames;
			// Older builds persisted this from a range input, so it can be a string.
			if (settings.selectedMaxFrames) selectedMaxFrames.value = Number(settings.selectedMaxFrames) || 100;
			if (settings.targetType) targetType.value = settings.targetType;
			if (settings.minApQuality !== undefined) minApQuality.value = settings.minApQuality;
			if (typeof settings.showApChecker === 'boolean') showApCheckerValue.value = settings.showApChecker;
			// Nothing sets this any more, but a value persisted by the old control
			// would otherwise keep thinning the grid forever with no UI to show
			// it, let alone undo it. Load it back to full density and let the
			// alignment-point editor be the only place density is decided.
			apSpacingScale.value = 1;
			if (settings.pixfrac !== undefined) pixfrac.value = settings.pixfrac;
			if (settings.drizzleMethod) drizzleMethod.value = settings.drizzleMethod;
			if (settings.processingBackend === 'gpu' || settings.processingBackend === 'cpu') {
				processingBackend.value = settings.processingBackend;
			}
			if (typeof settings.alwaysShowColorPicker === 'boolean') {
				setAlwaysShowColorPicker(settings.alwaysShowColorPicker);
			}
			if (typeof settings.lowResCropDetect === 'boolean') {
				setLowResCropDetect(settings.lowResCropDetect);
			}
		}
	} catch (e) {
		console.warn('Failed to load settings:', e);
	}
}

// Save settings to localStorage
function saveSettings() {
	try {
		const settings = {
			qualityMode: qualityMode.value,
			stackPercentage: stackPercentage.value,
			drizzleMethod: drizzleMethod.value,
			cropMarginPercent: cropMarginPercent.value,
			enableMaxFrames: enableMaxFrames.value,
			selectedMaxFrames: selectedMaxFrames.value,
			targetType: targetType.value,
			minApQuality: minApQuality.value,
			showApChecker: showApCheckerValue.value,
			apSpacingScale: apSpacingScale.value,
			pixfrac: pixfrac.value,
			processingBackend: processingBackend.value,
			lowResCropDetect: lowResCropDetectValue.value,
			alwaysShowColorPicker: alwaysShowColorPickerValue.value
		};
		localStorage.setItem('eise-settings', JSON.stringify(settings));
	} catch (e) {
		console.warn('Failed to save settings:', e);
	}
}

// Watch all settings and save on change
watch([qualityMode, stackPercentage, drizzleMethod, cropMarginPercent, enableMaxFrames, selectedMaxFrames, targetType, minApQuality, showApCheckerValue, apSpacingScale, pixfrac, processingBackend, lowResCropDetectValue, alwaysShowColorPickerValue], saveSettings);

onMounted(async () => {
	// Read the raw persisted setting BEFORE loadSettings runs, so we can tell
	// "user has never touched this" (apply the mobile default) from "user
	// explicitly toggled it" (respect their choice, don't fight them).
	let hadLowResSetting = false;
	try {
		const raw = localStorage.getItem('eise-settings');
		if (raw) {
			const parsed = JSON.parse(raw);
			hadLowResSetting = typeof parsed?.lowResCropDetect === 'boolean';
		}
	} catch {}

	loadSettings();
	hydrateDesktopSettings();
	try {
		advancedExpanded.value = localStorage.getItem('eise-advanced-expanded') === 'true';
	} catch {}
	liteModeClient.value = liteMode.value;

	// In lite mode, enable max frames with default of 100
	if (liteMode.value) {
		enableMaxFrames.value = true;
		selectedMaxFrames.value = 100;
	}

	// Mobile default: analyse at reduced resolution unless the user already
	// chose otherwise. Runs after loadSettings so a persisted `false` isn't
	// overwritten. isMobile is injected at layout level so it's authoritative
	// (matches the value the FFmpeg-fallback code uses, isMobileDevice below).
	//
	// This is now a SPEED default, not a correctness one. The analyze worker
	// picks its own downscale factor from the device's buffer limit, so a frame
	// that needs reducing gets reduced whether or not this is ticked; ticking it
	// only raises the floor to 2x. Left on for mobile because halving the
	// analysis still costs nothing that matters there and is markedly faster.
	if (!hadLowResSetting && isMobile.value) {
		setLowResCropDetect(true);
	}

	// /?sample=1 starts the demo stack straight away, so a link from elsewhere
	// (the help page) lands on a running stack instead of an empty file picker.
	if (route.query.sample !== undefined) {
		loadSample('link');
	}
});

// Featured community stack shown next to the welcome copy. The admin picks it
// in the gallery admin; the API falls back to the newest approved stack when
// nothing is featured. Best-effort: the block stays hidden when the gallery
// API is unreachable or has nothing to show.
//
// Fetched during `nuxt generate` rather than on mount, so the card ships in the
// static HTML. That makes it crawlable and, because the block is `v-if`, also
// removes the layout shift it used to cause by popping in after hydration.
// The try/catch keeps a gallery-api hiccup from failing the site build.
const { data: featuredStack } = await useAsyncData('featured-stack', async () => {
	try {
		const body = await $fetch('https://gallery.eise.app/featured');
		return body?.item || null;
	} catch {
		return null;
	}
});

const selectedFiles = ref([]);
const isProcessing = ref(false);
const fileInput = ref(null);

// True from the moment Stack is pressed until processFiles() returns or throws.
//
// `isProcessing` cannot do this job: nothing in the single-file path sets it.
// It is flipped by app.vue when the reader emits `debayer-processing-started`
// or `color-profile-selected`, and index.vue hides this component off the back
// of that. For an AVI those emits come after a 5MB header read, parser init
// and reader init -- about 12 seconds. Every click inside that window used to
// start another complete pipeline, with its own reader and its own GPU analyze
// worker, against the same file.
//
// It is not a cosmetic duplicate. processFiles() mints the stack_job_id, so
// the second call overwrites the first's and both pipelines report under one
// id; 65 debayer jobs in 14 days did this, finishing 16.9% of the time against
// 44.2% for single runs. One of them reset a D3D12 device
// (DXGI_ERROR_DEVICE_RESET) on a 1280x960 AVI, which is not a frame size that
// should trouble any GPU running it once.
//
// Cleared in a finally, so a run that fails early still leaves Stack live for
// a genuine retry.
const startPending = ref(false);

// Batch mode state
const isBatchMode = ref(false);
const showBatchChoice = ref(false);
const pendingBatchFiles = ref([]);

// Batch processing composable
const { addFiles: addBatchFiles, clearBatch, isActive: isBatchActive } = useBatchProcessing();

// Batch settings computed from current UI settings
const batchSettings = computed(() => ({
	stackPercentage: effectiveStackPercentage.value,
	drizzleScale: effectiveDrizzleScale.value,
	cropMarginPercent: effectiveCropMargin.value,
	surfaceMode: surfaceMode.value,
	manualThreshold: false, // Batch mode uses automatic threshold
	maxFrames: effectiveMaxFrames.value
}));

const emit = defineEmits(['postProcessing', 'processing-started']);

const startButtonText = computed(() => {
	// The gap between the click and the reader taking over is long enough on a
	// large file to read as a dead button, which is what invited the second
	// click in the first place. Say what is happening instead.
	if (startPending.value) return 'Starting...';
	if (selectedFiles.value.length === 1) {
		const file = selectedFiles.value[0];
		// DNGs go through the stacker (single-frame debayer + crop), not the post-processor.
		const isDng = file.name.toLowerCase().endsWith('.dng');
		if (file.type.startsWith('image/') && !isDng) {
			return 'Post process';
		}
	}
	return 'Stack';
});

// Show pre-crop option for video files that might need FFmpeg (not SER)
const showPreCropOption = computed(() => {
	if (selectedFiles.value.length !== 1) return false;
	const file = selectedFiles.value[0];
	if (file.name.toLowerCase().endsWith('.ser')) return false;
	// Show for any video file (including AVI that might need FFmpeg)
	return file.type.startsWith('video/') || file.name.toLowerCase().endsWith('.avi');
});

// Detect mobile device
const isMobileDevice = computed(() => {
	if (typeof navigator === 'undefined') return false;
	return /Android|iPhone|iPad|iPod/i.test(navigator.userAgent);
});

// Show memory optimization box only on mobile (hidden in lite mode - already constrained)
const showMemoryOptimization = computed(() => {
	if (liteMode.value) return false;
	if (!showPreCropOption.value) return false;
	return isMobileDevice.value;
});

// Auto-enable pre-crop for mobile devices OR lite mode (saves memory)
watch([selectedFiles, isMobileDevice, liteMode], () => {
	if (showPreCropOption.value && (isMobileDevice.value || liteMode.value)) {
		enablePreCrop.value = true;
		preCropAutoEnabled.value = true;
	} else {
		// Reset pre-crop when not needed
		if (preCropAutoEnabled.value) {
			enablePreCrop.value = false;
		}
		preCropAutoEnabled.value = false;
	}
}, { immediate: true });

const { addLog, emit: eventBusEmit, on, logs } = useEventBus();
const { markLogStart } = useStackLogTelemetry();
const { reportStackFailed, reportStackCancelled } = useStackJobTelemetry();

// Sync stacking settings to shared state for stacker to use
watch(minApQuality, (val) => setSharedMinApQuality(val), { immediate: true });
watch(showApCheckerValue, (val) => setSharedShowApChecker(val), { immediate: true });
// Sun/Moon vs planet. The stacker reads this from shared state rather than
// taking it as an argument: manual-threshold and continuous runs hand off
// through an event and back, and the value kept getting dropped on the way.
watch(surfaceMode, (val) => setSharedSurfaceMode(val), { immediate: true });
// Sync the EFFECTIVE value, so lite mode's floor reaches useStacker without the
// slider position lying about what will actually run.
watch(effectiveApSpacingScale, (val) => setSharedApSpacingScale(val), { immediate: true });
// The EFFECTIVE values, not the raw controls: lite mode caps maxFrames at 100
// regardless of what the number field says, and that cap is the number the
// memory analysis needs. liteMode (not liteModeClient) is the real flag;
// liteModeClient only exists to avoid a hydration mismatch in the template.
watch([effectiveMaxFrames, liteMode], ([frames, lite]) => setSharedFrameBudget(frames, lite), { immediate: true });
// Effective pixfrac: bicubic method uses 1.0, drizzle method uses user value
const effectivePixfrac = computed(() => drizzleMethod.value === 'drizzle' ? pixfrac.value : 1.0);
// Migrate old drizzleMode setting to new drizzleMethod
watch(effectivePixfrac, (val) => setSharedPixfrac(val), { immediate: true });

// Listen for upload errors to display them. Accepts either a plain string
// (renders as a bare message) or `{ message, alternatives }` — the object
// form promotes the error to the actionable card with clickable options
// (used e.g. for "photos too large" on mobile pointing at the desktop app).
on('upload-error', (payload) => {
	if (payload && typeof payload === 'object' && Array.isArray(payload.alternatives)) {
		showActionableError(payload.message, payload.alternatives);
	} else {
		errorMessage.value = typeof payload === 'string' ? payload : payload?.message || 'Unknown error';
	}
});

// Assembles this component's failure props and hands them to useStackJobTelemetry,
// which owns the one-shot guard, the beacon, the Sentry report and the
// heartbeat teardown. The guard used to be a `let` right here, which is why a
// reader give-up could report two or three times: app.vue's watchdog and
// app.vue's own bus handler could not see it.
//
// `error` is the real exception where one exists. Pass none for a known
// user-facing condition (an unsupported FFmpeg shell is a browser limitation,
// not a bug) and Sentry stays out of it.
function trackStackFailed(reason, extraProps, error) {
	const first = selectedFiles.value?.[0];
	const filename = first?.name ? String(first.name).slice(0, 200) : undefined;
	const reported = reportStackFailed(
		reason,
		{
			filename,
			file_count: selectedFiles.value?.length || 0,
			...(extraProps || {}),
		},
		error,
		{ component: 'FileUploader', filename, logs: logs.value },
	);
	// Tell app.vue the job is over so it clears stackInFlight and drops the
	// processing UI. ONLY when this call is the one that reported: the listener
	// below answers this same event and calls back in here, so emitting
	// unconditionally recurses until the stack blows. The guard that used to
	// stop that re-entry lives in useStackJobTelemetry now, and `reported` is how it
	// reads from here. Anything that lost the race arrived via this event in the
	// first place, so app.vue has already seen it.
	if (reported) eventBusEmit('stack-failed', { reason, component: extraProps?.failed_in });
	return reported;
}

// Fires when a reader gives up (e.g. "no valid frames") without throwing.
on('stack-failed', (info) => {
	const reason = info?.reason || 'unknown';
	const component = info?.component;
	// Readers rarely hand over the exception, and app.vue used to synthesize one
	// here before reporting to Sentry. Keep doing that so a reader giving up is
	// still visible there.
	const error = info?.error || new Error(`Stacking failed: ${reason}`);
	trackStackFailed(reason, component ? { failed_in: component } : null, error);
});


function onFileChanged(event){
	// Grab the FileList refs synchronously (the event object gets reused).
	const files = Array.from(event.target.files);
	// Yield the main thread so iOS can finish dismissing its file picker UI
	// before Vue's reactivity + re-render kicks in. Without this, the picker
	// stays visible for the full Vue update tick, feeling like a hang.
	requestAnimationFrame(() => onFilesSelected(files));
}

function onFilesSelected(files){
	clearError(); // Clear previous error state (message + user-fault flag + mismatch set)
	selectedFiles.value = files;
	// Record what was picked before any validation runs, so a rejection below
	// (or anywhere downstream, pre-stack_start) can report ext/size/count.
	setSelectedFileContext(files);
	// The first file is the one the cards during and after stacking name.
	setSourceFile(files[0] || null);
	// Picking files is the start of a new job, so let go of a finished batch
	// from earlier in the session. The picker is hidden while a batch is
	// active, so this can only ever drop a completed one — and those hold a
	// blob and a float32 buffer per file, which is a lot to keep around.
	if (!isBatchMode.value) clearBatch();
	eventBusEmit('stop-loading');

	// Categorize files. Camera RAW is extension-detected because browsers report
	// inconsistent MIME types for it (image/x-adobe-dng, image/tiff, image/x-fuji-raf,
	// or empty), and it routes through LibRaw rather than the RGBA image reader.
	// Several RAW types DO carry an image/* MIME, so imageFiles must exclude them
	// explicitly or a .cr2 would be handed to createImageBitmap.
	const rawFiles = files.filter(isRawFile);
	const videoFiles = files.filter(f => f.type.startsWith('video/') || f.name.toLowerCase().endsWith('.ser') || f.name.toLowerCase().endsWith('.avi'));
	const imageFiles = files.filter(f => f.type.startsWith('image/') && !isRawFile(f));
	const serFiles = files.filter(f => f.name.toLowerCase().endsWith('.ser'));
	const aviFiles = files.filter(f => f.name.toLowerCase().endsWith('.avi'));
	const batchableFiles = [...serFiles, ...aviFiles];
	const nonSerVideos = videoFiles.filter(f => !f.name.toLowerCase().endsWith('.ser') && !f.name.toLowerCase().endsWith('.avi'));

	// Validate file combinations upfront
	// These two use alert() + clearSelection() rather than the upload-error bus,
	// so they need their own emit to reach the file_rejected hook in app.vue.
	// `file-rejected` is analytics-only and paints no banner — emitting
	// upload-error here would stack a red banner on top of the alert.
	if (batchableFiles.length > 0 && nonSerVideos.length > 0) {
		eventBusEmit('file-rejected', { source: 'bad_combination', message: 'SER/AVI mixed with other video files' });
		alert('Please select either SER/AVI files or other video files, not both.');
		clearSelection();
		return;
	}

	if (nonSerVideos.length > 1) {
		eventBusEmit('file-rejected', { source: 'bad_combination', message: 'Multiple non-SER/AVI video files selected' });
		alert('Please select only one video file (multiple SER/AVI files are supported for batch processing).');
		clearSelection();
		return;
	}

	if (videoFiles.length >= 1 && imageFiles.length > 0) {
		alert('Please select either video files or image files, not both.');
		clearSelection();
		return;
	}

	if (rawFiles.length > 0 && (videoFiles.length > 0 || imageFiles.length > 0)) {
		eventBusEmit('file-rejected', { source: 'bad_combination', message: 'RAW files mixed with other file types' });
		alert('Please select either RAW camera files or other file types, not both.');
		clearSelection();
		return;
	}

	// Immediately show batch choice dialog if multiple SER/AVI files selected
	if (batchableFiles.length > 1) {
		pendingBatchFiles.value = batchableFiles;
		showBatchChoice.value = true;
	}
}

// Pre-crop detection: sample frames and find planet bounds
async function detectPreCropRegion(filename) {
	addLog('Sampling frames to detect crop region...');
	eventBusEmit('set-caption', 'Detecting crop region...');

	// Get video info from FFmpeg output
	let videoWidth = 0;
	let videoHeight = 0;
	let duration = 0;

	// Probe video by running FFmpeg briefly
	$ffmpeg.setLogger(({ type, message }) => {
		if (typeof message !== 'string') return;
		// Parse resolution: "Stream #0:0: Video: h264, 1920x1080"
		const resMatch = message.match(/(\d{3,4})x(\d{3,4})/);
		if (resMatch && !videoWidth) {
			videoWidth = parseInt(resMatch[1], 10);
			videoHeight = parseInt(resMatch[2], 10);
		}
		// Parse duration: "Duration: 00:01:30.50"
		const durMatch = message.match(/Duration:\s*(\d+):(\d+):(\d+\.?\d*)/);
		if (durMatch) {
			duration = parseInt(durMatch[1]) * 3600 + parseInt(durMatch[2]) * 60 + parseFloat(durMatch[3]);
		}
	});

	// Run brief probe
	try {
		await $ffmpeg.run('-i', filename, '-f', 'null', '-t', '0.001', '-');
	} catch (e) {
		// FFmpeg exits with error for -f null, that's fine
	}

	addLog(`Video: ${videoWidth}x${videoHeight}, duration: ${duration.toFixed(1)}s`);

	if (!videoWidth || !videoHeight) {
		addLog('Could not detect video dimensions, skipping pre-crop');
		return null;
	}

	// Sample 10 frames spread across the video, extracting ONE AT A TIME to minimize memory
	const sampleCount = 10;
	const allBounds = [];

	// Calculate time positions for each sample (skip first/last 10% of video)
	const startTime = duration * 0.1;
	const endTime = duration * 0.9;
	const timeStep = (endTime - startTime) / (sampleCount - 1);

	eventBusEmit('update-loading', { progress: 10, current: 0, total: sampleCount });

	// Suppress FFmpeg info output during sampling
	$ffmpeg.setLogger(() => {});

	// Extract and process one frame at a time to minimize peak memory
	for (let i = 0; i < sampleCount; i++) {
		const seekTime = startTime + (i * timeStep);
		const sampleFile = 'sample.png';

		eventBusEmit('set-caption', `Sampling frame ${i + 1}/${sampleCount}...`);
		eventBusEmit('update-loading', { progress: 10 + ((i + 1) / sampleCount) * 40, current: i + 1, total: sampleCount });

		try {
			// Extract single frame at this time position
			await $ffmpeg.run(
				'-ss', seekTime.toFixed(2),
				'-i', filename,
				'-vframes', '1',
				'-y',  // Overwrite previous sample
				sampleFile
			);

			const pngData = $ffmpeg.FS('readFile', sampleFile);
			$ffmpeg.FS('unlink', sampleFile);

			// Decode PNG and detect bounds using canvas
			const blob = new Blob([pngData], { type: 'image/png' });
			const bitmap = await createImageBitmap(blob);

			// Create canvas to get pixel data
			const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
			const ctx = canvas.getContext('2d');
			ctx.drawImage(bitmap, 0, 0);
			const imageData = ctx.getImageData(0, 0, bitmap.width, bitmap.height);

			// Simple bright object detection
			const bounds = detectBrightObjectBounds(imageData.data, bitmap.width, bitmap.height);
			if (bounds) {
				allBounds.push(bounds);
				addLog(`Sample ${i + 1}: planet at (${bounds.x}, ${bounds.y}) size ${bounds.width}x${bounds.height}`);
			}
		} catch (e) {
			addLog(`Sample ${i + 1} extraction failed: ${e.message}`);
		}
	}

	if (allBounds.length === 0) {
		addLog('No planet detected in samples, skipping pre-crop');
		return null;
	}

	// Calculate encompassing region with margin
	const minX = Math.min(...allBounds.map(b => b.x));
	const minY = Math.min(...allBounds.map(b => b.y));
	const maxX = Math.max(...allBounds.map(b => b.x + b.width));
	const maxY = Math.max(...allBounds.map(b => b.y + b.height));

	const regionWidth = maxX - minX;
	const regionHeight = maxY - minY;
	const margin = Math.max(regionWidth, regionHeight) * (cropMarginPercent.value / 100);

	// Calculate crop with margin, ensuring it stays within bounds and is even (for video codecs)
	let cropX = Math.max(0, Math.floor(minX - margin));
	let cropY = Math.max(0, Math.floor(minY - margin));
	let cropW = Math.min(videoWidth - cropX, Math.ceil(regionWidth + margin * 2));
	let cropH = Math.min(videoHeight - cropY, Math.ceil(regionHeight + margin * 2));

	// Make dimensions even for video codec compatibility
	cropW = Math.floor(cropW / 2) * 2;
	cropH = Math.floor(cropH / 2) * 2;

	addLog(`Pre-crop region: ${cropW}x${cropH} at (${cropX}, ${cropY})`);
	addLog(`Memory reduction: ${((1 - (cropW * cropH) / (videoWidth * videoHeight)) * 100).toFixed(0)}%`);

	return { x: cropX, y: cropY, width: cropW, height: cropH };
}

// Simple bright object detection for pre-crop sampling
function detectBrightObjectBounds(pixels, width, height) {
	// Convert to grayscale and find threshold
	const gray = new Uint8Array(width * height);
	let maxVal = 0;

	for (let i = 0; i < width * height; i++) {
		const r = pixels[i * 4];
		const g = pixels[i * 4 + 1];
		const b = pixels[i * 4 + 2];
		gray[i] = Math.round(0.299 * r + 0.587 * g + 0.114 * b);
		if (gray[i] > maxVal) maxVal = gray[i];
	}

	// Threshold at 30% of max brightness
	const threshold = maxVal * 0.3;

	let minX = width, minY = height, maxX = 0, maxY = 0;
	let found = false;

	for (let y = 0; y < height; y++) {
		for (let x = 0; x < width; x++) {
			if (gray[y * width + x] > threshold) {
				found = true;
				if (x < minX) minX = x;
				if (x > maxX) maxX = x;
				if (y < minY) minY = y;
				if (y > maxY) maxY = y;
			}
		}
	}

	if (!found || maxX <= minX || maxY <= minY) return null;

	return {
		x: minX,
		y: minY,
		width: maxX - minX,
		height: maxY - minY
	};
}

// Sample file — served from public/samples/. See public/samples/README.md.
const SAMPLE_URL = '/samples/jupiter-sample.avi';
const SAMPLE_NAME = 'jupiter-sample.avi';
const SAMPLE_MIME = 'video/x-msvideo';
const loadingSample = ref(false);

async function loadSample(source = 'homepage') {
	if (loadingSample.value) return;

	// Fire analytics on click (before fetch) so intent is captured even if the
	// sample download fails.
	track('try_sample', { source: typeof source === 'string' ? source : 'homepage' });

	// Force sensible defaults for the demo: Planet target, no frame limit.
	// Everything else is left as the user configured it.
	targetType.value = 'planet';
	enableMaxFrames.value = false;

	loadingSample.value = true;
	errorMessage.value = null;
	try {
		const res = await fetch(SAMPLE_URL);
		if (!res.ok) throw new Error(`Sample not available (HTTP ${res.status})`);
		const blob = await res.blob();
		const file = new File([blob], SAMPLE_NAME, { type: SAMPLE_MIME });
		selectedFiles.value = [file];
		await startProcessing();
	} catch (err) {
		errorMessage.value = `Could not load sample: ${err.message}`;
	} finally {
		loadingSample.value = false;
	}
}

async function startProcessing() {
	if (selectedFiles.value.length === 0) return;
	if (startPending.value) return;
	startPending.value = true;
	clearError();

	if (liteMode.value) {
		addLog('Lite Mode: max 100 frames, best 30%, 1x stacking, CPU processing');
	}

	try {
		await processFiles(selectedFiles.value);
	} catch (error) {
		console.error('Processing error:', error);
		// Reports to analytics AND Sentry; both used to be fired separately here.
		trackStackFailed(error?.message, { failed_in: 'processFiles' }, error);
		const errorMsg = error.message || 'An error occurred during processing';
		isProcessing.value = false;
		eventBusEmit('stop-loading');

		// GPU failures used to surface as raw worker text with no recovery path.
		// Route them to the actionable card so users have a real next step
		// instead of a wall of red text.
		const card = await gpuFailureCard(errorMsg);
		if (card) {
			showActionableError(card.message, card.alternatives);
			return;
		}

		// Everything else: show the raw error message.
		setErrorFromException(error, errorMsg);
		eventBusEmit('show-error');
	} finally {
		startPending.value = false;
	}
}

function cancelProcessing() {
	// The beacon carries last_step + ms_since_start, so we can tell "user clicked
	// cancel at 2s" (mis-click) from "cancelled at 3min while stuck at
	// mediabunny_pass2_stacking" (fed up with a slow reader), plus logs_tail for
	// the pre-cancel context.
	reportStackCancelled('user_click');
	isProcessing.value = false;
	startPending.value = false;
	selectedFiles.value = [];
	if (fileInput.value) {
		fileInput.value.value = '';
	}
	eventBusEmit('stop-loading');
	eventBusEmit('cancel-processing');
	showCancelledMessage.value = true;
}

function reloadPage() {
	window.location.reload();
}

function clearSelection() {
	selectedFiles.value = [];
	setSourceFile(null);
	if (fileInput.value) {
		fileInput.value.value = '';
	}
	clearError();
	// Backing out of a selection releases the start guard, whatever the attempt
	// it belonged to is still doing. Without this, an attempt that never
	// returns from processFiles would leave Stack disabled for the rest of the
	// visit with no way back short of a reload.
	startPending.value = false;
	// Also clear batch mode
	isBatchMode.value = false;
	showBatchChoice.value = false;
	pendingBatchFiles.value = [];
}

function clearError() {
	errorMessage.value = null;
	errorIsUserFault.value = false;
	errorAlternatives.value = [];
	mismatchedFileNames.value = new Set();
}

// Show an error that the user can act on without reloading (e.g. the browser
// can't run FFmpeg). `alternatives` become clickable options in the error card.
//
// Every alternatives list in the app arrives here, including the ones readers
// send over the bus as `upload-error` objects, which makes this the one place
// that can drop "Download the Eise desktop app" for people already running it.
// Eight call sites offered it unguarded, and desktop users were hitting at
// least two of them (the Pass 2 decoder stall and the GPU buffer ceiling).
// Telling someone to install what they are running is useless advice, and it
// reads as an app that does not know where it is running.
//
// `keepInDesktop` marks the one /download/ link that IS right inside the
// shell: updating an install too old to decode a file, which the in-app
// updater cannot fix because it only swaps the web bundle.
function showActionableError(message, alternatives) {
	errorMessage.value = message;
	errorIsUserFault.value = true; // suppress the "let me know" feedback prompt + reload button
	errorAlternatives.value = (alternatives || []).filter(
		(alt) => !(isElectron.value && alt?.url === '/download/' && !alt?.keepInDesktop)
	);
	eventBusEmit('stop-loading');
	eventBusEmit('show-error');
}

// Headline for the card above. Inside the desktop app "your browser" is simply
// untrue, and on an outdated shell the honest statement is that this copy of
// the app is too old — that is the fact the user needs to act on.
function ffmpegUnsupportedMessage({ context = 'video' } = {}) {
	const what = context === 'image' ? 'image converter' : 'video decoder';
	if (isElectron.value) {
		return isOutdatedDesktopShell()
			? `This version of the Eise desktop app can't run the ${what} needed for this file. Newer versions can:`
			: `Eise can't run the ${what} needed for this file. It's missing a feature (SharedArrayBuffer) that FFmpeg needs. You have a few options:`;
	}
	return `Your browser can't run the ${what} needed for this file. It's missing a feature (SharedArrayBuffer) that FFmpeg needs. You have a few options:`;
}

function ffmpegUnsupportedAlternatives({ context = 'video' } = {}) {
	const fileHint = context === 'image'
		? {
			label: 'Convert the image first',
			description: 'Save as PNG, JPEG or TIFF (any format your browser opens natively) and try again.'
		}
		: {
			label: 'Use a file format that runs in your browser',
			description: 'SER and AVI files from capture software (SharpCap, FireCapture, etc.) work directly, no FFmpeg needed.'
		};
	// Inside the desktop app, the browser-oriented advice below is wrong in both
	// directions: it tells people to download the app they are already running,
	// and it omits the one thing that would actually fix them.
	//
	// Builds before FFMPEG_FIX_VERSION shipped a shell where SharedArrayBuffer
	// was undefined, so FFmpeg could never load. The in-app updater only swaps
	// the web bundle, never the shell, so those installs stay broken however
	// current their UI is and a new installer is the only cure.
	if (isElectron.value) {
		if (isOutdatedDesktopShell()) {
			return [
				{
					label: 'Update the desktop app',
					description: `This copy of Eise is too old to decode this file${appVersion.value ? ` (version ${appVersion.value})` : ''}. Updating inside the app only refreshes the interface, so download the latest version to fix it.`,
					url: '/download/',
					keepInDesktop: true
				},
				fileHint,
			];
		}
		// Current shell, yet the capability is still missing. An update would not
		// help and claiming otherwise would send the user in a circle.
		return [
			fileHint,
			{
				label: 'Let me know about this',
				description: 'This build should be able to decode this file, so something unexpected is going on. A quick report helps fix it.'
			}
		];
	}
	return [
		fileHint,
		{
			label: 'Download the Eise desktop app',
			description: 'The Mac, Windows and Linux builds ship their own decoder and handle any format.',
			url: '/download/'
		},
		{
			label: 'Open eise.app in Chrome or Firefox on a laptop',
			description: 'Most desktop browsers support the feature this file needs.'
		}
	];
}

// Recovery steps for a GPU that worked and then went away: device lost during
// stacking, or an adapter that can no longer be obtained. Both mean the same
// thing to the user, so both get the same three ways out.
function gpuLostAlternatives() {
	return [
		{
			label: 'Reload the page and try again',
			description: 'Fresh page, fresh WebGPU device. This is the surest fix once the driver is in a bad state.',
			url: '/'
		},
		{
			label: 'Give the GPU less to do',
			description: 'Close other GPU-heavy tabs, then stack fewer frames or turn off drizzle. Very large sensors at full resolution are what usually pushes the driver over the edge.'
		},
		{
			label: 'Download the Eise desktop app',
			description: 'The Mac, Windows and Linux builds use a dedicated GPU context that survives what browsers cannot.',
			url: '/download/'
		}
	];
}

// Turn a thrown processing error into an actionable GPU card, or null when it
// is not a GPU failure and the caller should show the raw message.
//
// Two shapes reach here. The worker can report the device was lost mid-run, or
// it can fail to init at all because requestAdapter() now returns null. The
// second one used to surface raw ("Could not initialize GPU worker: GPU
// init-error: No WebGPU adapter found"), which reads like the user never had a
// GPU even when they had just stacked 90 seconds of frames on it. Re-probing
// tells the two apart, and also updates the pre-flight guard so the next
// attempt stops at the door instead of running the whole pipeline again.
async function gpuFailureCard(errorMsg) {
	if (/GPU device (was|is) lost/i.test(errorMsg)) {
		// Re-probe here too, not just on the init-failure branch below. This is
		// the commoner shape of the two -- 131 of 218 device_lost events in 14
		// days say "lost during operation" -- and it used to return without
		// touching the guard, so effectiveUseGpu stayed true on a machine whose
		// GPU had just gone. Pressing Stack again then paid for a full header
		// read, parser init and reader init before dying 10s deep in
		// initGpuWorker. That is exactly what happened to the two retries that
		// followed a D3D12 reset on 2027-01-01.
		await refreshWebGpuStatus();
		return {
			message: "The browser's GPU dropped out mid-processing. This can happen on machines with limited GPU memory or when the driver crashes under pressure. Auto-recovery was attempted but didn't stick.",
			alternatives: gpuLostAlternatives()
		};
	}

	if (!/No WebGPU adapter found|Could not initialize GPU worker|WebGPU (stacking )?not available/i.test(errorMsg)) {
		return null;
	}

	await refreshWebGpuStatus();
	return gpuRequiredError();
}

// Build the "GPU is required and unavailable" error. Branches on WHY the GPU
// is unavailable so the user gets steps that actually apply:
//   - user picked CPU manually → plain nudge to flip the visible toggle
//   - browser has WebGPU but no adapter (Chrome with hw-accel off, blocked
//     driver, remote desktop) → tell them to enable hardware acceleration
//   - browser has no WebGPU at all (Safari, Firefox stable) → point at a
//     browser that does, or the desktop app
// Deliberately does NOT name the file type — every format Eise handles can be
// stacked on the GPU; the problem is the GPU, not the file.
function gpuRequiredError() {
	// User has a working GPU but toggled CPU in the advanced settings.
	// The Processing toggle is visible in that case, so just point at it.
	if (useGPU.value && !effectiveUseGpu.value) {
		return {
			message: 'Stacking needs GPU processing. Switch Processing back to GPU in the settings above and try again.',
		};
	}

	const status = webGPUStatus.value;

	// The adapter worked earlier this session and is gone now. Hardware
	// acceleration is clearly not switched off, so sending them to browser
	// settings would waste their time. What actually recovers a crashed GPU
	// process is a fresh page, or a smaller job that does not crash it again.
	if (status === 'lost') {
		return {
			message: 'The browser lost access to the GPU. It was working a moment ago, so the graphics driver or the browser GPU process most likely crashed under the load.',
			alternatives: gpuLostAlternatives()
		};
	}

	const browser = detectedBrowser.value || '';
	const isEdge = /Edge/i.test(browser);
	const isChrome = /Chrome/i.test(browser) && !isEdge;
	const isFirefox = /Firefox/i.test(browser);
	const isSafari = /Safari/i.test(browser) && !isChrome && !isEdge && !isFirefox;
	const isChromium = isChrome || isEdge;

	const alternatives = [];

	if (status === 'unsupported') {
		if (isSafari) {
			alternatives.push({
				label: 'Use Chrome, Edge or Firefox',
				description: 'Safari does not support WebGPU yet. The other major desktop browsers do.'
			});
		} else if (isFirefox) {
			alternatives.push({
				label: 'Enable WebGPU in Firefox',
				description: 'Visit about:config, set dom.webgpu.enabled to true, and restart Firefox. Or use Chrome or Edge, which support it out of the box.'
			});
		} else {
			alternatives.push({
				label: 'Use a browser that supports WebGPU',
				description: 'Chrome or Edge (version 113 or newer) work best.'
			});
		}
	} else {
		// no_adapter / error: WebGPU is exposed but the browser could not get a
		// usable adapter. Overwhelmingly caused by hardware acceleration being
		// disabled, a driver on Chrome's WebGPU blocklist, or a remote/VM session.
		if (isChromium) {
			const settingsUrl = isEdge ? 'edge://settings/system' : 'chrome://settings/system';
			alternatives.push({
				label: 'Enable hardware acceleration in your browser',
				description: `Open ${settingsUrl}, turn on "Use hardware acceleration when available", and restart the browser. Remote desktop sessions and some older GPUs can also block WebGPU.`
			});
		} else {
			alternatives.push({
				label: 'Enable hardware acceleration in your browser',
				description: 'Look for a hardware acceleration toggle in your browser\'s system or performance settings, enable it, and restart the browser.'
			});
		}
	}

	alternatives.push({
		label: 'Download the Eise desktop app',
		description: 'The Mac, Windows and Linux builds enable GPU out of the box, even when the browser doesn\'t.',
		url: '/download/'
	});

	return {
		message: "Your browser can't access the GPU, which stacking needs.",
		alternatives
	};
}

function setErrorFromException(error, fallbackMessage) {
	errorMessage.value = error?.message || fallbackMessage;
	errorIsUserFault.value = error instanceof UserError;
	const names = error?.details?.mismatchedFileNames;
	mismatchedFileNames.value = new Set(Array.isArray(names) ? names : []);
}

function removeSelectedFile(index) {
	const removed = selectedFiles.value[index];
	if (!removed) return;
	selectedFiles.value = selectedFiles.value.filter((_, i) => i !== index);
	if (mismatchedFileNames.value.has(removed.name)) {
		const next = new Set(mismatchedFileNames.value);
		next.delete(removed.name);
		mismatchedFileNames.value = next;
	}
	// If the user cleared the mismatched files, hide the error so they can retry.
	if (errorIsUserFault.value && mismatchedFileNames.value.size === 0) {
		clearError();
	}
	if (selectedFiles.value.length === 0) {
		clearSelection();
	}
}

// Batch mode handlers
function processBatchMode() {
	showBatchChoice.value = false;
	isBatchMode.value = true;
	// The queue is module-level state that outlives this component, so a batch
	// from earlier in the session is still in it. addFiles appends, so without
	// this the new files land underneath the finished ones.
	clearBatch();
	// Add files to batch queue
	addBatchFiles(pendingBatchFiles.value);
	pendingBatchFiles.value = [];
	// Clear the main file selection since batch panel handles it
	selectedFiles.value = [];
}

async function processCombinedMode() {
	showBatchChoice.value = false;
	pendingBatchFiles.value = [];
	// Continue with existing multi-SER combined processing (skip batch dialog)
	if (selectedFiles.value.length === 0) return;
	if (startPending.value) return;
	startPending.value = true;
	clearError();

	try {
		await processFiles(selectedFiles.value, { skipBatchChoice: true });
	} catch (error) {
		console.error('Processing error:', error);
		// Reports to analytics AND Sentry; both used to be fired separately here.
		trackStackFailed(error?.message, { failed_in: 'processFiles' }, error);
		const errorMsg = error.message || 'An error occurred during processing';
		isProcessing.value = false;
		eventBusEmit('stop-loading');

		const card = await gpuFailureCard(errorMsg);
		if (card) {
			showActionableError(card.message, card.alternatives);
			return;
		}

		setErrorFromException(error, errorMsg);
		eventBusEmit('show-error');
	} finally {
		startPending.value = false;
	}
}

function cancelBatchChoice() {
	// Clear file selection so user can start fresh
	clearSelection();
}

function handleBatchStart() {
	isProcessing.value = true;
	emit('processing-started');
}

function handleBatchClear() {
	isBatchMode.value = false;
	clearBatch();
}

// Unsupported RAW camera formats
async function processFiles(files, options = {}) {
	const { skipBatchChoice = false } = options;
	const { startNewStackJob, setTrackingContext, setStackingMode, mergeStackSettings } = useProcessingState();

	setStackingMode(qualityMode.value === 'continuous' ? 'continuous' : 'single');

	const rawFiles = files.filter(isRawFile);
	// Case-insensitive on purpose: onFilesSelected lower-cases before deciding
	// a selection is batchable, so a capital .AVI that passed the batch dialog
	// has to be recognised here too or the selection reaches no reader at all.
	const videoFiles = files.filter(file => file.type.startsWith('video/') || /\.(ser|avi)$/i.test(file.name));
	// Exclude camera RAW from the RGBA image reader; it takes the LibRaw path below.
	const imageFiles = files.filter(file => file.type.startsWith('image/') && !isRawFile(file));

	// Set the input filename AND mint a fresh stack_job_id — this is the entry
	// point for a genuine new stack attempt (each retry = new job). Post-
	// processor Prev/Next navigation only calls setInputFilename (no new id).
	const primaryFile = videoFiles[0] || rawFiles[0] || imageFiles[0];
	if (primaryFile) {
		startNewStackJob(primaryFile.name);
		// What the user asked for, recorded separately from what ran.
		// recordStackOutcome() stores drizzle_scale/pixfrac as the pipeline
		// executed them, and lite mode pins the scale to 1.0 regardless of this
		// setting — so a phone that chose pixfrac drizzle was being written down
		// as plain 1x, in the exported PNG and the gallery row alike. Must come
		// after startNewStackJob, which clears stackSettings for the new job.
		mergeStackSettings({
			drizzle_requested: drizzleMethod.value,
			pixfrac_requested: drizzleMethod.value === 'drizzle' ? pixfrac.value : 1,
			lite_mode: !!liteMode.value,
		});
		// The sample clip skips onFilesSelected, so set the card's file here too.
		setSourceFile(primaryFile);
		// Only the debayer lane has a Bayer pattern to report, and it only
		// knows it after reading the header — useDebayerReader.init fills it
		// in. Every other reader hands us RGB frames, so say so right away
		// rather than flashing a badge that changes a second later.
		const debayerLane = rawFiles.length > 0 || videoFiles.some(f => /\.(ser|avi)$/i.test(f.name));
		setSourceColorProfile(debayerLane ? null : 'RGB');
		// Pin the log-shipping cursor to THIS moment so the first stack_ping
		// includes "File: X" and all downstream pre-processing-started logs.
		// Must run before addLog below and before any reader logs — logs.value
		// carries over from previous stacks and startStackPing would otherwise
		// mark the filename as already-shipped.
		markLogStart();
		addLog(`File: ${primaryFile.name}`);
	}

	// Camera RAW (DNG, CR2, CR3, NEF, ARW, ORF, RW2, RAF, ...) — decoded by
	// LibRaw. One frame per file, so multi-file selection always means combined
	// stacking (no batch dialog like SER: stacking each single-frame RAW on its
	// own is never useful).
	//
	// The sensor layout decides the lane. Bayer keeps the full 14 bits and goes
	// through our GPU demosaic; X-Trans and already-demosaiced files have no
	// Bayer grid our shaders can read, so LibRaw demosaics those itself and they
	// join the ordinary image pipeline at 8-bit.
	if (rawFiles.length > 0) {
		if (!effectiveUseGpu.value) {
			eventBusEmit('upload-error', gpuRequiredError());
			eventBusEmit('show-error');
			isProcessing.value = false;
			return;
		}

		const allDng = rawFiles.every(f => f.name.toLowerCase().endsWith('.dng'));
		const rawKind = allDng ? 'dng' : 'raw';  // keep the existing dng series intact
		addLog(`Processing ${rawFiles.length} RAW file${rawFiles.length > 1 ? 's' : ''}`);

		const { probeRawFile } = await import('@/composables/useLibRawParser');
		const probe = await probeRawFile(rawFiles[0]);
		addLog(`${probe.make} ${probe.model}: ${probe.cfaKind} sensor, ${probe.width}×${probe.height}`);

		// Everything that is not a plain 2x2 Bayer (or mono) grid goes to LibRaw's
		// own demosaic: X-Trans, already-demosaiced files, four-colour CFAs.
		if (probe.cfaKind !== 'bayer' && probe.cfaKind !== 'mono') {
			// RGB lane. LibRaw demosaics, we stack the result as images.
			setTrackingContext({ file_type: rawKind, reader: 'libraw_rgb', gpu_enabled: effectiveUseGpu.value });
			const { decodeRawToPngFile } = await import('@/composables/useLibRawRgb');

			if (rawFiles.length === 1) {
				// A lone RAW is a post-processor open, not a stack — same
				// hand-off (and same post_open telemetry) as a single TIFF.
				// Deliberately no processing-started: that would fire a
				// stack_start for a job that never stacks anything.
				eventBusEmit('start-loading', 'Decoding RAW file...');
				const decoded = await decodeRawToPngFile(rawFiles[0]);
				eventBusEmit('stop-loading');
				trackPostOpen(rawFiles[0]);
				emit('postProcessing', decoded);
				return;
			}

			// Multiple files: this is a real stack. Announce it before the decode
			// loop so the page swaps the file picker for the progress card —
			// without this the uploader stays on screen underneath, which is the
			// two-card mess. The decode is part of the job, so it belongs inside
			// the stack_start/ping window this emit opens.
			emit('processing-started');

			const decoded = [];
			for (let i = 0; i < rawFiles.length; i++) {
				eventBusEmit('set-caption', `Decoding RAW ${i + 1}/${rawFiles.length}...`);
				decoded.push(await decodeRawToPngFile(rawFiles[i]));
			}

			const { useImageReader } = await import('@/composables/useImageReader');
			const { readImageFiles } = useImageReader();
			await readImageFiles(decoded, $ffmpeg, $loadFFmpeg,
				effectiveQualityMode.value === 'manual' || effectiveQualityMode.value === 'continuous',
				effectiveCropMargin.value, effectiveStackPercentage.value,
				effectiveDrizzleScale.value, effectiveUseGpu.value, surfaceMode.value);
			return;
		}

		// Bayer (and mono) lane: straight into the existing debayer pipeline.
		setTrackingContext({ file_type: rawKind, reader: 'debayer', gpu_enabled: effectiveUseGpu.value });

		const { useLibRawParser, useMultiLibRawParser } = await import('@/composables/useLibRawParser');
		const { useDebayerReader } = await import('@/composables/useDebayerReader');

		const parser = rawFiles.length > 1 ? useMultiLibRawParser() : useLibRawParser();
		await parser.init(rawFiles.length > 1 ? rawFiles : rawFiles[0]);

		const reader = useDebayerReader();
		await reader.init(rawFiles[0], parser);
		await reader.processFile({
			maxFrames: effectiveMaxFrames.value,
			manualThreshold: effectiveQualityMode.value === 'manual' || effectiveQualityMode.value === 'continuous',
			cropMarginPercent: effectiveCropMargin.value,
			stackPercentage: effectiveStackPercentage.value,
			drizzleScale: effectiveDrizzleScale.value,
			surfaceMode: surfaceMode.value,
		});
		return;
	}

	// Multiple SER/AVI files - offer batch mode choice (unless already chosen)
	const serFiles = videoFiles.filter(f => f.name.toLowerCase().endsWith('.ser'));
	const aviFiles = videoFiles.filter(f => f.name.toLowerCase().endsWith('.avi'));
	const batchableFiles = [...serFiles, ...aviFiles];

	// Show batch choice dialog if multiple SER/AVI and user hasn't already chosen
	if (batchableFiles.length > 1 && !skipBatchChoice && !isBatchMode.value) {
		pendingBatchFiles.value = batchableFiles;
		showBatchChoice.value = true;
		isProcessing.value = false;
		eventBusEmit('stop-loading');
		return;
	}

	// Combining needs one reader for the whole set, and SER and AVI are read by
	// different ones. Without this the SER branch below would stack the SER files
	// and drop the AVIs on the floor without a word.
	if (serFiles.length > 0 && aviFiles.length > 0) {
		eventBusEmit('file-rejected', { source: 'bad_combination', message: 'SER and AVI mixed for combined stacking' });
		showActionableError(
			"SER and AVI files can't be merged into one stack - they're read by different decoders.",
			[
				{ label: 'Stack them separately', description: 'Re-select the files and pick "Stack separately (batch)" to get one stack per file.' },
				{ label: 'Combine one format at a time', description: 'Select only the SER files, or only the AVI files, and combine those.' }
			]
		);
		isProcessing.value = false;
		return;
	}

	// Handle multiple SER files (combined stacking) - when user chose "Combine" option
	if (serFiles.length > 1) {
		if (!effectiveUseGpu.value) {
			eventBusEmit('upload-error', gpuRequiredError());
			eventBusEmit('show-error');
			isProcessing.value = false;
			return;
		}
		setTrackingContext({ file_type: 'ser', reader: 'debayer', gpu_enabled: effectiveUseGpu.value });
		// Note: processing-started is emitted via eventBus after color profile selection
		addLog(`Processing ${serFiles.length} SER files for combined stacking`);

		const { useMultiSerParser } = await import('@/composables/useSerParser');
		const { useDebayerReader } = await import('@/composables/useDebayerReader');

		const parser = useMultiSerParser();
		await parser.init(serFiles);

		const reader = useDebayerReader();
		await reader.init(serFiles[0], parser);  // First file for reference, parser handles all
		await reader.processFile({
			maxFrames: effectiveMaxFrames.value,
			manualThreshold: effectiveQualityMode.value === 'manual' || effectiveQualityMode.value === 'continuous',
			cropMarginPercent: effectiveCropMargin.value,
			stackPercentage: effectiveStackPercentage.value,
			drizzleScale: effectiveDrizzleScale.value,
			surfaceMode: surfaceMode.value,
		});
		return;
	}

	// Handle multiple AVI files (combined stacking) - when user chose "Combine".
	// Only the 8-bit raw Bayer lane can be combined: useMultiAviParser chains the
	// frame sequences and the debayer reader consumes them exactly as it does for
	// multi-SER. MJPEG, uncompressed BGR and anything needing FFmpeg are read by
	// useAviReader / useFFmpegReader, both written around a single file, so those
	// have to go to batch mode - and must be told so. Falling through here used to
	// end processFiles with no branch taken and no message, which left the file
	// list on screen and sent every press of Stack back to the batch dialog
	// (GitHub issue #9).
	if (aviFiles.length > 1) {
		if (!effectiveUseGpu.value) {
			eventBusEmit('upload-error', gpuRequiredError());
			eventBusEmit('show-error');
			isProcessing.value = false;
			return;
		}

		const { useMultiAviParser, probeAviFile } = await import('@/composables/useAviParser');

		// Header-only probe first: one unsupported file means the whole selection
		// belongs in batch mode, and we want to say that before any frame index
		// gets scanned.
		const probes = [];
		for (const f of aviFiles) probes.push(await probeAviFile(f));
		const unsupported = probes.filter(p => !p.isRawBayer);
		if (unsupported.length > 0) {
			const kinds = [...new Set(unsupported.map(p => p.fourCC || 'unknown'))].join(', ');
			addLog(`Combined stacking needs raw Bayer AVI; found ${kinds}`);
			eventBusEmit('file-rejected', { source: 'avi_combine_unsupported', message: `avi_combine_unsupported: ${kinds}` });
			showActionableError(
				`These AVI files (${kinds}) can only be stacked one at a time. Merging several files into one stack works for raw Bayer AVI, the format planetary cameras record.`,
				[
					{ label: 'Stack them separately', description: 'Re-select the files and pick "Stack separately (batch)". You get one stack per file, and can export them as a video.' },
					{ label: 'Record raw instead', description: 'In FireCapture or SharpCap, record as SER or raw AVI rather than MJPEG. Multiple SER files combine into one stack.' }
				]
			);
			isProcessing.value = false;
			return;
		}

		setTrackingContext({ file_type: 'avi', reader: 'debayer', gpu_enabled: effectiveUseGpu.value });
		addLog(`Processing ${aviFiles.length} AVI files for combined stacking`);

		const { useDebayerReader } = await import('@/composables/useDebayerReader');

		const parser = useMultiAviParser();
		await parser.init(aviFiles);

		const reader = useDebayerReader();
		await reader.init(aviFiles[0], parser);  // First file for reference, parser handles all
		await reader.processFile({
			maxFrames: effectiveMaxFrames.value,
			manualThreshold: effectiveQualityMode.value === 'manual' || effectiveQualityMode.value === 'continuous',
			cropMarginPercent: effectiveCropMargin.value,
			stackPercentage: effectiveStackPercentage.value,
			drizzleScale: effectiveDrizzleScale.value,
			surfaceMode: surfaceMode.value,
		});
		return;
	}

	if( videoFiles.length == 1 ){
		let fileToProcess = videoFiles[0];
		// Extension tests below are case-insensitive: a .SER picked up by the
		// video filter must still reach the SER reader and not FFmpeg.
		const ext = fileToProcess.name.toLowerCase();
		// One stack_start per attempt: if mediabunny already fired it, the FFmpeg
		// fallback branch below skips its own emit so we don't double-count. The
		// reader context still gets updated so stack_finished/stack_failed carry
		// the correct reader; the fallback bridge is stack_reader_fallback.
		let stackStartEmitted = false;

		// Handle SER files with unified debayer reader
		if (ext.endsWith('.ser')) {
			if (!effectiveUseGpu.value) {
				eventBusEmit('upload-error', gpuRequiredError());
				eventBusEmit('show-error');
				isProcessing.value = false;
				return;
			}
			setTrackingContext({ file_type: 'ser', reader: 'debayer', gpu_enabled: effectiveUseGpu.value });
			// Note: processing-started is emitted via eventBus after color profile selection (if needed)

			// Use new unified debayer reader
			const { useSerParser } = await import('@/composables/useSerParser');
			const { useDebayerReader } = await import('@/composables/useDebayerReader');

			const parser = useSerParser();
			await parser.init(fileToProcess);

			const reader = useDebayerReader();
			await reader.init(fileToProcess, parser);
			await reader.processFile({
				maxFrames: effectiveMaxFrames.value,
				manualThreshold: effectiveQualityMode.value === 'manual' || effectiveQualityMode.value === 'continuous',
				cropMarginPercent: effectiveCropMargin.value,
				stackPercentage: effectiveStackPercentage.value,
				drizzleScale: effectiveDrizzleScale.value,
								surfaceMode: surfaceMode.value,
			});
			return;
		}

		let needsFfmpeg = !ext.endsWith('.avi'); // Non-AVI always needs FFmpeg
		let expectedFrameCount = null; // From AVI header if available

		if (ext.endsWith('.avi') && !liteMode.value && effectiveUseGpu.value) {
			// First, just check the header (only 5MB) to see if we can process directly
			const { readAviFile, checkAviFormat } = useAviReader();

			addLog('Checking AVI format...');
			const headerProbeSize = Math.min(fileToProcess.size, 1024 * 1024 * 5);
			const headerSlice = fileToProcess.slice(0, headerProbeSize);
			const headerBuffer = await headerSlice.arrayBuffer();

			const formatInfo = await checkAviFormat(headerBuffer, fileToProcess.size);

			if (formatInfo.isSupported) {
				// Check if it's 8-bit raw Bayer that needs the unified debayer reader
				const { is8bitRawFormat } = await import('@/composables/useAviParser');
				const is8bitRaw = is8bitRawFormat(formatInfo.aviHeader.fourCC, formatInfo.aviHeader.bpp);

				if (is8bitRaw) {
					// Route 8-bit raw Bayer AVI through unified debayer reader
					setTrackingContext({ file_type: 'avi', reader: 'debayer', gpu_enabled: effectiveUseGpu.value });
					// Note: processing-started is emitted via eventBus after color profile selection
					addLog('8-bit raw Bayer AVI detected. Using unified debayer reader.');

					const { useAviParser } = await import('@/composables/useAviParser');
					const { useDebayerReader } = await import('@/composables/useDebayerReader');

					const parser = useAviParser();
					await parser.init(fileToProcess);

					const reader = useDebayerReader();
					await reader.init(fileToProcess, parser);
					await reader.processFile({
						maxFrames: effectiveMaxFrames.value,
						manualThreshold: effectiveQualityMode.value === 'manual' || effectiveQualityMode.value === 'continuous',
						cropMarginPercent: effectiveCropMargin.value,
						stackPercentage: effectiveStackPercentage.value,
						drizzleScale: effectiveDrizzleScale.value,
												surfaceMode: surfaceMode.value,
					});
					return;
				}

				// Non-Bayer AVI: use old reader for uncompressed BGR or MJPEG
				setTrackingContext({ file_type: 'avi', reader: 'avi', gpu_enabled: effectiveUseGpu.value });
				emit('processing-started');
				await readAviFile(fileToProcess, effectiveMaxFrames.value, effectiveQualityMode.value === 'manual' || effectiveQualityMode.value === 'continuous', effectiveCropMargin.value, effectiveStackPercentage.value, effectiveDrizzleScale.value, effectiveUseGpu.value, null, surfaceMode.value, formatInfo.aviHeader);
				return;
			} else {
				addLog(`AVI format '${formatInfo.fourCC}' needs FFmpeg processing.`);
				needsFfmpeg = true;
				expectedFrameCount = formatInfo.frameCount; // Use frame count from header
			}
		} else if (ext.endsWith('.avi') && liteMode.value) {
			// Lite mode: force FFmpeg for AVI files too
			addLog('Lite mode: using FFmpeg for AVI processing');
			needsFfmpeg = true;
		} else if (ext.endsWith('.avi') && !effectiveUseGpu.value) {
			// User selected CPU: route AVI through FFmpeg so it hits the fixed CPU path
			addLog('CPU mode: using FFmpeg for AVI processing');
			needsFfmpeg = true;
		}

		if (!needsFfmpeg) return;

		// Try Mediabunny + WebCodecs first (lighter than FFmpeg, ~50KB vs ~25MB).
		// Works in both normal and lite mode. When user selected CPU, skip
		// mediabunny entirely and go straight to FFmpeg.
		// (Formerly gated on video_reader A/B variant A — rolled back so every
		// GPU user hits mediabunny and we get the fullest pass-2 telemetry
		// coverage while we work through the remaining 4K stall investigation.)
		if (effectiveUseGpu.value) {
			const { canHandle, processVideoFrames } = useMediabunnyReader();
			const check = await canHandle(fileToProcess);

			if (check.supported) {
				addLog('Using Mediabunny + WebCodecs (lightweight decoder)');
				// codec + hw_accel come from the canHandle probe and are sticky in
				// the tracking context, so they survive the mediabunny -> ffmpeg
				// reader rewrite and land on stack_finished / stack_failed too.
				// That is the whole point: we need to compare hw_accel against the
				// fail_stage='decoder' outcomes it is supposed to predict.
				setTrackingContext({
					file_type: 'video',
					reader: 'mediabunny',
					gpu_enabled: effectiveUseGpu.value,
					codec: check.codec ?? null,
					hw_accel: check.hwAccelerated ?? null,
				});
				emit('processing-started');
				stackStartEmitted = true;
				eventBusEmit('start-loading', 'Opening video...');

				try {
					await processVideoFrames(fileToProcess, {
						maxFrames: effectiveMaxFrames.value,
						manualThreshold: effectiveQualityMode.value === 'manual' || effectiveQualityMode.value === 'continuous',
						cropMarginPercent: effectiveCropMargin.value,
						stackPercentage: effectiveStackPercentage.value,
						drizzleScale: effectiveDrizzleScale.value,
						surfaceMode: surfaceMode.value,
						useWebGPU: effectiveUseGpu.value,
						isMobile: isMobileDevice.value
					});
					return;
				} catch (mediabunnyErr) {
					const fileSizeMb = +(fileToProcess.size / 1024 / 1024).toFixed(1);
					const reason = mediabunnyErr?.message ? String(mediabunnyErr.message).slice(0, 200) : 'unknown';
					// mediabunny reader tags throws with .source: setup | decoder | decoder-stall |
					// copy | analyze | detect | device-capability. Falls back to 'unknown' for
					// unclassified errors so we can spot untagged sites.
					const failStage = mediabunnyErr?.source || 'unknown';
					const failLabel = `Reader failed at ${failStage}`;
					// device-capability = the device's GPU cannot fit a single frame's analysis buffers.
					// ffmpeg feeds the same analyze worker, so falling back would download 25 MB of
					// decoder just to hit the same wall. Abort with the actionable message instead.
					if (failStage === 'device-capability') {
						addLog(`${failLabel}: ${mediabunnyErr.message}`);
						track('stack_reader_fallback', {
							...getTrackingContext(),
							from: 'mediabunny',
							to: 'aborted',
							fail_stage: failStage,
							reason,
							file_size_mb: fileSizeMb,
							is_mobile: isMobileDevice.value,
						});
						throw mediabunnyErr;
					}
					// decoder-stall = Pass 2 decoded thousands of frames then the
					// WebCodecs decoder silently stopped emitting outputs. By this
					// point the browser heap is 5-10+ GB with ranked-frame RGBA
					// buffers. Downloading + running 25 MB of FFmpeg wasm on that
					// stressed heap OOMs the tab in the wild (prod job 01w7id3f
					// went 10 GB → 12 GB → tab killed). Abort with an actionable
					// card instead of dragging the user through a second OOM.
					if (failStage === 'decoder-stall') {
						addLog(`${failLabel}: ${mediabunnyErr.message}. Skipping FFmpeg fallback — the browser is already under heavy memory pressure after Pass 2, and loading FFmpeg would very likely crash the tab.`);
						track('stack_reader_fallback', {
							...getTrackingContext(),
							from: 'mediabunny',
							to: 'aborted',
							fail_stage: failStage,
							reason,
							file_size_mb: fileSizeMb,
							is_mobile: isMobileDevice.value,
						});
						showActionableError(
							'The video decoder stalled after processing thousands of frames — this happens on some 4K and large HEVC videos, and continuing would very likely crash the browser tab.',
							[
								{
									label: 'Set a Max Frames limit in advanced settings',
									description: 'Capping the decoder to a smaller number of frames stops Pass 2 before it hits the stall point. Try lower values until it completes.'
								},
								{
									label: 'Try a shorter clip or lower resolution',
									description: 'Trim the video (30-60 s is usually plenty for planetary stacking) or downscale to 1080p and try again.'
								},
								{
									label: 'Download the Eise desktop app',
									description: 'The Mac, Windows and Linux builds have a proper decoder without the browser memory ceiling.',
									url: '/download/'
								}
							]
						);
						throw mediabunnyErr;
					}
					// Mobile: kill the fallback entirely. 14-day analytics: mobile
					// mediabunny→ffmpeg was 0 finished out of 39 attempts across
					// every fail_stage. Users just wait 2-3 minutes and give up.
					// Desktop: fallback only pays off when the decoder was
					// merely slow, not on analyze/copy/unknown errors (0-25%
					// success). Everything else: show the actionable card so
					// users have a real next step instead of a silent ffmpeg
					// death loop.
					const DESKTOP_FALLBACK_STAGES = new Set(['decoder']);
					const shouldFallback = !isMobileDevice.value && DESKTOP_FALLBACK_STAGES.has(failStage);
					if (!shouldFallback) {
						const platform = isMobileDevice.value ? 'mobile' : 'desktop';
						addLog(`${failLabel} on ${platform}: ${mediabunnyErr.message}. Skipping FFmpeg fallback — analytics show it does not recover this failure class.`);
						track('stack_reader_fallback', {
							...getTrackingContext(),
							from: 'mediabunny',
							to: 'aborted',
							fail_stage: failStage,
							reason,
							file_size_mb: fileSizeMb,
							is_mobile: isMobileDevice.value,
						});
						showActionableError(
							'The video decoder in this browser could not process this file, and the fallback decoder does not reliably recover from this failure. You have a few options:',
							[
								{
									label: 'Try a shorter clip or lower resolution',
									description: 'Trim to 30-60 s or downscale to 1080p. Most planetary stacks only need a short window of the sharpest frames.'
								},
								{
									label: 'Convert the video first',
									description: 'Re-encode to H.264 8-bit 4:2:0 (any tool: HandBrake, ffmpeg CLI, QuickTime export). Browser decoders handle that profile most reliably.'
								},
								{
									label: 'Download the Eise desktop app',
									description: 'The Mac, Windows and Linux builds ship a full-featured decoder that handles what the browser cannot.',
									url: '/download/'
								}
							]
						);
						throw mediabunnyErr;
					}
					addLog(`${failLabel}: ${mediabunnyErr.message}`);
					addLog('Falling back to FFmpeg (slower, downloads ~25 MB decoder)…');
					track('stack_reader_fallback', {
						...getTrackingContext(),
						from: 'mediabunny',
						to: 'ffmpeg',
						fail_stage: failStage,
						reason,
						file_size_mb: fileSizeMb,
						is_mobile: isMobileDevice.value,
					});
				}
			} else {
				// Mediabunny declined the format upfront (canHandle=false).
				// Desktop: 1/2 finished — small sample but not zero, so let ffmpeg try.
				// Mobile: mobile total mediabunny→ffmpeg = 0/39, so abort here too.
				if (isMobileDevice.value) {
					addLog(`Mediabunny cannot handle this file: ${check.reason}. Skipping FFmpeg on mobile — telemetry shows 0% success rate.`);
					track('stack_reader_fallback', {
						...getTrackingContext(),
						from: 'mediabunny',
						to: 'aborted',
						fail_stage: 'unsupported',
						reason: `unsupported: ${String(check.reason || 'unknown').slice(0, 150)}`,
						codec: check.codec ?? null,
						hw_accel: check.hwAccelerated ?? null,
						file_size_mb: +(fileToProcess.size / 1024 / 1024).toFixed(1),
						is_mobile: true,
					});
					showActionableError(
						"This video format isn't supported by your phone's browser video decoder, and the fallback decoder doesn't reliably work on mobile. You have a few options:",
						[
							{
								label: 'Convert the video first',
								description: 'Re-encode to H.264 8-bit 4:2:0 (HandBrake, ffmpeg CLI, phone video-editor export). Browser decoders handle that profile most reliably.'
							},
							{
								label: 'Open eise.app on a laptop',
								description: 'Desktop browsers have wider codec support and more memory headroom for tricky videos.'
							},
							{
								label: 'Download the Eise desktop app',
								description: 'The Mac, Windows and Linux builds ship a full-featured decoder without the mobile constraints.',
								url: '/download/'
							}
						]
					);
					return;
				}
				addLog(`Mediabunny cannot handle this file: ${check.reason}`);
				addLog('Falling back to FFmpeg...');
				track('stack_reader_fallback', {
					...getTrackingContext(),
					from: 'mediabunny',
					to: 'ffmpeg',
					fail_stage: 'unsupported',
					reason: `unsupported: ${String(check.reason || 'unknown').slice(0, 150)}`,
					codec: check.codec ?? null,
					hw_accel: check.hwAccelerated ?? null,
					file_size_mb: +(fileToProcess.size / 1024 / 1024).toFixed(1),
					is_mobile: isMobileDevice.value,
				});
			}
		} else {
			addLog('CPU mode: using FFmpeg directly');
		}

		// Trim oversized files, but only here, on the FFmpeg path. Everything above
		// has either returned or committed to FFmpeg, and FFmpeg-WASM loads the whole
		// file into its heap (fetchFile + FS.writeFile below), so it needs the cap.
		// The streaming readers do not, and for mediabunny the trim was actively
		// harmful: BlobSource reads lazily by byte range, and a raw slice() left it
		// with a moov indexing mdat bytes we had thrown away, so the first sample
		// past the cut made requestSlice() return null and mediabunny asserted
		// ("Assertion failed.", EISE-SY). No format exemption here: an AVI that gets
		// this far (unsupported fourCC, lite mode, CPU mode) goes into the same heap.
		const MAX_SIZE = 1.9 * 1024 * 1024 * 1024;
		if (fileToProcess.size > MAX_SIZE) {
			if (confirm('The selected file is larger than 2GB. Do you want to trim it to 2GB? This might not work for all video formats.')) {
				const trimmedBlob = fileToProcess.slice(0, MAX_SIZE);
				fileToProcess = new File([trimmedBlob], fileToProcess.name, { type: fileToProcess.type });
				addLog('File trimmed to fit within the memory limit');
			}
		}

		// Show loading indicator for FFmpeg path (SER files handle this after color profile selection)
		eventBusEmit('start-loading', 'Loading FFmpeg...');
		try {
			await $loadFFmpeg();
		} catch (err) {
			if (err instanceof FFmpegUnsupportedError) {
				// showActionableError paints the card and stops the spinner, but it
				// emits neither `upload-error` nor a terminal, so without the calls
				// below this ends the attempt while leaving analytics to believe the
				// job is still running. That is exactly how the Electron
				// SharedArrayBuffer bug stayed invisible for 90+ days: every desktop
				// FFmpeg attempt landed here and was recorded as silent or, once the
				// user gave up on a spinner that never moved, as a cancellation.
				//
				// Which terminal is correct depends on whether a job exists yet.
				// Reaching here via the Mediabunny fallback means stack_start already
				// fired and this is a failed job; reaching it directly means we turned
				// the user away before any job began, which is the file_rejected
				// funnel. Same split app.vue makes on `stackInFlight`.
				// shell_outdated separates the two populations that land here: desktop
				// installs predating the FFmpeg fix, which a new installer cures, and
				// genuinely unsupported browsers, which it does not. Without it both
				// arrive as one undifferentiated reason and there is no way to watch
				// the old installs drain away as people update.
				const reason = `ffmpeg_unsupported: ${err.reason || err.message}`;
				const shellProps = {
					failed_in: 'loadFFmpeg',
					is_electron: isElectron.value,
					app_version: appVersion.value || null,
					shell_outdated: isOutdatedDesktopShell(),
				};
				if (stackStartEmitted) {
					trackStackFailed(reason, shellProps);
				} else {
					eventBusEmit('file-rejected', { source: 'loadFFmpeg', message: reason });
				}
				showActionableError(
					ffmpegUnsupportedMessage({ context: 'video' }),
					ffmpegUnsupportedAlternatives({ context: 'video' })
				);
				return;
			}
			reportError(err, { component: 'FileUploader', action: 'loadFFmpeg', logs: logs.value });
			eventBusEmit('upload-error', err.message || 'Failed to load FFmpeg. Please refresh and try again.');
			eventBusEmit('show-error');
			return;
		}

		eventBusEmit('set-caption', 'Importing frames from video');

		addLog('Storing video in memory');
		try {
			// Fetch file content first - Safari can throw InvalidStateError if file changed after selection
			let fileData;
			try {
				fileData = await fetchFile(fileToProcess);
			} catch (fetchErr) {
				// Safari-specific: InvalidStateError when file handle becomes invalid
				const isSafari = /^((?!chrome|android).)*safari/i.test(navigator.userAgent);
				if (fetchErr.name === 'InvalidStateError' || fetchErr.code === 11) {
					console.error('File fetch error (possible file change):', fetchErr);
					const msg = isSafari
						? 'The file could not be read. Safari may have lost access to the file. Please re-select the file and try again.'
						: 'The file could not be read. It may have been modified or moved. Please re-select the file.';
					eventBusEmit('upload-error', msg);
					eventBusEmit('show-error');
					return;
				}
				throw fetchErr; // Re-throw other errors
			}
			$ffmpeg.FS('writeFile', fileToProcess.name, fileData);
		} catch(err) {
			console.error('FFmpeg writeFile error:', err);
			reportError(err, {
				component: 'FileUploader',
				action: 'ffmpegWriteFile',
				filename: fileToProcess.name,
				logs: logs.value,
				extra: { fileSize: fileToProcess.size }
			});
			addLog(`ffmpeg: Storing video in memory failed: ${err.message || err}`);
			eventBusEmit('upload-error', 'Failed to load video into memory. The file may be too large. Try using a SER file instead, or enable frame limiting.');
			eventBusEmit('show-error');
			return;
		}
		addLog('Storing video in memory done');

		// Only switch to processing view after we know the file loaded successfully
		// Determine file type for tracking (could be AVI needing FFmpeg or other video format)
		const ffmpegFileType = ext.endsWith('.avi') ? 'avi' : 'video';
		setTrackingContext({ file_type: ffmpegFileType, reader: 'ffmpeg', gpu_enabled: effectiveUseGpu.value });
		if (!stackStartEmitted) {
			emit('processing-started');
			stackStartEmitted = true;
		}

		// Run pre-crop detection if enabled
		let preCropRegion = null;
		if (enablePreCrop.value) {
			preCropRegion = await detectPreCropRegion(fileToProcess.name);
			addLog('Pre-crop detection complete, continuing with extraction...');
		}

		// Set up progress tracking for FFmpeg
		let lastFrameCount = 0;
		let lastLoggedFrame = 0;
		const totalFramesTarget = effectiveMaxFrames.value > 0 ? effectiveMaxFrames.value : expectedFrameCount;

		// Also captured here so an OOM during bulk extract can hand off to the streamed
		// path without needing a separate pre-flight probe run.
		let capturedDuration = 0;
		let capturedFps = 30;

		$ffmpeg.setLogger(({ type, message }) => {
			if (typeof message !== 'string') return;

			// Log ALL FFmpeg output for debugging
			console.log(`[ffmpeg ${type}] ${message}`);

			// Log important FFmpeg messages
			if (type === 'fferr') {
				if (message.includes('Stream') || message.includes('Duration') || message.includes('Output') || message.includes('Error') || message.includes('error') || message.includes('crop')) {
					addLog(`[ffmpeg] ${message}`);
				}
			}

			const durMatch = message.match(/Duration:\s*(\d+):(\d+):(\d+\.?\d*)/);
			if (durMatch) {
				capturedDuration = parseInt(durMatch[1]) * 3600 + parseInt(durMatch[2]) * 60 + parseFloat(durMatch[3]);
			}
			// Only match fps from the Stream metadata line ("... 30 fps, 30 tbr ..."),
			// not from progress lines ("frame= 1 fps= 1.0"), by requiring a trailing comma.
			if (message.includes('Video:')) {
				const fpsMatch = message.match(/(\d+(?:\.\d+)?)\s+fps,/);
				if (fpsMatch) {
					capturedFps = parseFloat(fpsMatch[1]);
				}
			}

			// Parse frame count from FFmpeg output: "frame=  304 fps= 36 ..."
			const frameMatch = message.match(/frame=\s*(\d+)/);
			if (frameMatch) {
				const currentFrame = parseInt(frameMatch[1], 10);
				if (currentFrame !== lastFrameCount) {
					lastFrameCount = currentFrame;
					// Log approximately every 500 frames (handles jumps in frame count)
					if (currentFrame - lastLoggedFrame >= 500) {
						addLog(`Extracting frame ${currentFrame}...`);
						lastLoggedFrame = currentFrame;
					}
					if (totalFramesTarget) {
						const progress = Math.min((currentFrame / totalFramesTarget) * 100, 100);
						eventBusEmit('update-loading', { progress, current: currentFrame, total: totalFramesTarget });
					} else {
						eventBusEmit('update-loading', { progress: -1, current: currentFrame, total: '?' });
					}
				}
			}
		});

		// Lite mode: check file size fits in FFmpeg WASM memory
		if (liteMode.value) {
			const fileSizeMB = fileToProcess.size / (1024 * 1024);
			const platform = detectPlatform();
			const sizeCheck = checkFileSize(fileSizeMB, platform);
			if (!sizeCheck.canProcess) {
				addLog(`File too large for Lite mode: ${Math.round(fileSizeMB)}MB`);
				eventBusEmit('upload-error', sizeCheck.reason);
				eventBusEmit('stop-loading');
				return;
			}
			addLog(`File size OK for Lite mode: ${Math.round(fileSizeMB)}MB (${platform})`);
		}

		// Lite mode: use memory-optimized batched extraction + analysis
		if (liteMode.value) {
			// Get video duration for batched processing
			let videoDuration = 0;
			$ffmpeg.setLogger(({ type, message }) => {
				if (typeof message !== 'string') return;
				const durMatch = message.match(/Duration:\s*(\d+):(\d+):(\d+\.?\d*)/);
				if (durMatch) {
					videoDuration = parseInt(durMatch[1]) * 3600 + parseInt(durMatch[2]) * 60 + parseFloat(durMatch[3]);
				}
			});
			try {
				await $ffmpeg.run('-i', fileToProcess.name, '-f', 'null', '-t', '0.001', '-');
			} catch (e) { /* FFmpeg exits with error for -f null */ }

			if (videoDuration <= 0) {
				addLog('Could not determine video duration, using fallback');
				videoDuration = 60; // Assume 1 minute
			}
			addLog(`Video duration: ${videoDuration.toFixed(1)}s`);

			const { processBatchedVideoFrames } = useFFmpegReader();
			const totalFrames = effectiveMaxFrames.value > 0 ? effectiveMaxFrames.value : 100;

			await processBatchedVideoFrames($ffmpeg, fileToProcess.name, totalFrames, videoDuration, {
				preCropRegion,
				manualThreshold: effectiveQualityMode.value === 'manual' || effectiveQualityMode.value === 'continuous',
				stackPercentage: effectiveStackPercentage.value,
				drizzleScale: effectiveDrizzleScale.value,
				surfaceMode: surfaceMode.value,
				cropMarginPercent: effectiveCropMargin.value
			});

		} else {
			// Normal mode: extract all frames first, then process
			eventBusEmit('set-caption', 'Extracting frames from video');
			eventBusEmit('update-loading', { progress: 0, current: 0, total: effectiveMaxFrames.value > 0 ? effectiveMaxFrames.value : '?' });

			// Try the fast bulk-extract path (`ffmpeg -i in out%d.png`). It's much faster than
			// streamed per-frame extraction, but it decodes every frame into FFmpeg-WASM's
			// heap/MEMFS before any frame is consumed and can therefore hit an internal OOM
			// on large clips (e.g. 4K ProRes). If that happens the wasm instance is poisoned,
			// so we recycle and hand off to the streamed GPU path — which extracts one frame
			// at a time with periodic instance recycling. Reactive fallback (rather than a
			// pre-flight size heuristic) avoids misrouting normal clips to the slower path
			// just because raw-uncompressed math overestimates their real PNG footprint.
			let hitOOM = false;
			try {
				const frameLimit = effectiveMaxFrames.value > 0 ? ['-vframes', '' + effectiveMaxFrames.value + ''] : [];

				// Build video filter chain
				const videoFilters = [];
				if (preCropRegion) {
					videoFilters.push(`crop=${preCropRegion.width}:${preCropRegion.height}:${preCropRegion.x}:${preCropRegion.y}`);
				}
				const vfArgs = videoFilters.length > 0 ? ['-vf', videoFilters.join(',')] : [];

				// Output PNG files
				const ffmpegArgs = ['-i', videoFiles[0].name, ...vfArgs, ...frameLimit, 'out%d.png'];
				addLog(`FFmpeg command: ffmpeg ${ffmpegArgs.join(' ')}`);

				addLog('Starting FFmpeg extraction...');
				await $ffmpeg.run(...ffmpegArgs);
				addLog('FFmpeg extraction completed');
			} catch(err){
				const msg = err?.message || String(err);
				// wasm OOM aborts throw as WebAssembly.RuntimeError with "abort(OOM)" in the message
				hitOOM = /OOM|out of memory|abort\(OOM\)/i.test(msg);
				if (hitOOM) {
					addLog(`FFmpeg-WASM ran out of memory during bulk extraction — falling back to streamed GPU extraction (${capturedDuration.toFixed(1)}s @ ${capturedFps} fps).`);
				} else {
					console.log(err);
					addLog('FFmpeg forcefully exited, but continuing!');
				}
			}

			// Clear the logger
			$ffmpeg.setLogger(({ message }) => {});

			if (hitOOM) {
				if (!capturedDuration) {
					addLog('Could not determine video duration from FFmpeg output — cannot recover from OOM.');
					eventBusEmit('upload-error', 'FFmpeg ran out of memory and the video duration could not be parsed for the streamed-extraction retry. Try again with a max-frames limit.');
					eventBusEmit('show-error');
					return;
				}
				if (!effectiveUseGpu.value) {
					// Streamed extraction path is GPU-only. In CPU mode, give a clean
					// error instead of pretending we can recover.
					eventBusEmit('upload-error', 'FFmpeg ran out of memory. The streamed-extraction recovery path requires GPU processing. Please switch Processing to GPU or lower the Max frames limit and try again.');
					eventBusEmit('show-error');
					return;
				}
				// Bulk extract poisoned the wasm instance; recycle and reload the source file
				// into the fresh instance before handing off to the streamed path.
				const fresh = await $recycleFFmpeg();
				fresh.FS('writeFile', videoFiles[0].name, await fetchFile(fileToProcess));
				const { processVideoStreamedGpu } = useFFmpegReader();
				await processVideoStreamedGpu(fresh, $recycleFFmpeg, fileToProcess, capturedDuration, {
					preCropRegion,
					manualThreshold: effectiveQualityMode.value === 'manual' || effectiveQualityMode.value === 'continuous',
					stackPercentage: effectiveStackPercentage.value,
					drizzleScale: effectiveDrizzleScale.value,
					surfaceMode: surfaceMode.value,
					cropMarginPercent: effectiveCropMargin.value,
					maxFrames: effectiveMaxFrames.value > 0 ? effectiveMaxFrames.value : 0,
					fps: capturedFps
				});
				return;
			}

			// Get list of PNG files created by FFmpeg
			const pngFiles = $ffmpeg.FS('readdir', '/').filter(f => f.endsWith('.png')).sort((a, b) => {
				const numA = parseInt(a.match(/\d+/)?.[0] || '0');
				const numB = parseInt(b.match(/\d+/)?.[0] || '0');
				return numA - numB;
			});

			// Free source video memory
			$ffmpeg.FS('unlink', videoFiles[0].name);

			addLog(`Extracted ${pngFiles.length} PNG frames`);

			if (pngFiles.length === 0) {
				addLog('No frames extracted from video');
				eventBusEmit('upload-error', 'Failed to extract frames from video. The file may be corrupted or unsupported.');
				eventBusEmit('show-error');
				return;
			}

			// Route PNG frames through FFmpeg reader
			const { processFFmpegFrames } = useFFmpegReader();

			await processFFmpegFrames($ffmpeg, pngFiles, effectiveQualityMode.value === 'manual' || effectiveQualityMode.value === 'continuous', effectiveCropMargin.value, effectiveStackPercentage.value, effectiveDrizzleScale.value, effectiveUseGpu.value, surfaceMode.value);
		}
	
	} else if (imageFiles.length > 1) {
		// Multiple images selected - analyze and stack them.
		// RAW never reaches here: imageFiles excludes it and the LibRaw branch
		// above claims it first.
		if (!effectiveUseGpu.value) {
			eventBusEmit('upload-error', gpuRequiredError());
			eventBusEmit('show-error');
			isProcessing.value = false;
			return;
		}
		setTrackingContext({ file_type: 'images', reader: 'image', gpu_enabled: effectiveUseGpu.value });
		emit('processing-started');
		addLog(`${imageFiles.length} images selected for stacking`);

		const { readImageFiles } = useImageReader();
		await readImageFiles(imageFiles, $ffmpeg, $loadFFmpeg, effectiveQualityMode.value === 'manual' || effectiveQualityMode.value === 'continuous', effectiveCropMargin.value, effectiveStackPercentage.value, effectiveDrizzleScale.value, effectiveUseGpu.value, surfaceMode.value);

	} else if (imageFiles.length == 1) {
		// Single image - direct load into post-processor. NOT a stacking attempt:
		// no stack_start / stack_ping / stack_finished fire. Instead we emit
		// post_open on successful hand-off and post_failed on conversion errors
		// so the stack analytics stay clean and load-path bugs stay visible.
		// Same helpers are used by the "Load another image" flow inside
		// PostProcessor.vue — see composables/useDirectImageLoad.js.
		const file = imageFiles[0];
		const fmt = detectImageFormat(file);
		// No isRaw check here: imageFiles excludes RAW, which the LibRaw branch
		// above handles (single RAW lands in the post-processor the same way).

		// Wrapping the whole direct-load branch guarantees no throw escapes to
		// the outer processFiles catch — that catch fires trackStackFailed, which
		// would produce a phantom stack_failed for what is really a load error.
		try {
			if (fmt.isTiff) {
				addLog('One TIFF image selected, load post processing');
				trackPostOpen(file);
				emit('postProcessing', file);
			} else if (fmt.isHeic) {
				addLog('HEIC image detected, attempting native browser decode');
				try {
					const blob = await decodeHeicToBlob(file);
					trackPostOpen(file);
					emit('postProcessing', blob);
				} catch (err) {
					addLog(`HEIC decode failed: ${err?.message || err}`);
					trackPostFailed(file, `heic_decode:${err?.message || err}`, { failed_in: 'processFiles' });
					showActionableError(
						"This browser can't open HEIC/HEIF images. Save the photo as JPEG or PNG and try again, or open eise.app in Safari on a Mac or iPhone.",
						[
							{
								label: 'Convert the photo first',
								description: 'Save as JPEG or PNG (most phones have a share option to convert HEIC) and re-upload.'
							},
							{
								label: 'Open in Safari',
								description: 'Safari on macOS and iOS decodes HEIC natively. Other browsers have no HEIC decoder at all.'
							}
						]
					);
				}
			} else if (!fmt.isNativeFormat) {
				addLog('One image selected that is not natively supported by browsers, converting..');

				try {
					await $loadFFmpeg();
				} catch (err) {
					if (err instanceof FFmpegUnsupportedError) {
						trackPostFailed(file, 'ffmpeg_unsupported', { failed_in: 'processFiles' });
						showActionableError(
							ffmpegUnsupportedMessage({ context: 'image' }),
							ffmpegUnsupportedAlternatives({ context: 'image' })
						);
						return;
					}
					throw err;
				}

				let imageData;
				try {
					imageData = await fetchFile(file);
				} catch (fetchErr) {
					if (fetchErr.name === 'InvalidStateError' || fetchErr.code === 11) {
						trackPostFailed(file, `fetch:${fetchErr.name}`, { failed_in: 'processFiles' });
						eventBusEmit('upload-error', 'The file could not be read. Please re-select the file and try again.');
						eventBusEmit('show-error');
						return;
					}
					throw fetchErr;
				}
				$ffmpeg.FS('writeFile', file.name, imageData);

				await $ffmpeg.run('-i', file.name, file.name + '.png');

				const data = $ffmpeg.FS('readFile', file.name + '.png');

				const blob = new Blob([data.buffer], { type: 'image/png' });

				$ffmpeg.FS('unlink', file.name);
				$ffmpeg.FS('unlink', file.name + '.png');

				addLog('Load post processing');

				trackPostOpen(file);
				emit('postProcessing', blob);
			} else {
				addLog('One image selected that is supported right away, load post processing');
				trackPostOpen(file);
				emit('postProcessing', file);
			}
		} catch (err) {
			// Any unexpected throw in the direct-load branch — including ffmpeg
			// readFile failures on formats it can't decode — becomes post_failed.
			// Without this catch the outer processFiles handler would fire
			// trackStackFailed for a non-stack, which is what produced the
			// "reader=null, file_type=null" phantom rows we saw in analytics.
			const reason = err?.message || String(err);
			addLog(`Direct-load failed: ${reason}`);
			trackPostFailed(file, reason, { failed_in: 'processFiles' });
			eventBusEmit('upload-error', `Couldn't open this image: ${reason}`);
			eventBusEmit('show-error');
		}
	} else {
		// Nothing above claimed the selection. Every branch here returns or
		// throws, so reaching this point means the UI would otherwise sit there
		// with the file list still on screen and no explanation - the silent
		// dead end behind the "Stack does nothing" reports. Say something.
		const kinds = [...new Set(files.map(f => (f.name.split('.').pop() || '?').toLowerCase()))].join(', ');
		addLog(`No reader matched this selection (${files.length} file(s): ${kinds})`);
		eventBusEmit('file-rejected', { source: 'no_reader_match', message: `no_reader_match: ${files.length}x ${kinds}` });
		eventBusEmit('upload-error', `Eise couldn't work out how to process this selection (${kinds}). Try one video file, or several SER/AVI files of the same format.`);
		eventBusEmit('show-error');
		isProcessing.value = false;
	}
}
</script>

<style>
/* Stacked checkbox/slider rows inside one panel section (Mobile optimizations). */
.check-stack {
	display: flex;
	flex-direction: column;
	gap: 11px;
}
.info-text + .check-stack {
	margin-top: 12px;
}

/* Batch choice dialog */
.batch-choice-dialog {
	background: #f9f9f9;
	border: 1px solid #ddd;
	border-radius: 8px;
	padding: 15px;
	margin: 15px 0;
	text-align: center;
}
.batch-choice-dialog h4 {
	margin: 0 0 8px 0;
}
.batch-choice-dialog p {
	margin: 0 0 15px 0;
	color: #666;
}
.batch-choice-buttons {
	display: flex;
	flex-direction: column;
	gap: 10px;
	margin-bottom: 10px;
}
.batch-choice-buttons button {
	display: flex;
	flex-direction: column;
	align-items: center;
	padding: 12px 15px;
}
.batch-choice-buttons button small {
	font-weight: normal;
	font-size: 11px;
	opacity: 0.8;
	margin-top: 4px;
}
.btn-text {
	background: none;
	border: none;
	color: #666;
	cursor: pointer;
	font-size: 14px;
	text-decoration: underline;
}
.btn-text:hover {
	color: #333;
}

.error-message {
	background: rgba(229, 138, 138, 0.09);
	border: 1px solid rgba(229, 138, 138, 0.28);
	border-radius: 10px;
	padding: 16px 18px;
	margin-top: 10px;
	color: var(--eise-body);
}
.error-message > p:first-child {
	margin: 0;
	color: #e58a8a;
	font-weight: 600;
}
.error-message .feedback-prompt {
	font-weight: normal;
	font-size: 13px;
	line-height: 1.5;
	margin: 10px 0 0;
	color: var(--eise-muted);
}
.error-message .feedback-prompt a {
	color: var(--eise-link);
}
.error-message .reload-button {
	margin-top: 14px;
	padding: 8px 16px;
	background: rgba(229, 138, 138, 0.14);
	color: #e58a8a;
	border: 1px solid rgba(229, 138, 138, 0.35);
	border-radius: 8px;
	font-size: 13px;
	cursor: pointer;
}
.error-message .reload-button:hover {
	background: rgba(229, 138, 138, 0.22);
}
.error-message .error-alternatives {
	list-style: none;
	padding: 0;
	margin: 12px 0 0 0;
	font-weight: normal;
}
.error-message .error-alternatives li {
	padding: 8px 0;
	border-top: 1px solid rgba(229, 138, 138, 0.2);
}
.error-message .error-alternatives li:first-child {
	border-top: none;
}
.error-message .error-alternatives a {
	color: var(--eise-link);
	font-weight: 600;
}
.error-message .error-alternatives small {
	display: block;
	margin-top: 2px;
	font-size: 0.85em;
	color: var(--eise-muted);
}
.cancelled-message {
	background: rgba(217, 169, 74, 0.08);
	border: 1px solid rgba(217, 169, 74, 0.3);
	border-radius: 10px;
	padding: 16px 18px;
	margin-top: 10px;
	color: var(--eise-body);
	text-align: left;
}
.cancelled-message > p:first-child {
	margin: 0;
	color: var(--eise-gilt-lt);
	font-weight: 600;
}
.cancelled-message .feedback-prompt {
	font-weight: normal;
	font-size: 13px;
	line-height: 1.5;
	margin: 10px 0 0;
	color: var(--eise-muted);
}
.cancelled-message .feedback-prompt a {
	color: var(--eise-link);
}
.cancelled-message .reload-button {
	margin-top: 14px;
	padding: 8px 16px;
	background: rgba(217, 169, 74, 0.14);
	color: var(--eise-gilt-lt);
	border: 1px solid rgba(217, 169, 74, 0.35);
	border-radius: 8px;
	font-size: 13px;
	cursor: pointer;
}
.cancelled-message .reload-button:hover {
	background: rgba(217, 169, 74, 0.22);
}
.supported-formats {
	font-size: 12px;
	color: #888;
	margin: 0 0 15px 0;
}

.lite-mode-warning {
	background: #fff3cd;
	border: 1px solid #ffc107;
	color: #856404;
	padding: 10px 12px;
	border-radius: 5px;
	font-size: 12px;
	line-height: 1.4;
	margin-bottom: 15px;
}

.selected-files {
	margin-top: 15px;
	padding: 10px;
	background-color: #f0f8ff;
	border-radius: 5px;
}
.selected-file-list {
	max-height: 240px;
	overflow-y: auto;
	margin-bottom: 10px;
}
.selected-file-item {
	display: flex;
	align-items: center;
	gap: 8px;
	background: white;
	border: 1px solid #e0e0e0;
	border-radius: 6px;
	padding: 6px 10px;
	margin-bottom: 6px;
}
.selected-file-item:last-child {
	margin-bottom: 0;
}
.selected-file-item.is-mismatched {
	border-color: #D9534F;
	background: #fff5f5;
}
.selected-file-item .file-name {
	flex: 1;
	font-size: 14px;
	overflow: hidden;
	text-overflow: ellipsis;
	white-space: nowrap;
}
.selected-file-item .file-size {
	flex-shrink: 0;
	font-size: 11px;
	color: #888;
}
.selected-file-item .remove-btn {
	flex-shrink: 0;
	width: 22px;
	height: 22px;
	padding: 0;
	border: none;
	background: #f0f0f0;
	border-radius: 50%;
	cursor: pointer;
	font-size: 15px;
	line-height: 1;
	color: #666;
}
.selected-file-item .remove-btn:hover {
	background: #D9534F;
	color: white;
}
.action-buttons {
	display: flex;
	gap: 10px;
	margin-top: 10px;
}
.processing-actions {
	flex-direction: column;
	align-items: center;
	margin-top: 20px;
}
.processing-hint {
	font-size: 12px;
	color: #888;
	margin: 8px 0 0 0;
	text-align: center;
}
.info-icon {
	cursor: pointer;
	color: #666;
	font-size: 0.9em;
	user-select: none;
}
.info-icon:hover {
	color: #333;
}
.info-text {
	font-size: 0.9em;
	color: #555;
	margin-top: 5px;
	padding: 8px;
	background: #f5f5f5;
	border-radius: 4px;
}
.info-text ul {
	margin: 0;
	padding-left: 20px;
}
.radio-group {
	display: flex;
	flex-direction: column;
	gap: 8px;
	margin: 10px 0;
}
.radio-option {
	display: flex;
	align-items: center;
	gap: 8px;
	cursor: pointer;
}
.radio-option input[type="radio"] {
	margin: 0;
}
.checkbox-option {
	display: flex;
	align-items: center;
	gap: 8px;
	cursor: pointer;
	margin: 10px 0;
}
.checkbox-option.disabled {
	opacity: 0.5;
	cursor: not-allowed;
}
.checkbox-option input[type="checkbox"] {
	margin: 0;
}
.memory-optimization-box {
	background: #fff8e1;
	border: 1px solid #ffcc80;
	border-radius: 5px;
	padding: 10px;
	margin: 10px 0;
}
.memory-optimization-box .checkbox-option {
	margin: 5px 0;
}
.optimization-hint {
	margin: 0 0 8px 0;
	font-size: 0.9em;
	color: #e65100;
	font-weight: 500;
}
.auto-badge {
	font-size: 0.7em;
	background: #4caf50;
	color: white;
	padding: 2px 5px;
	border-radius: 3px;
	margin-left: 5px;
	vertical-align: middle;
}
.intro {
	font-size: 1.1em;
	color: var(--eise-on-dark);
	margin-bottom: 5px;
}
.sample-credit {
	font-size: 12px;
	color: rgba(var(--eise-on-dark-rgb), 0.75);
	margin: -15px 0 20px;
}
.sample-credit a {
	color: inherit;
	text-decoration: underline;
}
.how-it-works {
	margin: 15px 0;
}
.how-it-works summary {
	cursor: pointer;
	color: #8ababa;
	font-weight: 500;
}
.how-it-works summary:hover {
	color: var(--eise-on-dark);
}
.how-it-works ul {
	margin: 10px 0;
	padding-left: 20px;
}
.how-it-works li {
	margin-bottom: 5px;
}
.try-sample-line {
	margin-top: 10px;
	margin-bottom: 0;
	font-size: 12px;
	color: #777;
	text-align: center;
}
.try-sample-link {
	color: #1a5a99 !important;
	text-decoration: none;
	white-space: nowrap;
	font-weight: 500;
}
.try-sample-link:hover {
	text-decoration: underline;
}

/* Advanced settings toggle (variant B) */
.advanced-toggle-wrapper {
	margin-top: 14px;
	text-align: left;
}
.advanced-toggle {
	background: transparent;
	border: none;
	border-radius: 0;
	color: #1a5a99;
	font: inherit;
	padding: 4px 0;
	cursor: pointer;
	text-decoration: none;
	border-bottom: 1px solid rgba(26, 90, 153, 0.3);
}
.advanced-toggle:hover {
	background: transparent;
	color: #0d3d6e;
	border-bottom-color: #0d3d6e;
}

/* ============================================================
   Stack page: settings panel + welcome column.
   Everything below is scoped to .stack-layout / .panel so the
   light-theme rules above keep working where they are still used.
   ============================================================ */

/* --- Progress block ----------------------------------------- */
/* LoadingIndicator mounts unconditionally (it listens for the bus events), so
   it can't carry .panel-section — it would paint an empty padded box on the
   file-picking screen. Give it the section's padding from the outside, and the
   hairline only when a section actually precedes it. Direct child only:
   VideoFrameProcessor nests the same component inside a .panel-section, which
   already has this padding. */
.stack-layout .panel > .loading-wrapper {
	margin-bottom: 0;
	padding: 22px 22px 20px;
}
.stack-layout .panel > .panel-section + .loading-wrapper {
	border-top: 1px solid var(--eise-panel-line);
}
/* Continues the progress block rather than starting a new section, so it
   neither repeats that block's top padding nor draws a hairline. */
.stack-layout .panel .processing-actions {
	margin-top: 0;
	padding-top: 0;
}

/* --- Drop zone --------------------------------------------- */
.panel .file-input-wrapper {
	margin-bottom: 0;
}
.panel .file-label {
	display: flex;
	flex-direction: column;
	align-items: center;
	justify-content: center;
	gap: 0;
	padding: 28px 18px;
	border: 1px dashed rgba(255, 255, 255, 0.22);
	border-radius: 8px;
	background: rgba(0, 0, 0, 0.16);
	color: var(--eise-bright);
	text-align: center;
	white-space: normal;
	overflow-wrap: anywhere;
}
.panel .file-input-wrapper:hover .file-label,
.panel .file-label:hover {
	border-color: var(--eise-gilt);
	background: rgba(217, 169, 74, 0.1);
}
/* With files chosen the zone collapses to a single filename line. */
.panel .file-input-wrapper.has-files .file-label {
	padding: 14px 16px;
	font-size: 13px;
	border-style: solid;
	border-color: var(--eise-panel-border);
}
.panel .drop-icon {
	color: #8fa9b0;
	margin-bottom: 10px;
}
.panel .drop-text {
	font-size: 14px;
	font-weight: 500;
	color: var(--eise-bright);
}
.panel .drop-sub {
	margin-top: 3px;
	font-size: 12px;
	color: var(--eise-muted-2);
}
.panel .drop-browse {
	color: var(--eise-gilt-lt);
	font-weight: 500;
}
.panel .drop-formats {
	margin-top: 12px;
	font-family: var(--eise-mono);
	font-size: 11px;
	letter-spacing: 0.05em;
	color: var(--eise-muted-2);
}
.panel .drop-privacy {
	margin-top: 6px;
	font-size: 11px;
	color: var(--eise-label);
}

/* --- Sample clip line -------------------------------------- */
.panel .try-sample-line {
	display: flex;
	align-items: center;
	justify-content: space-between;
	gap: 12px;
	flex-wrap: wrap;
	margin: 16px 0 0;
	font-size: 12px;
	color: var(--eise-muted-2);
	text-align: left;
}
.panel .try-sample-link {
	color: var(--eise-link) !important;
	font-weight: 500;
	white-space: nowrap;
	border-bottom: 1px solid rgba(143, 207, 224, 0.4);
}
.panel .try-sample-link:hover {
	color: #b7e4f2;
	text-decoration: none;
	border-bottom-color: rgba(183, 228, 242, 0.6);
}

/* --- Option rows: inline controls --------------------------- */
.opt-inline {
	display: inline-flex;
	align-items: center;
	gap: 8px;
}
.opt-inline .number-input {
	width: 52px;
}
.opt-unit {
	color: var(--eise-muted-2);
}

/* --- label/input pairs (AP size, pixfrac, …) ---------------- */
.field-grid {
	display: grid;
	grid-template-columns: 1fr auto;
	align-items: center;
	gap: 10px 12px;
	margin-top: 16px;
	padding-top: 14px;
	border-top: 1px solid var(--eise-panel-line);
}
/* That divider is there to split the grid from controls ABOVE it in the same
   section. A grid that opens a section has nothing above it to divide from,
   and the rule reads as a stray separator under the heading. The heading's own
   12px bottom margin is the spacing, same as every other section. */
.panel-label + .field-grid {
	margin-top: 0;
	padding-top: 0;
	border-top: none;
}
/* Checkbox rows inside the two-column field grid span both tracks, so they read
   as a setting for the fields below rather than as a stray label/value pair. */
.field-grid-full {
	grid-column: 1 / -1;
	margin: 0;
	font-size: 14px;
	color: var(--eise-body);
}
.field-label {
	font-size: 14px;
	color: var(--eise-body);
}
.panel .panel-check + .slider-row {
	margin-top: 14px;
}

/* --- Advanced disclosure bar -------------------------------- */
.advanced-bar {
	border-top: 1px solid var(--eise-panel-line);
}
.panel .advanced-toggle {
	display: flex;
	align-items: center;
	justify-content: space-between;
	gap: 12px;
	width: 100%;
	padding: 15px 22px;
	background: transparent;
	border: none;
	border-radius: 0;
	color: inherit;
	font: inherit;
	text-align: left;
	cursor: pointer;
}
.panel .advanced-toggle:hover {
	background: rgba(255, 255, 255, 0.03);
}
.panel .advanced-toggle .panel-label {
	margin: 0;
}
.advanced-chevron {
	display: grid;
	place-items: center;
	color: var(--eise-muted-2);
	transition: transform 140ms ease;
}
.advanced-chevron.open {
	transform: rotate(180deg);
}

/* --- Selected files / batch boxes on the dark panel --------- */
/* The file cards carry their own inset surface now, so the list sits
   straight on the panel instead of inside a second box. */
.panel .selected-files {
	margin-top: 0;
	padding: 0;
	background: none;
	border: none;
}
.panel .selected-file-item {
	align-items: flex-start;
	gap: 12px;
	padding: 12px 14px;
	margin-bottom: 8px;
	border-radius: 9px;
	background: rgba(0, 0, 0, 0.2);
	border-color: rgba(255, 255, 255, 0.1);
	color: var(--eise-body);
}
.panel .selected-file-item.is-mismatched {
	background: rgba(217, 83, 79, 0.14);
	border-color: rgba(217, 83, 79, 0.5);
}
.panel .selected-file-meta {
	flex: 1;
	min-width: 0;
}
.panel .selected-file-item .remove-btn {
	background: rgba(255, 255, 255, 0.08);
	color: var(--eise-body);
}
.panel .selected-file-item .remove-btn:hover {
	background: #D9534F;
	color: #fff;
}
.panel .memory-optimization-box {
	background: rgba(217, 169, 74, 0.08);
	border-color: rgba(217, 169, 74, 0.25);
}
.panel .optimization-hint {
	color: var(--eise-gilt-lt);
}
.panel .memory-optimization-box .checkbox-option {
	color: var(--eise-body);
	font-size: 14px;
}
.panel .lite-mode-warning {
	margin-top: 14px;
	margin-bottom: 0;
	background: rgba(217, 169, 74, 0.08);
	border-color: rgba(217, 169, 74, 0.25);
	color: var(--eise-body);
}
.panel .batch-choice-dialog {
	margin: 16px 0 0;
	background: rgba(0, 0, 0, 0.18);
	border-color: var(--eise-panel-line);
	color: var(--eise-body);
}
.panel .batch-choice-dialog h4 {
	color: var(--eise-bright);
}
.panel .batch-choice-dialog p {
	color: var(--eise-muted-2);
}
.panel .btn-text {
	color: var(--eise-muted-2);
}
.panel .btn-text:hover {
	background: transparent;
	color: var(--eise-bright);
}
/* Panel actions follow the design's gilt primary. */
.panel .btn-primary {
	background-color: var(--eise-gilt);
	color: var(--eise-ink);
}
.panel .btn-primary:hover {
	background-color: #f3d290;
	color: var(--eise-ink);
}
.panel .btn-secondary {
	background-color: rgba(255, 255, 255, 0.08);
	border: 1px solid var(--eise-panel-border);
	color: var(--eise-body);
}
.panel .btn-secondary:hover {
	background-color: rgba(255, 255, 255, 0.14);
	color: #fff;
}
.panel-inset {
	margin: 16px 22px;
}
.panel .processing-hint {
	color: var(--eise-muted-2);
}

/* --- Welcome column ----------------------------------------- */
.home-intro {
	padding-top: 6px;
}
.home-title {
	margin: 0 0 14px;
	font-size: 30px;
	line-height: 1.2;
	font-weight: 600;
	letter-spacing: -0.02em;
	color: #ffffff;
}
.home-intro .intro {
	margin: 0 0 30px;
	font-size: 15px;
	line-height: 1.65;
	color: #b7ccd2;
	text-wrap: pretty;
}
.home-intro .comparison-images {
	gap: 18px;
	margin: 0 0 18px;
	max-width: 560px;
}
.home-intro .comparison-images .arrow {
	display: grid;
	place-items: center;
	margin-bottom: 22px;
	color: var(--eise-muted);
	font-size: inherit;
}
.home-intro .comparison-figure figcaption {
	font-family: var(--eise-mono);
	font-size: 11px;
	letter-spacing: 0.06em;
	text-transform: uppercase;
	color: var(--eise-muted);
}
.home-intro .comparison-figure.is-result figcaption {
	color: var(--eise-gilt);
}
.home-intro .sample-credit {
	margin: 0 0 30px;
}
/* Body copy under each home-h2. These paragraphs carry no class, so this is
   what holds them at the body size next to the 15px lead above them. */
.home-intro > p {
	font-size: 14px;
	line-height: 1.65;
	color: #b7ccd2;
	text-wrap: pretty;
}
/* Scoped to beat .home-intro > p, which is one specificity point higher than
   a bare class and would otherwise drag the lead paragraph down to 14px. */
.home-intro .how-it-works-intro {
	margin: 0 0 26px;
	font-size: 15px;
	line-height: 1.65;
	color: #b7ccd2;
	text-wrap: pretty;
}
.spec-rows {
	margin: 0 0 34px;
	border-top: 1px solid var(--eise-panel-line);
}
.spec-row {
	display: grid;
	grid-template-columns: 150px 1fr;
	gap: 20px;
	padding: 13px 0;
	border-bottom: 1px solid var(--eise-panel-line);
}
.spec-row dt {
	font-size: 14px;
	font-weight: 600;
	color: #f1f7f8;
}
.spec-row dd {
	margin: 0;
	font-size: 14px;
	line-height: 1.55;
	color: #b7ccd2;
}
@media (max-width: 560px) {
	.spec-row {
		grid-template-columns: 1fr;
		gap: 4px;
	}
}

/* Featured community stack */
.gallery-pick {
	display: grid;
	grid-template-columns: 128px 1fr;
	gap: 18px;
	align-items: center;
	margin-bottom: 34px;
	padding: 14px;
	border-radius: 10px;
	background: rgba(255, 255, 255, 0.04);
	border: 1px solid rgba(255, 255, 255, 0.11);
	color: inherit;
	text-decoration: none;
	transition: background 140ms ease, border-color 140ms ease;
}
.gallery-pick:hover {
	background: rgba(255, 255, 255, 0.07);
	border-color: rgba(217, 169, 74, 0.4);
}
.gallery-pick-thumb {
	position: relative;
	width: 128px;
	height: 128px;
	border-radius: 8px;
	overflow: hidden;
	background: #030d13;
}
.gallery-pick-thumb img {
	width: 100%;
	height: 100%;
	object-fit: contain;
	display: block;
}
.gallery-pick-body {
	min-width: 0;
}
.gallery-pick-eyebrow {
	display: block;
	margin-bottom: 7px;
	font-family: var(--eise-mono);
	font-size: 11px;
	font-weight: 500;
	letter-spacing: 0.12em;
	text-transform: uppercase;
	color: var(--eise-gilt);
}
.gallery-pick-title {
	display: block;
	font-size: 16px;
	font-weight: 600;
	letter-spacing: -0.01em;
	color: #ffffff;
	overflow: hidden;
	text-overflow: ellipsis;
	white-space: nowrap;
}
.gallery-pick-by {
	display: block;
	margin-top: 2px;
	font-size: 14px;
	color: #8aa3ab;
}
.gallery-pick-cta {
	display: inline-flex;
	align-items: center;
	gap: 6px;
	margin-top: 12px;
	font-size: 14px;
	font-weight: 500;
	color: var(--eise-gilt-lt);
}
@media (max-width: 520px) {
	.gallery-pick {
		grid-template-columns: 1fr;
	}
	.gallery-pick-thumb {
		width: 100%;
		height: auto;
		aspect-ratio: 1;
	}
}
/* The animation pipeline block. Its paragraphs sit inside a <section>, so the
   .home-intro > p rule that holds the rest of this column at body size does not
   reach them. */
.home-anim {
	margin: 0 0 34px;
}
.home-anim p {
	margin: 0 0 18px;
	font-size: 14px;
	line-height: 1.65;
	color: #b7ccd2;
	text-wrap: pretty;
}
/* The run caps its own frames, so this only has to place it. The inner row
   carries .comparison-images for the shared figure styling, which also drags
   in the hero comparison's 560px cap above; three steps need more than that,
   and the run has its own ceiling anyway. */
.home-anim .anim-pipeline {
	margin: 0 0 14px;
}
.home-anim .anim-pipeline .pipeline-row {
	max-width: none;
}
.home-anim-link {
	margin: 0;
}
.home-anim-link a {
	display: inline-flex;
	align-items: center;
	gap: 6px;
	color: var(--eise-link);
	font-weight: 600;
	text-decoration: none;
}
.home-anim-link a:hover {
	text-decoration: underline;
}
.home-h2 {
	margin: 0 0 12px;
	font-size: 18px;
	font-weight: 600;
	letter-spacing: -0.01em;
	color: #ffffff;
}
.home-intro .home-testimonial {
	margin: 0;
	padding: 18px 22px;
	border-left: none;
	border: 1px solid var(--eise-panel-line);
	border-radius: 8px;
	background: rgba(255, 255, 255, 0.035);
}
.home-intro .home-testimonial-quote {
	margin: 0 0 10px;
	font-size: 15px;
	line-height: 1.6;
	font-style: normal;
	color: #e3eef1;
}
</style>
