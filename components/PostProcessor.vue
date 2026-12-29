<template>
<!-- Hidden file input always available for "Load another image" -->
<input
	type="file"
	ref="directFileInput"
	accept="image/*,.dng,.cr2,.cr3,.nef,.arw,.orf,.rw2,.raf,.pef,.srw,.nrw,.sr2,.srf,.mrw,.rwl,.3fr,.iiq,.x3f"
	@change="handleDirectFileSelect"
	style="display: none;"
/>

<div class="page-layout pp-layout">
	<div class="panel" :class="{ 'controls-disabled': !imageLoaded }">
		<!-- Controls always visible, but disabled when no image -->
		<div class="controls" :class="{ 'is-tabbed': tabbedControls }">
			<div class="processing-indicator" v-if="isProcessing">
				<div class="spinner"></div>
				<!-- Deconvolution is the one step long enough that a bare
				     spinner leaves you wondering whether it is stuck. -->
				<span v-if="deconvProgress > 0" class="processing-step">Deconvolving {{ Math.round(deconvProgress * 100) }}%</span>
			</div>

			<!-- Processing pipeline order (independent of the order the controls are
			     shown in): RGB Alignment → Color Balance → Auto Stretch →
			     Sharpening (wavelets, unsharp mask or deconvolution) →
			     Color Adjustments → Crop → Rotation -->

			<!-- Narrow screens only. The panel sits UNDER the image there, so all
			     four sections open at once would push the stack off the screen the
			     moment you touch a slider. One section at a time keeps the image
			     and the control you are dragging on the same screen. The strip
			     scrolls sideways because the four names do not fit a phone. -->
			<div v-if="tabbedControls" class="pp-tabs" role="tablist" aria-label="Post-processing sections">
				<button v-for="tab in controlTabs" :key="tab.key" type="button" class="pp-tab" role="tab"
					:aria-selected="activeTab === tab.key"
					:class="{ active: activeTab === tab.key }"
					@click="activeTab = tab.key">{{ tab.label }}</button>
			</div>

			<div class="panel-section color-balance-section" v-show="sectionShown('colorBalance')">
				<h4 class="panel-label">Color Balance <button type="button" class="info-icon" :aria-label="`About color balance`" :aria-expanded="openHelpSection === 'colorBalance'" @click="toggleHelp('colorBalance')"><svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><circle cx="12" cy="12" r="9" /><path d="M12 11v5.5" stroke-linecap="round" /><circle cx="12" cy="7.8" r="0.9" fill="currentColor" stroke="none" /></svg></button></h4>
				<div v-if="openHelpSection === 'colorBalance'" class="info-text panel-help">
					<p v-for="item in helpItems('colorBalance')" :key="item.term"><strong>{{ item.term }}</strong> {{ item.desc }}</p>
				</div>
				<div class="check-stack">
					<!-- Link is a sibling of the label, never a child: clicking it must
					     toggle the manual controls without flipping the checkbox. -->
					<div class="rgb-align-row">
						<label class="panel-check">
							<input type="checkbox" v-model="rgbAlignmentIsAuto" @change="onAutoAlignCheckboxChange" :disabled="isAutoAligning" />
							{{ isAutoAligning ? 'Detecting...' : 'Auto RGB Alignment' }}
						</label>
						<a href="#" class="manual-link" @click.prevent="showManualRgbControls = !showManualRgbControls">{{ showManualRgbControls ? 'hide manual' : 'manual' }}</a>
					</div>
					<label class="panel-check">
						<input type="checkbox" v-model="autoColorBalance" @change="applyProcessing" />
						Auto colors (gray world)
					</label>
					<label class="panel-check">
						<input type="checkbox" v-model="autoStretch" @change="applyProcessing" />
						Auto levels (stretch)
						<input type="number" min="0" max="100" step="5" v-model.number="autoStretchAmount" @input="applyProcessing" class="number-input stretch-input" :disabled="!autoStretch" />
						<span class="opt-unit">%</span>
					</label>
				</div>
				<div v-if="showManualRgbControls" class="manual-rgb-controls">
					<h5 style="color:blue;">Blue</h5>
					<button @click="processChromaticAberration('blue', 'y', -0.5)">↑ {{ fixedAberration.blue?.y < 0 ? Math.abs(fixedAberration.blue.y) : '' }}</button>
					<button @click="processChromaticAberration('blue', 'y', 0.5)">↓ {{ fixedAberration.blue?.y > 0 ? fixedAberration.blue.y : '' }}</button>
					<button @click="processChromaticAberration('blue', 'x', -0.5)">← {{ fixedAberration.blue?.x < 0 ? Math.abs(fixedAberration.blue.x) : '' }}</button>
					<button @click="processChromaticAberration('blue', 'x', 0.5)">→ {{ fixedAberration.blue?.x > 0 ? fixedAberration.blue.x : '' }}</button>

					<h5 style="color:red;">Red</h5>
					<button @click="processChromaticAberration('red', 'y', -0.5)">↑ {{ fixedAberration.red?.y < 0 ? Math.abs(fixedAberration.red.y) : '' }}</button>
					<button @click="processChromaticAberration('red', 'y', 0.5)">↓ {{ fixedAberration.red?.y > 0 ? fixedAberration.red.y : '' }}</button>
					<button @click="processChromaticAberration('red', 'x', -0.5)">← {{ fixedAberration.red?.x < 0 ? Math.abs(fixedAberration.red.x) : '' }}</button>
					<button @click="processChromaticAberration('red', 'x', 0.5)">→ {{ fixedAberration.red?.x > 0 ? fixedAberration.red.x : '' }}</button>
				</div>
			</div>

			<div class="panel-section sharpening-frame" v-show="sectionShown('sharpening')">
				<div class="sharpen-head">
					<h4 class="panel-label">Sharpening <button type="button" class="info-icon" :aria-label="`About sharpening`" :aria-expanded="openHelpSection === 'sharpening'" @click="toggleHelp('sharpening')"><svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><circle cx="12" cy="12" r="9" /><path d="M12 11v5.5" stroke-linecap="round" /><circle cx="12" cy="7.8" r="0.9" fill="currentColor" stroke="none" /></svg></button></h4>
					<label v-if="!simpleSharpenOnly" class="panel-check sharpen-advanced">
						<input type="checkbox" v-model="advancedSharpen" @change="applyProcessing" />
						<span>Advanced</span>
					</label>
				</div>
				<div v-if="openHelpSection === 'sharpening'" class="info-text panel-help sharpening-info">
					<p v-for="item in helpItems('sharpening')" :key="item.term"><strong>{{ item.term }}</strong> {{ item.desc }}</p>
				</div>
				<div class="seg-group sharpening-tabs" v-if="!advancedSharpen && !simpleSharpenOnly">
					<button class="seg-btn" :class="{ active: sharpeningMethod === 'wavelets' }" @click="setSharpeningMethod('wavelets')">Wavelets</button>
					<button class="seg-btn" :class="{ active: sharpeningMethod === 'usm' }" @click="setSharpeningMethod('usm')">Unsharp Mask</button>
					<button v-if="deconvSupported" class="seg-btn" :class="{ active: sharpeningMethod === 'deconv' }" @click="setSharpeningMethod('deconv')">Deconv</button>
					<button class="seg-btn seg-icon" :class="{ active: sharpeningMethod === 'none' }" @click="setSharpeningMethod('none')" title="No sharpening" aria-label="No sharpening">
						<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><circle cx="12" cy="12" r="8.5" /><path d="M6 18 18 6" stroke-linecap="round" /></svg>
					</button>
				</div>

				<!-- Deconvolution has no luminance-only mode: it solves each
				     channel against its own PSF, which is the point of it. -->
				<label v-if="simpleSharpenOnly || (!advancedSharpen && (sharpeningMethod === 'wavelets' || sharpeningMethod === 'usm'))" class="panel-check luminance-only-option">
					<input type="checkbox" v-model="sharpenLuminanceOnly" @change="applyProcessing" />
					<span>Luminance only <span class="check-hint">(reduces color noise)</span></span>
				</label>

				<h5 class="band-head" v-if="!simpleSharpenOnly && advancedSharpen && deconvSupported">Deconvolution</h5>
				<div class="slider-row sharpening-content" v-if="!simpleSharpenOnly && (advancedSharpen ? deconvSupported : sharpeningMethod === 'deconv')">
					<label for="deconv-radius">PSF size</label>
					<input id="deconv-radius" type="range" min="0" max="8" step="0.1" v-model="deconvRadius" @input="applyProcessing"/>
					<span class="panel-value">{{ deconvRadius > 0 ? deconvRadius : 'Off' }}</span>
					<label for="deconv-iterations">Iterations</label>
					<input id="deconv-iterations" type="range" min="1" max="50" step="1" v-model="deconvIterations" :disabled="deconvRadius <= 0" @input="applyProcessing"/>
					<span class="panel-value">{{ deconvIterations }}</span>
				</div>

				<div class="slider-row sharpening-content" v-if="!simpleSharpenOnly && !advancedSharpen && sharpeningMethod === 'usm'">
					<label for="usm-radius">Radius</label>
					<input id="usm-radius" type="range" min="0.5" max="10" step="0.1" v-model="usmRadius" @input="applyProcessing"/>
					<span class="panel-value">{{ usmRadius }}</span>
					<label for="usm-amount">Amount</label>
					<input id="usm-amount" type="range" min="0" max="20" step="0.1" v-model="usmAmount" @input="applyProcessing"/>
					<span class="panel-value">{{ usmAmount }}</span>
					<label for="usm-threshold">Threshold</label>
					<input id="usm-threshold" type="range" min="0" max="50" step="1" v-model="usmThreshold" @input="applyProcessing"/>
					<span class="panel-value">{{ usmThreshold }}</span>
				</div>

				<div class="slider-row sharpening-content" v-if="simpleSharpenOnly || (!advancedSharpen && sharpeningMethod === 'wavelets')">
					<label for="wav-radius">Radius</label>
					<input id="wav-radius" type="range" min="0" max="5" step="0.1" v-model="waveletsRadius" @input="applyProcessing"/>
					<span class="panel-value">{{ waveletsRadius }}</span>
					<label for="wav-amount">Amount</label>
					<input id="wav-amount" type="range" min="0" max="50" step="0.1" v-model="waveletsAmount" @input="applyProcessing"/>
					<span class="panel-value">{{ waveletsAmount }}</span>
					<label for="wav-denoise">Denoise</label>
					<input id="wav-denoise" type="range" min="0" max="50" step="1" v-model="postNoiseReduction" @input="applyProcessing"/>
					<span class="panel-value">{{ postNoiseReduction > 0 ? postNoiseReduction : 'Off' }}</span>
				</div>

				<template v-if="advancedSharpen && !simpleSharpenOnly">
					<div class="band-head-row">
						<h5 class="band-head">Band sharpening</h5>
						<button type="button" class="band-reset" @click="resetBands">Reset</button>
					</div>

					<label class="panel-check luminance-only-option band-lum">
						<input type="checkbox" v-model="sharpenLuminanceOnly" @change="applyProcessing" />
						<span>Luminance only <span class="check-hint">(reduces color noise)</span></span>
					</label>

					<div class="band-row">
						<div class="band-axis">
							<span class="band-axis-title">gain</span>
							<div class="band-axis-scale">
								<span v-for="t in gainTicks" :key="t.g" class="band-tick"
									:class="{ unity: t.g === 1 }" :style="{ top: t.top }">{{ t.label }}</span>
							</div>
						</div>
						<div v-for="(g, k) in waveletGains" :key="k" class="band-col"
							:class="{ selected: selectedBand === k }" @click="selectedBand = k">
							<input class="band-fader" type="range" min="0" max="1000" step="1"
								:value="gainToTravel(g)"
								@input="setBandGain(k, $event.target.value)"
								:aria-label="`Band ${k} gain, ${BAND_SCALES[k]} pixel detail`" />
							<span class="band-val" :class="{ neutral: g === 1 }">{{ formatGain(g) }}</span>
							<span class="band-px" :class="{ floored: waveletFloors[k] > 0 }">{{ BAND_SCALES[k] }}</span>
						</div>
					</div>

					<div class="slider-row band-floor-row">
						<label for="band-floor">Noise floor</label>
						<input id="band-floor" type="range" min="0" max="3" step="0.1"
							:value="waveletFloors[selectedBand]"
							@input="setBandFloor($event.target.value)" />
						<span class="panel-value">{{ waveletFloors[selectedBand] > 0 ? waveletFloors[selectedBand].toFixed(1) + 'σ' : 'Off' }}</span>
					</div>
					<p class="band-hint">
						Band {{ selectedBand }}, {{ BAND_SCALES[selectedBand] }} px. Detail smaller than the
						floor is removed before the gain, so a band can be boosted without its grain.
					</p>

					<div class="slider-row band-denoise-row">
						<label for="band-denoise">Denoise</label>
						<input id="band-denoise" type="range" min="0" max="50" step="1" v-model="postNoiseReduction" @input="applyProcessing"/>
						<span class="panel-value">{{ postNoiseReduction > 0 ? postNoiseReduction : 'Off' }}</span>
					</div>
					<p class="band-hint">
						Softens the whole image at the end. Try the band floors first, they take the
						grain out without touching the detail you kept.
					</p>
				</template>
			</div>

			<div class="panel-section" v-show="sectionShown('colorAdjustments')">
				<h4 class="panel-label">Color Adjustments <button type="button" class="info-icon" :aria-label="`About color adjustments`" :aria-expanded="openHelpSection === 'colorAdjustments'" @click="toggleHelp('colorAdjustments')"><svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><circle cx="12" cy="12" r="9" /><path d="M12 11v5.5" stroke-linecap="round" /><circle cx="12" cy="7.8" r="0.9" fill="currentColor" stroke="none" /></svg></button></h4>
				<div v-if="openHelpSection === 'colorAdjustments'" class="info-text panel-help">
					<p v-for="item in helpItems('colorAdjustments')" :key="item.term"><strong>{{ item.term }}</strong> {{ item.desc }}</p>
				</div>
				<div class="slider-row">
					<label for="pp-gain">Gain</label>
					<input id="pp-gain" type="range" min="0.5" max="3" step="0.01" v-model="gain" @input="applyProcessing"/>
					<span class="panel-value">{{ gain }}</span>
					<label for="pp-gamma">Gamma</label>
					<input id="pp-gamma" type="range" min="0.3" max="3" step="0.01" v-model="gamma" @input="applyProcessing"/>
					<span class="panel-value">{{ gamma }}</span>
					<label for="pp-contrast">Contrast</label>
					<input id="pp-contrast" type="range" min="0.5" max="2" step="0.01" v-model="contrast" @input="applyProcessing"/>
					<span class="panel-value">{{ contrast }}</span>
					<label for="pp-vibrance">Vibrance</label>
					<input id="pp-vibrance" type="range" min="-1" max="2" step="0.01" v-model="vibrance" @input="applyProcessing"/>
					<span class="panel-value">{{ vibrance }}</span>
					<label for="pp-saturation">Saturation</label>
					<input id="pp-saturation" type="range" min="0" max="2" step="0.01" v-model="saturation" @input="applyProcessing"/>
					<span class="panel-value">{{ saturation }}</span>
				</div>
				<div class="field-row">
					<label for="pp-sat-repeats">Saturation repeats</label>
					<input id="pp-sat-repeats" type="number" min="1" max="10" v-model.number="saturationRepeats" @input="applyProcessing" class="number-input"/>
				</div>
			</div>

			<!-- Crop, edge mask and rotation are one section: all three change the
			     frame rather than the pixels inside it, and three one-line sections
			     in a row read as leftovers. Crop + edge mask share one row to save
			     vertical space (per design); either group spans the full width
			     while its editing mode is active, so the hint text and
			     Apply/Cancel are not squeezed into a half. -->
			<div class="panel-section geometry-section" v-show="sectionShown('geometry')">
				<h4 class="panel-label">Crop &amp; Rotation <button type="button" class="info-icon" :aria-label="`About crop and rotation`" :aria-expanded="openHelpSection === 'geometry'" @click="toggleHelp('geometry')"><svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><circle cx="12" cy="12" r="9" /><path d="M12 11v5.5" stroke-linecap="round" /><circle cx="12" cy="7.8" r="0.9" fill="currentColor" stroke="none" /></svg></button></h4>
				<div v-if="openHelpSection === 'geometry'" class="info-text panel-help">
					<p v-for="item in helpItems('geometry')" :key="item.term"><strong>{{ item.term }}</strong> {{ item.desc }}</p>
				</div>
				<div class="tool-duo">
					<div class="crop-controls" :class="{ 'is-active': cropMode }">
						<button v-if="!cropMode" class="panel-btn" @click="startCropMode">Select crop area</button>
						<button v-if="!cropMode && canUndoCrop" class="panel-btn undo-crop" @click="undoCrop">Undo crop</button>
						<template v-if="cropMode">
							<span class="crop-hint">Click and drag on the image to select area</span>
							<button class="btn-primary" @click="applyCrop" :disabled="!cropSelection">Apply crop</button>
							<button class="panel-btn cancel-crop" @click="cancelCrop">Cancel</button>
						</template>
					</div>
					<div class="edge-mask-controls" :class="{ 'is-active': edgeMaskMode }">
						<button v-if="!edgeMaskMode && !edgeMaskEnabled" class="panel-btn" @click="startEdgeMaskMode">Add edge mask</button>
						<button v-if="!edgeMaskMode && edgeMaskEnabled" class="panel-btn" @click="startEdgeMaskMode">Edit edge mask</button>
						<button v-if="!edgeMaskMode && edgeMaskEnabled" class="panel-btn remove-mask" @click="removeEdgeMask">Remove</button>
						<template v-if="edgeMaskMode">
							<span class="edge-mask-hint">Drag circle to move, drag edge to resize</span>
							<button class="btn-primary" @click="applyEdgeMask">Apply</button>
							<button class="panel-btn cancel-mask" @click="cancelEdgeMask">Cancel</button>
						</template>
					</div>
				</div>

				<div class="slider-row rotation-row">
					<label for="pp-rotation">Rotation</label>
					<input id="pp-rotation" type="range" min="-180" max="180" step="0.1" v-model.number="rotation" @input="previewRotation" @change="applyRotation" />
					<span class="panel-value">{{ rotation }}°</span>
				</div>
				<button v-if="rotation !== 0 || hasAppliedRotation" class="panel-btn reset-rotation" @click="resetRotation">Reset</button>
			</div>

		</div>
	</div>
	<div class="content">
		<!-- Intro with file select when no image loaded -->
		<div v-if="!imageLoaded" class="intro-content">
			<div class="file-input-wrapper pp-picker">
				<input
					type="file"
					accept="image/*,.dng,.cr2,.cr3,.nef,.arw,.orf,.rw2,.raf,.pef,.srw,.nrw,.sr2,.srf,.mrw,.rwl,.3fr,.iiq,.x3f"
					id="post-processor-file-input"
					@change="handleDirectFileSelect"
				/>
				<label for="post-processor-file-input" class="file-label pp-picker-label">
					<svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="#d9a94a" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 16V4m0 0L7.5 8.5M12 4l4.5 4.5" /><path d="M4 15v3a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-3" /></svg>
					Select image to process
				</label>
				<p class="supported-formats">PNG · TIFF · JPEG</p>
			</div>

			<div class="pp-intro-copy">
				<h1>Post processor</h1>
				<p class="pp-lede">The post-processor helps you bring out detail in your astrophotography. When a stack is finished this post processor will open the resulting image, but you can also load a previous stacked image here directly. All processing runs locally in your browser.</p>

				<div class="pp-features-label">Features</div>
				<dl class="spec-rows pp-features">
					<div v-for="section in visibleHelpSections" :key="section.key" class="spec-row">
						<dt>{{ section.title }}</dt>
						<dd>
							<span v-if="section.summary" class="pp-feature-summary">{{ section.summary }}</span>
							<!-- The same sentences the ⓘ and the Help popup show. This is
							     the only page a search engine or an AI crawler ever sees,
							     so the documentation lives here rather than behind a
							     click. -->
							<span v-for="item in section.items" :key="item.term" class="pp-feature-item"><strong>{{ item.term }}</strong> {{ item.desc }}</span>
						</dd>
					</div>
				</dl>
			</div>
		</div>
		<template v-else>
			<ZoomableCanvas ref="zoomableCanvasRef" id="postProcessCanvas" @canvasReady="handleCanvasReady" :disableDrag="cropMode || edgeMaskMode" :previewRotation="previewRotationAngle">
				<!-- Dropped on a phone: the name of the file is in the export
				     dialog and in the tab title, and this line costs a row of the
				     bar that sits between you and the image. -->
				<template #info v-if="sourceFile && !hideFileName">
					<FileMetaCard :file="sourceFile" :profile="sourceColorProfile" flat inline />
				</template>
				<!-- Filled by BatchPostProcessor when there is a set to step
				     through. Passed on only when there is one, so the row it
				     shares with the filename can disappear with it. -->
				<template #nav v-if="$slots.nav">
					<slot name="nav"></slot>
				</template>
				<template #overlay>
					<span v-if="isLoadingImage" class="loading-inline">
						<span class="spinner"></span> Loading image...
					</span>
					<!-- Long-running status from a parent (exporting a whole set).
					     Floats over the canvas so it cannot reflow the page every
					     time it appears and disappears. -->
					<slot name="status"></slot>
				</template>
				<!-- Second row. Feedback claims the left edge, where nothing
				     competes for the eye; Publish and Export keep the right, where
				     the hand already goes. The two groups never fight for width
				     because they sit at opposite ends of their own row. -->
				<template #actions>
					<div class="toolbar-feedback">
						<!-- Shown rated rather than hidden once a rating is in: a
						     button that vanishes reads as a bug, and the stars are
						     a receipt that the rating was received. -->
						<button
							v-if="canGiveFeedback && !compactToolbar"
							class="btn-primary btn-rate"
							:class="{ 'is-rated': currentJobRating }"
							:disabled="!!currentJobRating"
							:title="currentJobRating ? `You rated this stack ${currentJobRating} out of 5` : 'Rate this stack'"
							@click="openFeedback('rate', 'toolbar')">
							<span v-if="currentJobRating" class="btn-icon rated-stars">{{ '★'.repeat(currentJobRating) }}</span>
							<span v-else class="btn-icon">★</span>
							<span>{{ currentJobRating ? 'Rated' : 'Rate' }}</span>
						</button>
						<button
							v-if="canGiveFeedback"
							class="btn-primary btn-report"
							:class="{ 'needs-attention': stackBrightness?.verdict }"
							title="Something wrong with this stack?"
							@click="openFeedback('report', 'manual')">
							<span class="btn-icon">⚑</span>
							<!-- "Report" alone on the narrowest phones: with the full
							     label the bar needs 400px and wraps to two rows below
							     that. -->
							<span>Report<span class="report-qualifier"> bad stack</span></span>
						</button>
					</div>
					<div class="toolbar-actions">
						<button v-if="!compactToolbar" class="btn-primary btn-publish" @click="openPublishModal('toolbar')" title="Add this stack to the Eise Gallery">
							<span class="btn-icon btn-icon-plus">+</span>
							<span>Add to gallery</span>
						</button>
						<!-- One button, one modal. Set-wide exports used to hang off a
						     chevron here; they are tabs inside the Export popup now. -->
						<button class="btn-primary btn-export" @click="openExportPopup">
							<span class="btn-icon">⬇</span>
							<span>Export</span>
						</button>
						<div class="kebab-menu">
							<button class="kebab-btn" @click="showKebabMenu = !showKebabMenu" title="More options">
								⋮
							</button>
							<div v-if="showKebabMenu" class="kebab-backdrop" @click="showKebabMenu = false"></div>
							<div v-if="showKebabMenu" class="kebab-dropdown">
								<!-- Same two buttons as the bar on a wider screen, and the
								     same trigger name in the tracking, so the funnel does
								     not split by screen size. -->
								<template v-if="compactToolbar">
									<button v-if="canGiveFeedback" :disabled="!!currentJobRating"
										@click="showKebabMenu = false; openFeedback('rate', 'toolbar')">
										{{ currentJobRating ? `Rated ${'★'.repeat(currentJobRating)}` : 'Rate this stack' }}
									</button>
									<button @click="showKebabMenu = false; openPublishModal('toolbar')">Add to gallery</button>
								</template>
								<button @click="showHelpPopup = true; showKebabMenu = false">Post Processor Help</button>
								<button @click="loadAnotherImage">Load another image</button>
								<button @click="startNewStack">Start new stack</button>
								<button @click="closePostProcessor">Close Post Processor</button>
							</div>
						</div>
					</div>
				</template>
			</ZoomableCanvas>
		</template>
	</div>

	<!-- Export Popup -->
	<div v-if="showExportPopup" class="export-popup-overlay" @click.self="showExportPopup = false">
		<div class="export-popup" role="dialog" aria-label="Export">
			<div class="modal-head">
				<div class="modal-head-text">
					<h3>Export</h3>
					<p class="popup-intro">{{ exportIntro }}</p>
				</div>
				<PopupCloseButton @click="showExportPopup = false" />
			</div>

			<!-- Only a set that can actually become a video gets tabs. A single
			     image, or a set with no encoder, keeps the plain one-pane modal. -->
			<div v-if="$slots['export-video-media']" class="export-tabs" role="tablist">
				<button type="button" class="export-tab" role="tab" :aria-selected="exportTab === 'images'"
					:class="{ active: exportTab === 'images' }" @click="setExportTab('images')">
					Separate images
				</button>
				<button type="button" class="export-tab" role="tab" :aria-selected="exportTab === 'video'"
					:class="{ active: exportTab === 'video' }" @click="setExportTab('video')">
					Rotation video
				</button>
			</div>

			<div class="modal-grid">
				<div class="modal-media">
					<!-- The video tab brings its own preview: the set playing as it
					     will be encoded, which is the only thing worth looking at
					     while deciding to export it. -->
					<slot v-if="exportTab === 'video'" name="export-video-media"></slot>
					<template v-else>
						<!-- The whole image while you pick a filename, swapped for the
						     1:1 crop pair once you open the size panel: that comparison
						     is the only reason to look closely at pixels here. -->
						<div v-if="!sizeOpen" class="export-preview-frame">
							<canvas ref="exportPreviewCanvas"></canvas>
						</div>
						<template v-else>
							<div class="resize-preview">
								<div class="preview-cell">
									<div class="preview-label">Original (100%)</div>
									<div class="preview-canvas-box">
										<canvas ref="previewOriginalCanvas" @mousedown="onPreviewMouseDown('left', $event)"></canvas>
									</div>
								</div>
								<div class="preview-cell">
									<div class="preview-label">Output (<span class="preview-label-pct">{{ exportResizePercent }}%</span>)</div>
									<div class="preview-canvas-box">
										<canvas ref="previewResizedCanvas" @mousedown="onPreviewMouseDown('right', $event)"></canvas>
									</div>
								</div>
							</div>
							<p class="preview-hint">Drag either preview to pan.</p>
						</template>
					</template>
				</div>

				<div class="modal-controls">
					<slot v-if="exportTab === 'video'" name="export-video-controls"></slot>
					<template v-else>
						<!-- A set exports by its own filenames, at full size, so the
						     controls for exporting the one image on screen only earn
						     their space when there is no set behind them. -->
						<template v-if="!$slots['export-batch']">
							<label class="field">
								<span class="field-label">Filename</span>
								<!-- No extension chip here, unlike the mockup. Each export appends
								     its own suffix to this base name (_processed.png,
								     _processed_16bit.png, _unprocessed.png, _cropped.ser,
								     _comparison.mp4), so a fixed ".png" would misname four of the
								     five and claim the SER and video exports were PNGs. -->
								<span class="filename-input">
									<input type="text" v-model="exportFilename" @keydown.enter="downloadCanvasAsPNG" />
								</span>
							</label>

							<div class="field">
								<div class="field-row">
									<span class="field-label">Output size</span>
									<span class="size-value">{{ exportResizePercent }}%</span>
									<button type="button" class="size-toggle" @click="sizeOpen = !sizeOpen">
										{{ sizeOpen ? 'Done' : 'Optimize size for sharpness' }}
									</button>
								</div>
								<div v-if="sizeOpen" class="size-panel">
									<p v-if="exportResizeSuggestion" class="size-hint">
										For optimal sharpness (limb ~{{ exportResizeSuggestion.edgeWidth.toFixed(1) }} px)
									</p>
									<div class="size-controls">
										<div class="preset-group">
											<button v-for="p in sizePresets" :key="p.label" type="button"
												class="preset-btn" :class="{ active: exportResizePercent === p.pct }"
												@click="exportResizePercent = p.pct">
												<span class="preset-pct">{{ p.pct }}%</span>
												<span class="preset-label">{{ p.label }}</span>
											</button>
										</div>
										<span class="custom-size">
											<input type="number" min="10" max="100" step="5" aria-label="Custom output size"
												v-model.number="exportResizePercent" />
											<span class="custom-size-unit">%</span>
										</span>
									</div>
								</div>
							</div>

							<div class="field">
								<div class="field-row">
									<span class="field-label">Export</span>
									<button type="button" class="help-toggle" :class="{ active: exportHelp }"
										aria-label="About export options" @click="exportHelp = !exportHelp">
										<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="12" cy="12" r="9" /><path d="M12 11v5.5" stroke-linecap="round" /><circle cx="12" cy="7.8" r="0.9" fill="currentColor" stroke="none" /></svg>
									</button>
								</div>
								<div v-if="exportHelp" class="export-help">
									<p><strong>PNG 16-bit:</strong> Maximum precision, with all your Post Processor adjustments. Best for further editing in other apps.</p>
									<p><strong>PNG 8-bit:</strong> Smaller file with your adjustments applied. Displays anywhere.</p>
									<p><strong>PNG 16-bit unprocessed:</strong> The plain stack result, without any sharpening or color adjustments.</p>
								</div>
								<div class="export-buttons">
									<button class="export-option" @click="downloadUnprocessedPNG">
										<svg class="dl-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 4v11m0 0-4.5-4.5M12 15l4.5-4.5M4 19h16" /></svg>
										PNG 16-bit unprocessed
									</button>
									<button class="export-option" :class="{ primary: !sharpenedImage16 }" @click="downloadCanvasAsPNG">
										<svg class="dl-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 4v11m0 0-4.5-4.5M12 15l4.5-4.5M4 19h16" /></svg>
										PNG 8-bit
									</button>
									<button v-if="sharpenedImage16" class="export-option primary" @click="download16BitProcessedPNG">
										<svg class="dl-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 4v11m0 0-4.5-4.5M12 15l4.5-4.5M4 19h16" /></svg>
										PNG 16-bit
									</button>
									<button v-if="props.croppedSerData" class="export-option" @click="downloadCroppedSer">
										<svg class="dl-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 4v11m0 0-4.5-4.5M12 15l4.5-4.5M4 19h16" /></svg>
										Cropped SER ({{ props.croppedSerData.cropSize }}x{{ props.croppedSerData.cropSize }})
									</button>
								</div>
							</div>
						</template>

						<!-- Whatever holds the set contributes its own exports here: all
						     stacks at once, and the folder they land in. -->
						<slot name="export-batch"></slot>

											</template>

					<!-- Three asks, one card, ordered by how much they cost the
					     person reading: a rating is one click, the gallery is a form,
					     the coffee leaves the site. Outside the branch above because
					     they belong to every way out of this modal, not just to the
					     PNG buttons. The surface is the export options' own inset,
					     not a tinted banner - it belongs to the modal rather than
					     advertising at the bottom of it - and the only gold in it is
					     the stars, which is what makes them the thing you notice. -->
					<div class="after-export">
						<div v-if="canGiveFeedback" class="after-export-row">
							<div class="after-export-copy">
								<strong>How do you like this stack?</strong>
								<span v-if="currentJobRating">Thanks for rating.</span>
							</div>
							<!-- Already rated: the stars become a receipt, not a
							     control. Nothing to click, nothing to change. -->
							<div v-if="currentJobRating" class="after-export-stars is-rated" :aria-label="`You rated this stack ${currentJobRating} out of 5`">
								<span v-for="n in 5" :key="n" class="star-glyph" :class="{ filled: n <= currentJobRating }">★</span>
							</div>
							<div v-else class="after-export-stars" role="group" aria-label="Rate this stack">
								<button v-for="n in 5" :key="n"
									type="button"
									class="star-glyph star-btn-inline"
									:class="{ filled: n <= exportHoverRating }"
									:aria-label="`${n} star${n === 1 ? '' : 's'}`"
									@mouseenter="exportHoverRating = n"
									@mouseleave="exportHoverRating = 0"
									@focus="exportHoverRating = n"
									@blur="exportHoverRating = 0"
									@click="rateFromExport(n)">★</button>
							</div>
						</div>
						<div class="after-export-row">
							<div class="after-export-copy">
								<strong>Proud of it?</strong>
								<span>Show it to other astrophotographers in the Eise Gallery.</span>
							</div>
							<button class="btn-publish" @click="openPublishModal('export_popup')">
								<span class="btn-icon btn-icon-plus">+</span>
								Add to gallery
							</button>
						</div>
						<!-- beacon.js auto-tracks outbound clicks, so this needs no
						     handler to show up as a coffee click from
						     /post-processor. -->
						<div class="after-export-row">
							<div class="after-export-copy">
								<strong>Happy with the quality?</strong>
								<span>Please consider donating</span>
							</div>
							<a class="eise-cta" href="https://buymeacoffee.com/timing" target="_blank" rel="noopener">Buy me a coffee</a>
						</div>
					</div>

					<!-- Outside both branches on purpose: it belongs to every way out
					     of this modal, not just to the PNG buttons it used to sit
					     under. The asks that used to share this line are rows in the
					     card above now. -->
					<p class="share-note">
						If you share this, a mention of Eise.app is appreciated.
					</p>
				</div>
			</div>
		</div>
	</div>

	<!-- Help popup. The same sentences as the ⓘ next to each section heading,
	     from the same list, so the two can never drift apart. -->
	<div v-if="showHelpPopup" class="help-popup-overlay" @click.self="showHelpPopup = false">
		<div class="help-popup" role="dialog" aria-label="Post Processor Help">
			<div class="modal-head">
				<div class="modal-head-text">
					<h3>Post Processor Help</h3>
				</div>
				<PopupCloseButton @click="showHelpPopup = false" />
			</div>
			<div class="help-body">
				<section v-for="section in visibleHelpSections" :key="section.key" class="help-section">
					<h4>{{ section.title }}</h4>
					<p v-for="item in section.items" :key="item.term" class="help-item"><strong>{{ item.term }}</strong> {{ item.desc }}</p>
				</section>
			</div>
		</div>
	</div>

	<!-- Welcome screen. Opens once when a finished stack arrives, because
	     plenty of images leave here unstretched: the controls on the left are
	     never touched, so the popup names the four worth trying and offers to
	     switch the two automatic ones on. -->
	<div v-if="showWelcome" class="welcome-overlay" @click.self="closeWelcome('dismiss')">
		<div class="welcome-popup" role="dialog" aria-label="Your stack is finished">
			<div class="modal-head">
				<div class="modal-head-text">
					<h3>Your stack is finished</h3>
					<p class="popup-intro">
						Now it's time to improve colors and to sharpen your image even more.
						I recommend to at least try the following features: Auto colors,
						Auto levels, Wavelet sharpening and Saturation. To kick things off,
						I can already turn on Auto colors and levels for you.
					</p>
				</div>
				<PopupCloseButton @click="closeWelcome('dismiss')" />
			</div>
			<div class="welcome-actions">
				<button class="btn-secondary" @click="closeWelcome('close')">Close this screen</button>
				<button class="btn-primary" @click="enableAutoFromWelcome">Turn on auto colors and levels</button>
			</div>
			<label class="welcome-dont-show">
				<input type="checkbox" v-model="welcomeDontShowAgain" />
				Do not show this again
			</label>
		</div>
	</div>

	<!-- One form behind both buttons, and behind the popup that opens by
	     itself on a black stack. See StackFeedbackModal.vue. -->
	<StackFeedbackModal
		v-if="feedbackKind"
		:kind="feedbackKind"
		:trigger="feedbackTrigger"
		:brightness="stackBrightness"
		:image="stackImageBlob"
		:initial-rating="feedbackInitialRating"
		@close="feedbackKind = null; feedbackInitialRating = 0"
		@submitted="onFeedbackSubmitted"
	/>

	<PublishModal
		v-if="showPublishModal"
		:canvas="publishCanvas"
		:metadata="publishMetadata"
		:from-export="publishFromExport"
		@close="showPublishModal = false"
		@back="onPublishBack"
	/>

</div>
</template>

<script setup>
import { ref, onMounted, watch, defineProps, reactive, onUnmounted, computed, nextTick, inject, useSlots } from 'vue';
import debounce from 'lodash/debounce';
import { adjustGain, adjustGainMultiply, cvMatToImageData } from '@/utils/sobel.js'
import { waveletBandsGPU } from '@/utils/waveletGPU.js';
import { deconvolveGPU, isDeconvGPUAvailable } from '@/utils/deconvGPU.js'
import { Image16 } from '@/utils/Image16.js'
import { estimateOversampling } from '@/utils/estimateOversampling.js'
import { initWebGL2, processWithWebGL2, isWebGL2Available, disposeWebGL2, blurWithWebGL2 } from '@/utils/webgl2Processor.js'
import { download16BitPNG, decodePNG } from '@/utils/png16Encoder.js'
import { readImageMetadata, writePngMetadataToBlob } from '@/utils/pngMetadata.js'
import { buildEiseMetadata, describeMetadata } from '@/utils/eiseMetadata.js'
import { decodeTIFF } from '@/utils/tiffDecoder.js'
import { measureStackBrightness, describeStackBrightness } from '@/utils/stackBrightness.js'
import ZoomableCanvas from '@/components/ZoomableCanvas.vue';
import FileMetaCard from '@/components/FileMetaCard.vue';
import PublishModal from '@/components/PublishModal.vue';
import PopupCloseButton from '@/components/PopupCloseButton.vue';
import StackFeedbackModal from '@/components/StackFeedbackModal.vue';
import { useTracking } from '@/composables/useTracking';
import { useProcessingState } from '@/composables/useProcessingState';
import { useComparisonExport } from '@/composables/useComparisonExport';
import { useFeedback } from '@/composables/useFeedback';
import { useWorkerUrl } from '@/composables/useWorkerUrl';
import { useEventBus } from '@/composables/eventBus';
import { useStackLogTelemetry } from '@/composables/useStackLogTelemetry';
import {
	detectImageFormat,
	decodeHeicToBlob,
	useDirectImageLoad,
} from '@/composables/useDirectImageLoad';

// Lite mode: deconvolution disabled (too slow on CPU)
const liteMode = inject('liteMode', ref(false));

// For direct image loading when arriving on this page without a file
const selectedFile = inject('selectedFile', ref(null));
// Same refs the page binds to our props. Needed here because opening a file
// from inside the post-processor has to disown the previous stack's buffers;
// see nameThisFile below.
const stackedFloat32Data = inject('stackedFloat32Data', ref(null));
const stackedImageDimensions = inject('stackedImageDimensions', ref(null));
const directFileInput = ref(null);

const { track } = useTracking();
const { addLog } = useEventBus();
const { getLogTail } = useStackLogTelemetry();
const { openFeedbackAfterDownload } = useFeedback();
const { inputFilename, getInputFilename, getOutputFilename, getStackJobId, getTrackingContext, sourceFile, sourceColorProfile, setSourceFile, setSourceColorProfile, getStackSettings, clearStackSettings } = useProcessingState();
const { workerUrl } = useWorkerUrl();
const { captureProcessedImage, canExport, generateComparisonVideo, getExportStatus } = useComparisonExport();
const { trackPostOpen, trackPostFailed } = useDirectImageLoad();

// Comparison video export state
const isExportingVideo = ref(false);
const exportProgress = ref('');

// Export popup state
const showExportPopup = ref(false);
const exportFilename = ref('');
const exportResizePercent = ref(100);
const exportResizeSuggestion = ref(null); // { suggestedPercent, edgeWidth, sampleCount, strongestEdge }
const previewOriginalCanvas = ref(null);
const previewResizedCanvas = ref(null);
const previewCenter = ref({ x: 0, y: 0 }); // in original image coordinates
let previewDragState = null;
// Output size starts collapsed: most exports are 100%, and the crop comparison
// only earns the space once someone is actually weighing a downscale.
const sizeOpen = ref(false);
const exportHelp = ref(false);
const exportPreviewCanvas = ref(null);

// The three sharpness targets, plus 100% so "leave it alone" is a button rather
// than a thing you have to type. Without a suggestion (no edge found, or no
// 16-bit source) only the 100% entry is offered.
//
// Deduped by percentage: an image that is not oversampled has all three targets
// clamp to 100, and four identical buttons that all highlight at once read as a
// bug rather than as "there is nothing to gain here".
const sizePresets = computed(() => {
	const s = exportResizeSuggestion.value;
	const byPct = new Map();
	if (s) {
		byPct.set(s.suggestions.aggressive, 'aggressive');
		byPct.set(s.suggestions.balanced, 'balanced');
		byPct.set(s.suggestions.conservative, 'conservative');
	}
	// Set last so 100 always reads "original", even when a suggestion clamped
	// there too. Keyed by percentage, so collapsed targets merge into one button.
	byPct.set(100, 'original');
	return [...byPct.entries()]
		.map(([pct, label]) => ({ pct, label }))
		.sort((a, b) => a.pct - b.pct);
});
const showKebabMenu = ref(false);
const showHelpPopup = ref(false);
// Set-wide exports (every stack at once, a video of the set) come from whoever
// holds the set, which is BatchPostProcessor. A single image fills none of
// these slots and gets the plain one-pane modal it always had.
const slots = useSlots();
const exportTab = ref('images');
const exportIntro = computed(() => {
	if (exportTab.value === 'video') {
		return 'Turn the whole set into a short looping MP4. The frames play in order and then back again, so a rotating planet reads as one continuous turn.';
	}
	if (slots['export-batch']) {
		return 'Save every stack in the set as a 16-bit PNG. Pick a folder to write them into, or let them download one after another.';
	}
	return 'Save your image to your computer. Choose 16-bit for maximum precision (best for further editing in other apps) or 8-bit for a smaller file that displays anywhere.';
});

// Each tab owns the media column, so the image preview unmounts on the way out
// and comes back with an unsized backing store. Redraw it on the way in.
function setExportTab(tab) {
	if (exportTab.value === tab) return;
	exportTab.value = tab;
	if (tab === 'images') nextTick(() => (sizeOpen.value ? renderResizePreview() : renderExportPreview()));
}

// Publish flow state
const showPublishModal = ref(false);
// Built when the modal opens rather than at submit time, so it describes the
// image the user is looking at in the preview.
const publishMetadata = ref(null);
const publishFromExport = ref(false);
const didExport = ref(false);
const publishCanvas = ref(null);

// ── Feedback: rating and bad-stack reports ──────────────────────────────────
//
// Two buttons, one form (StackFeedbackModal.vue). They were two popups with
// two copies of the same email field, message box, address validation and
// submit plumbing; the only real difference is stars versus a category, so
// that is the only thing that still differs.
//
// The automatic half exists because ~1.1% of finished stacks hand this
// component an image with nothing in it (gallery-api/scripts/black-stack-scan.mjs),
// and until now the pipeline called that a success: the user got a black canvas
// and a stack_finished like any other. Measuring here rather than in the
// stacking worker is deliberate - this is where the float32 buffer the user
// will actually look at arrives, so it also catches a stack that went black on
// the way over (a dropped float32 buffer flattening to the 8-bit PNG).

// null, or the kind of form that is open: 'rate' | 'report'.
const feedbackKind = ref(null);
// The PNG the stacker handed over for the image currently on screen, which is
// what a report attaches. Set per load, so stepping through a batch always
// offers the stack being looked at.
const stackImageBlob = ref(null);
const feedbackTrigger = ref('toolbar');
// Last brightness measurement for this image. Attached to every report, not
// just the automatic ones: on a "too dark" complaint it is the first number
// worth having.
const stackBrightness = ref(null);
// jobId -> the rating that was given, so the button can show it back. A plain
// "rated" flag was not enough once the button started displaying the stars.
const jobRatings = ref(new Map());
// One automatic popup per job. Batch Prev/Next re-enters loadImage with the
// same job id and must not re-open a popup the user already closed.
const autoReportedJobIds = ref(new Set());

// Both buttons only make sense for an image this app produced. A file opened
// here directly has no stack to rate or report.
//
// Asking for a stack_job_id was not the right test: the batch queue has its own
// processFile (composables/useBatchProcessing.js) that never calls
// startNewStackJob, so a batch result carries no job id and both buttons
// silently disappeared for exactly the runs most likely to need them. What is
// actually being asked is "did this app make the picture on screen", and
// stackImageBlob answers that in every mode.
const canGiveFeedback = computed(() => !!stackImageBlob.value || !!getStackJobId());
const currentJobRating = computed(() => jobRatings.value.get(getStackJobId()) || 0);

// Hover/focus fill for the inline stars in the export modal. Separate from the
// modal's own hover state: these live in a different component tree and must
// not light up when the form's stars are hovered.
const exportHoverRating = ref(0);
// Stars already chosen before the form opened, 0 when it was opened cold.
const feedbackInitialRating = ref(0);

// A star in the export modal is a shortcut into the same form, not a second
// way to rate. It opens with that many stars already selected, so the click is
// never thrown away and the person can still add a comment or back out. The
// export modal stays up behind it: the form is rendered later in the DOM at the
// same z-index, so it simply paints on top.
function rateFromExport(n) {
	exportHoverRating.value = 0;
	feedbackInitialRating.value = n;
	openFeedback('rate', 'export_popup');
}

function openFeedback(kind, trigger) {
	showKebabMenu.value = false;
	feedbackTrigger.value = trigger;
	feedbackKind.value = kind;
	if (kind === 'rate') track('rate_open', { ...getTrackingContext(), source: trigger === 'export_popup' ? 'export_popup' : 'toolbar' });
	if (kind === 'report' && trigger === 'manual') track('report_open', { ...getTrackingContext(), source: 'toolbar' });
}

function onFeedbackSubmitted({ kind, rating }) {
	if (kind !== 'rate' || !rating) return;
	const jobId = getStackJobId();
	if (!jobId) return;
	const next = new Map(jobRatings.value);
	next.set(jobId, rating);
	jobRatings.value = next;
}

function checkStackBrightness(data, width, height) {
	let stats;
	try {
		stats = measureStackBrightness(data, width, height);
	} catch (err) {
		// A measurement must never be the reason an image fails to open.
		console.warn('Could not measure stack brightness:', err);
		stackBrightness.value = null;
		return;
	}
	stackBrightness.value = stats;
	// Logged on every stack, not just the black ones: the healthy numbers are
	// what makes a black one legible, and the line costs one row in the log.
	addLog(`[PostProcessor] Stack brightness: ${describeStackBrightness(stats)}`);
	if (!stats.verdict) return;

	const jobId = getStackJobId();
	if (jobId && autoReportedJobIds.value.has(jobId)) return;
	if (jobId) autoReportedJobIds.value = new Set(autoReportedJobIds.value).add(jobId);

	// Fired whether or not the user says anything back. The detection is the
	// measurement that was missing; the report is a bonus on top of it.
	// logs_tail rides along because this event is the only place the whole run
	// is still visible: stack_finished has already fired and the pings have
	// stopped, so without it the event says "black" and nothing about why.
	track('stack_black', {
		...getTrackingContext(),
		// Not in the tracking context, and stack_start is the only other event
		// that carries it. Without it a black report says "images/image" and
		// nothing about WHAT was black, so triaging one means scraping the
		// "File: X" line back out of logs_tail.
		filename: getInputFilename() || null,
		verdict: stats.verdict,
		peak: stats.max8,
		mean: Math.round(stats.mean8 * 100) / 100,
		lit_fraction: stats.litFraction,
		sampled_px: stats.sampled,
		output_width: width,
		output_height: height,
		...(getLogTail() || {}),
	});

	openFeedback('report', stats.verdict === 'black' ? 'auto_black' : 'auto_near_black');
}


// ── Welcome screen ─────────────────────────────────────────────
//
// Stacks get exported with no stretch at all, because the panel on the left is
// never touched. This opens once, the first time a finished stack lands here,
// says which settings are worth a try, and offers to switch the two automatic
// ones on so there is something to see straight away.
const WELCOME_STORAGE_KEY = 'eise-pp-welcome-dismissed';
const showWelcome = ref(false);
const welcomeDontShowAgain = ref(false);
// One offer per page load, decided the first time a stack arrives. Batch
// Prev/Next re-enters loadImage for every image in the set, and a popup that
// came back on each step would be worse than not showing it at all.
let welcomeOffered = false;

function maybeShowWelcome() {
	if (welcomeOffered) return;
	welcomeOffered = true;
	// A black stack has already opened the report form by this point. Two
	// popups at once, and the one that matters is the one asking what broke.
	if (feedbackKind.value) return;
	try {
		if (window.localStorage.getItem(WELCOME_STORAGE_KEY) === 'true') return;
	} catch {
		// Private mode, or storage disabled. Showing it again is the harmless half.
	}
	showWelcome.value = true;
}

// `action` is how it was closed: 'close', 'dismiss' (the × or the backdrop) or
// 'enable'. Worth separating - the point of the popup is the enable rate.
function closeWelcome(action) {
	showWelcome.value = false;
	if (welcomeDontShowAgain.value) {
		try { window.localStorage.setItem(WELCOME_STORAGE_KEY, 'true'); } catch {}
	}
	track('post_welcome', {
		...getTrackingContext(),
		action,
		dont_show_again: welcomeDontShowAgain.value,
	});
}

function enableAutoFromWelcome() {
	autoColorBalance.value = true;
	autoStretch.value = true;
	closeWelcome('enable');
	// Immediately rather than debounced: this click is the whole point, and the
	// image should change while the popup is still going away.
	applyProcessing.cancel();
	applyProcessingInternal();
}


/**
 * Every explanation the panel offers, in one place.
 *
 * Three things render this: the ⓘ next to a section heading (that section's
 * items), the intro on the empty page and the Help popup. `summary` is used on
 * the empty page only, and only where a section still has one. They used to be three separately written lists, which is how
 * the Help popup ended up describing a panel that had moved on without it.
 *
 * `when: 'deconv'` marks an item for a machine that can actually run it.
 */
const helpSections = [
	{
		key: 'colorBalance',
		title: 'Color balance',
		items: [
			{ term: 'Auto RGB alignment', desc: 'If you see a blue rim on one side of the planet and a red one on the other, turn this on. Auto-detect usually finds the shift; "manual" lets you nudge a channel half a pixel at a time.' },
			{ term: 'Auto colors (gray world)', desc: 'Assumes the average of the whole image should be neutral gray, and corrects for it. A quick fix for a stack that came out too blue or too orange.' },
			{ term: 'Auto levels (stretch)', desc: 'Spreads the darkest and brightest pixels over the full range. Lower the percentage next to the checkbox if it was too much. Sharpening might raise brightness as well, so consider lowering it again afterwards.' },
		],
	},
	{
		key: 'sharpening',
		title: 'Sharpening',
		items: [
			{ term: 'Wavelets', desc: 'Boosts detail at a chosen size. Radius picks the size, amount decides how hard. If the grain comes up with it, raise denoise.' },
			{ term: 'Unsharp mask', desc: 'Another way to make edges stand out. Sometimes better than wavelets, sometimes worse, so try both. Raise the threshold to leave flat areas alone.', wide: true },
			{ term: 'Deconvolution', desc: 'Works backwards from the blur instead of boosting edges. Set the PSF size to roughly the blur in your image. If you see rings around bright edges, lower the iterations.', when: 'deconv', wide: true },
			{ term: 'Luminance only', desc: 'If sharpening brings up color noise, turn this on. It can desaturate a little, so raise saturation or vibrance to compensate.' },
			{ term: 'Advanced', desc: 'Several wavelet layers instead of one, with a fader each, from 1-2 px grain up to 16-32 px bands. That way you can bring out fine surface detail and broad bands, like the belts on Jupiter, at the same time. If a layer brings up grain, raise its noise floor.', wide: true },
		],
	},
	{
		key: 'colorAdjustments',
		title: 'Color adjustments',
		items: [
			{ term: 'Gain', desc: 'Overall brightness.' },
			{ term: 'Gamma', desc: 'Lifts the midtones without moving black and white, which is the gentler way to brighten a dark planet.' },
			{ term: 'Contrast', desc: 'Makes the dark parts darker and the light parts lighter.' },
			{ term: 'Vibrance', desc: 'Saturation that goes easy on the colors that are already strong, so it is much harder to overdo.' },
			{ term: 'Saturation', desc: 'Color intensity, applied to everything equally.' },
			{ term: 'Saturation repeats', desc: 'Applies the saturation setting again, as many times as you want.' },
		],
	},
	{
		key: 'geometry',
		title: 'Crop & rotation',
		items: [
			{ term: 'Crop', desc: 'Drag a box on the image and cut away the empty sky around the subject. It can be undone.' },
			{ term: 'Edge mask', desc: 'Fills everything outside a circle with the true background color, which removes the colored fringe that rings a planet.' },
			{ term: 'Rotation', desc: 'Straightens the image, in degrees. Handy for putting a moon or a planet the right way up before export.' },
		],
	},
	{
		key: 'output',
		title: '16-bit and export',
		summary: 'All processing is done in 16-bit, and there are various exporting options.',
		items: [
			{ term: 'PNG 16-bit', desc: 'Your adjustments, at full precision. The one to pick if the image goes into another editor afterwards.' },
			{ term: 'PNG 8-bit', desc: 'Your adjustments in a smaller file that displays anywhere.' },
			{ term: 'PNG 16-bit unprocessed', desc: 'The plain stack result, with nothing from this panel applied.' },
		],
	},
];

// Deconvolution needs WebGPU, so on a machine without it the item would
// describe a control that is not on screen.
const visibleHelpSections = computed(() => helpSections.map(s => ({
	...s,
	items: s.items.filter(i => i.when !== 'deconv' || deconvSupported.value),
})));
/* The ⓘ in the panel, unlike the empty page and the Help popup, may only
   describe controls that are actually on screen: the narrow panel offers
   wavelets alone, so `wide` items would point at buttons that are not there. */
const helpItems = (key) => (visibleHelpSections.value.find(s => s.key === key)?.items || [])
	.filter(i => !i.wide || !tabbedControls.value);

/**
 * One section at a time, on a screen too narrow for two columns.
 *
 * Below this width app.vue drops the layout to a single column, which used to
 * put the whole control panel between the top of the page and the stack: you
 * had to scroll past every slider to see the image you were adjusting. The
 * content column comes first there (see the media query at the bottom of this
 * file) and the panel under it collapses to one section, picked from a strip
 * that scrolls sideways because four names do not fit a phone.
 *
 * 760 is app.vue's own stacking breakpoint. Keep the two in step: tabs on a
 * two-column layout would hide controls for no reason, and a one-column
 * layout without them puts the sliders back above the image.
 */
function mediaFlag(query) {
	const flag = ref(false);
	let mql = null;
	const sync = (e) => { flag.value = e.matches; };
	onMounted(() => {
		// Server-rendered and prerendered output is the wide layout; the flag
		// flips on mount, before anything is painted.
		if (typeof window === 'undefined' || !window.matchMedia) return;
		mql = window.matchMedia(query);
		flag.value = mql.matches;
		mql.addEventListener('change', sync);
	});
	onUnmounted(() => {
		mql?.removeEventListener('change', sync);
	});
	return flag;
}

/* 760 is app.vue's own stacking breakpoint. Keep the two in step: tabs on a
   two-column layout would hide controls for no reason, and a one-column layout
   without them puts the sliders back above the image. */
const tabbedControls = mediaFlag('(max-width: 760px)');

/* The filename line above the image. Dropped on a phone, where it costs a whole
   row of the bar and the name is already in the export dialog. */
const hideFileName = mediaFlag('(max-width: 600px)');

/**
 * When Rate and Add to gallery move into the kebab.
 *
 * Two ranges, not one, because the bar is as wide as the CONTENT COLUMN, and
 * that column does not shrink with the window - it jumps back up when the
 * settings panel stops sitting beside it. Measured, with the widest labels
 * ("Rated ★★★★★", "Report bad stack"), the four buttons plus the kebab need
 * about 620px of bar and wrap below it:
 *
 *   two columns   1050px window → 620px bar → fits;  1040 → wraps
 *   ↓ 760px: the panel drops below the image, the bar goes full width
 *   one column     660px window → 618px bar → fits;   650 → wraps
 *
 * So 681-760px is roomier than 1000px is, and a single max-width would compact
 * the bar exactly where it has the most space. Both numbers carry a little
 * slack over the measured wrap.
 */
const compactToolbar = mediaFlag('(min-width: 761px) and (max-width: 1060px), (max-width: 680px)');

const controlTabs = [
	{ key: 'colorBalance', label: 'Color balance' },
	{ key: 'sharpening', label: 'Sharpening' },
	{ key: 'colorAdjustments', label: 'Color adjustments' },
	{ key: 'geometry', label: 'Crop & rotation' },
];
const activeTab = ref('colorBalance');
const sectionShown = (key) => !tabbedControls.value || activeTab.value === key;

/* The narrow panel offers wavelets and nothing else: the method picker, the
   unsharp mask, deconvolution and the band faders all need width this layout
   does not have, and deconvolution is off on these devices anyway (lite mode).
   What runs has to match what is shown, so arriving here puts the method back
   to plain wavelets rather than leaving an invisible setting applied. */
const simpleSharpenOnly = computed(() => tabbedControls.value);
watch(tabbedControls, (narrow) => {
	if (!narrow) return;
	if (!advancedSharpen.value && sharpeningMethod.value === 'wavelets') return;
	advancedSharpen.value = false;
	setSharpeningMethod('wavelets');
});

// One ⓘ open at a time, keyed by section. The panel is narrow enough that two
// open explanations push the controls off the screen.
const openHelpSection = ref(null);
function toggleHelp(key) {
	openHelpSection.value = openHelpSection.value === key ? null : key;
}

// Direct file loading for when user arrives on this page without a file
function triggerDirectFileSelect() {
	directFileInput.value?.click();
}

async function handleDirectFileSelect(event) {
	const file = event.target.files?.[0];
	if (!file) return;

	// Same detection + telemetry as the homepage direct-load path (see
	// composables/useDirectImageLoad.js). The post-processor has no ffmpeg
	// pipeline for exotic formats, so anything not natively browser-decodable
	// (other than HEIC via createImageBitmap, and RAW via LibRaw below) gets
	// rejected here with a pointer to the homepage upload flow.
	const fmt = detectImageFormat(file);

	const { setInputFilename } = useProcessingState();
	// Loading an image here replaces whatever a previous stack left behind, so
	// the toolbar names this file rather than the footage it came from. Only
	// once the format is accepted, so a rejected pick leaves the card alone.
	const nameThisFile = () => {
		setInputFilename(file.name);
		setSourceFile(file);
		setSourceColorProfile('RGB');
		// These pixels are not a stack output, so everything the previous stack
		// left behind has to go. The recorded settings would otherwise be
		// exported as this image's provenance, and the float32 buffer is worse
		// than that: props.float32Data surviving sends the props.file watcher
		// down its updateImageData fast path, which rebuilds image16 from the
		// OLD stack at the OLD dimensions and silently ignores the file just
		// picked. app.vue clears both for the homepage flows (see its
		// postProcessing handler); this is the same clearing for the
		// "Load another image" flow, which never goes through that event.
		clearStackSettings();
		stackedFloat32Data.value = null;
		stackedImageDimensions.value = null;
	};

	// Camera RAW: LibRaw demosaics it (its own worker, ~2MB wasm loaded on
	// demand) and we load the result like any other image. 8-bit, because this
	// is a viewing/sharpening entry point rather than a stack.
	if (fmt.isRaw) {
		try {
			const { decodeRawToPngBlob } = await import('@/composables/useLibRawRgb');
			const blob = await decodeRawToPngBlob(file);
			nameThisFile();
			trackPostOpen(file);
			selectedFile.value = blob;
		} catch (err) {
			trackPostFailed(file, `raw_decode:${err?.message || err}`, { failed_in: 'handleDirectFileSelect' });
			alert(`This RAW file couldn't be decoded (${err?.message || err}).`);
			event.target.value = '';
		}
		return;
	}

	if (fmt.isHeic) {
		try {
			const blob = await decodeHeicToBlob(file);
			nameThisFile();
			trackPostOpen(file);
			selectedFile.value = blob;
		} catch (err) {
			trackPostFailed(file, `heic_decode:${err?.message || err}`, { failed_in: 'handleDirectFileSelect' });
			alert("This browser can't open HEIC/HEIF images. Save as JPEG or PNG first, or open eise.app in Safari.");
			event.target.value = '';
		}
		return;
	}

	if (!fmt.isTiff && !fmt.isNativeFormat) {
		// The homepage upload flow (FileUploader.processFiles) can convert
		// obscure formats via FFmpeg-WASM; the post-processor doesn't load
		// FFmpeg. Push the user back to the homepage rather than silently
		// showing a broken image.
		trackPostFailed(file, 'non_native_format', { failed_in: 'handleDirectFileSelect' });
		alert(`This format (${fmt.ext}) needs conversion. Upload it from the homepage instead — the conversion runs there.`);
		event.target.value = '';
		return;
	}

	nameThisFile();
	trackPostOpen(file);
	selectedFile.value = file;
}

function goBackToStart() {
	navigateTo('/');
}

// Kebab menu actions
function loadAnotherImage() {
	showKebabMenu.value = false;
	directFileInput.value?.click();
}

function startNewStack() {
	showKebabMenu.value = false;
	navigateTo('/');
}

function closePostProcessor() {
	showKebabMenu.value = false;
	// Reset state to show landing page
	imageLoaded.value = false;
	selectedFile.value = null;
	// Clear canvas and image data
	if (ctx) {
		ctx.clearRect(0, 0, canvas.width, canvas.height);
	}
	image16 = null;
	sharpenedImage16 = null;
}

function openExportPopup() {
	// Prefill filename with base name (without extension)
	exportFilename.value = inputFilename.value || 'eise_app';
	didExport.value = false;
	showExportPopup.value = true;
	// Both panels start closed on every open, and the first tab is always the
	// one selected, so the modal looks the same each time rather than reopening
	// in whatever state the last export left behind.
	exportTab.value = 'images';
	sizeOpen.value = false;
	exportHelp.value = false;
	computeResizeSuggestion();
	nextTick(() => renderExportPreview());
}

// Whole-image preview in the left column. Drawn at devicePixelRatio because a
// CSS-sized canvas renders the stack soft on exactly the screens people use to
// judge whether it came out sharp.
function renderExportPreview() {
	const src = canvas?.value;
	const dst = exportPreviewCanvas.value;
	if (!src || !dst) return;
	// Measured on the canvas itself, not the frame: the frame carries padding,
	// so its rect is larger than the area actually being drawn into.
	const box = dst.getBoundingClientRect();
	if (!box.width || !box.height) return;
	const dpr = window.devicePixelRatio || 1;
	const cw = Math.max(1, Math.round(box.width * dpr));
	const ch = Math.max(1, Math.round(box.height * dpr));
	dst.width = cw;
	dst.height = ch;
	const pctx = dst.getContext('2d');
	pctx.clearRect(0, 0, cw, ch);
	// Contain, not cover: cropping the planet out of its own preview would be
	// worse than letterboxing it.
	const scale = Math.min(cw / src.width, ch / src.height);
	const w = Math.max(1, Math.round(src.width * scale));
	const h = Math.max(1, Math.round(src.height * scale));
	pctx.imageSmoothingEnabled = true;
	pctx.imageSmoothingQuality = 'high';
	pctx.drawImage(src, Math.round((cw - w) / 2), Math.round((ch - h) / 2), w, h);
}

// The two canvases live in different branches of a v-if, so each toggle has to
// redraw whichever one just mounted.
watch(sizeOpen, (open) => {
	nextTick(() => (open ? renderResizePreview() : renderExportPreview()));
});

// CSS stretches this canvas to fill its frame, but the backing store is sized
// once at draw time. Resize the window and the frame changes while the bitmap
// does not, which stretches the planet. Redrawing on every frame resize keeps
// the two in step. Observing also fires once immediately, which covers the
// initial draw.
let exportPreviewResizeObserver = null;
watch(exportPreviewCanvas, (el) => {
	exportPreviewResizeObserver?.disconnect();
	exportPreviewResizeObserver = null;
	if (!el?.parentElement || typeof ResizeObserver === 'undefined') return;
	exportPreviewResizeObserver = new ResizeObserver(() => renderExportPreview());
	exportPreviewResizeObserver.observe(el.parentElement);
});
onUnmounted(() => {
	exportPreviewResizeObserver?.disconnect();
	exportPreviewResizeObserver = null;
});

function computeResizeSuggestion() {
	const source = sharpenedImage16 || image16;
	if (!source) {
		exportResizeSuggestion.value = null;
		exportResizePercent.value = 100;
		previewCenter.value = { x: 0, y: 0 };
		return;
	}
	exportResizePercent.value = 100;
	try {
		const s = estimateOversampling(source.data, source.width, source.height);
		exportResizeSuggestion.value = s.edgeWidth !== null ? s : null;
		previewCenter.value = s.strongestEdge || { x: Math.floor(source.width / 2), y: Math.floor(source.height / 2) };
	} catch (e) {
		console.warn('Resize suggestion failed:', e);
		exportResizeSuggestion.value = null;
		previewCenter.value = { x: Math.floor(source.width / 2), y: Math.floor(source.height / 2) };
	}
}

function clampExportPercent() {
	let p = exportResizePercent.value;
	if (!Number.isFinite(p)) p = 100;
	return Math.max(10, Math.min(100, Math.round(p)));
}

function renderResizePreview() {
	if (!canvas || !canvas.value) return;
	const left = previewOriginalCanvas.value;
	const right = previewResizedCanvas.value;
	if (!left || !right) return;

	const displayCanvas = canvas.value;
	const srcW = displayCanvas.width;
	const srcH = displayCanvas.height;

	// Both previews show the SAME real-world region so the sharpness
	// comparison is apples-to-apples; the resized side is physically smaller
	// because it uses fewer pixels to represent that region.
	const maxPreviewCss = 180;
	const regionW = Math.min(maxPreviewCss, srcW);
	const regionH = Math.min(maxPreviewCss, srcH);

	const cxWant = Math.round(previewCenter.value.x - regionW / 2);
	const cyWant = Math.round(previewCenter.value.y - regionH / 2);
	const cx = Math.max(0, Math.min(srcW - regionW, cxWant));
	const cy = Math.max(0, Math.min(srcH - regionH, cyWant));

	left.width = regionW;
	left.height = regionH;
	const lctx = left.getContext('2d');
	lctx.imageSmoothingEnabled = false;
	lctx.drawImage(displayCanvas, cx, cy, regionW, regionH, 0, 0, regionW, regionH);

	const percent = clampExportPercent();
	const scale = percent / 100;

	const rW = Math.max(1, Math.round(regionW * scale));
	const rH = Math.max(1, Math.round(regionH * scale));
	right.width = rW;
	right.height = rH;
	const rctx = right.getContext('2d');
	rctx.imageSmoothingEnabled = true;
	rctx.imageSmoothingQuality = 'high';
	rctx.drawImage(displayCanvas, cx, cy, regionW, regionH, 0, 0, rW, rH);
}

function onPreviewMouseDown(source, e) {
	if (!canvas || !canvas.value) return;
	const scale = source === 'right' ? clampExportPercent() / 100 : 1;
	previewDragState = {
		startClientX: e.clientX,
		startClientY: e.clientY,
		startCenterX: previewCenter.value.x,
		startCenterY: previewCenter.value.y,
		scale
	};
	document.addEventListener('mousemove', onPreviewMouseMove);
	document.addEventListener('mouseup', onPreviewMouseUp);
	e.preventDefault();
}

function onPreviewMouseMove(e) {
	if (!previewDragState) return;
	const dxCss = e.clientX - previewDragState.startClientX;
	const dyCss = e.clientY - previewDragState.startClientY;
	const dxOrig = dxCss / previewDragState.scale;
	const dyOrig = dyCss / previewDragState.scale;
	previewCenter.value = {
		x: previewDragState.startCenterX - dxOrig,
		y: previewDragState.startCenterY - dyOrig
	};
	renderResizePreview();
}

function onPreviewMouseUp() {
	previewDragState = null;
	document.removeEventListener('mousemove', onPreviewMouseMove);
	document.removeEventListener('mouseup', onPreviewMouseUp);
}

watch(exportResizePercent, () => {
	// Only the size panel holds the crop canvases now, so redraw only when it
	// is the thing on screen.
	if (showExportPopup.value && sizeOpen.value) nextTick(renderResizePreview);
});

function openPublishModal(source) {
	publishCanvas.value = canvas?.value || null;
	publishMetadata.value = buildExportMetadata();
	track('publish_open', { ...getTrackingContext(), source: source || 'toolbar', pipeline: publishMetadata.value.pipeline });
	// Remembered so the modal's secondary button can put the export flow back
	// rather than dumping the user on the bare image mid-export.
	publishFromExport.value = source === 'export_popup';
	showExportPopup.value = false;
	showPublishModal.value = true;
}

function onPublishBack() {
	showPublishModal.value = false;
	showExportPopup.value = true;
	nextTick(() => (sizeOpen.value ? renderResizePreview() : renderExportPreview()));
}

const { $ffmpeg, $loadFFmpeg } = useNuxtApp();

const zoomableCanvasRef = ref(null);

/**
 * How a freshly loaded image is framed.
 *
 * 100% and centred everywhere else, as before. On the narrow layout the frame
 * is only 42vh tall, so a stack of any size opens clipped: you would land on
 * the page looking at the middle of a planet with no way to tell what you are
 * adjusting. There it fits to the frame instead, and only when the image is
 * actually bigger than the frame - fitting a small one would blow it up past
 * its own pixels.
 */
function frameLoadedCanvas() {
	const view = zoomableCanvasRef.value;
	if (!view) return;
	const el = canvas?.value;
	const box = el?.parentElement?.getBoundingClientRect();
	if (tabbedControls.value && el && box && (el.width > box.width || el.height > box.height)) {
		view.fitToView();
		return;
	}
	view.centerCanvas();
}
let canvas;
let useWebGL2 = false;

// 16-bit processing state (all processing is 16-bit, display is 8-bit)
let image16 = null; // Image16 container for source data
let sharpenedImage16 = null; // Processed result in 16-bit

const handleCanvasReady = (canvasRef) => {
	// canvasRef is the direct ref to the canvas element
	console.log('Canvas is ready:', canvasRef);
	canvas = canvasRef;
	// You can now use canvasRef.value to access the canvas element directly
};

// ---------------------------------------------------------------------------
// Provenance and settings, written into every PNG this component produces.
//
// Three questions an exported file should be able to answer on its own: was it
// stacked here, was it post-processed here, and with what. Before this it
// answered none of them — canvas.toBlob and fast-png both emit bare PNGs — so
// the only record was an analytics guess based on event timing.
// ---------------------------------------------------------------------------

// Initial value of every slider and toggle. A setting that still matches its
// default was not "applied", however the user got there, so this doubles as
// the test for whether any post-processing actually happened.
const POST_DEFAULTS = {
	gain: 1, contrast: 1, gamma: 1, saturation: 1, saturationRepeats: 1, vibrance: 0,
	autoColorBalance: false, autoStretch: false, autoStretchAmount: 100,
	preNoiseReduction: 0, waveletsRadius: 0, waveletsAmount: 0,
	deconvRadius: 0, deconvIterations: 10,
	usmRadius: 1.5, usmAmount: 1, usmThreshold: 0,
	bilateralFraction: 0.5, bilateralRange: 50,
	postNoiseReduction: 0, blueDown: 0,
	sharpeningMethod: 'wavelets', sharpenLuminanceOnly: false, advancedSharpen: false,
	rotation: 0, edgeMaskEnabled: false,
};

// Metadata of the file the post-processor opened, when it opened one. Null for
// an image handed over by the stacker, which has no file behind it.
const sourceMetadata = ref(null);

function roundSetting(value) {
	return typeof value === 'number' && Number.isFinite(value) ? Math.round(value * 1000) / 1000 : value;
}

// Range inputs bind with plain v-model (only rotation uses .number), so every
// slider the user has so much as touched holds a STRING from then on. Compared
// strictly against a numeric default, a slider dragged away and put back would
// read as changed: "1" !== 1. That would report post-processing on an image
// nobody processed, and store a settings record full of defaults.
function normalizeSetting(value, fallback) {
	if (typeof fallback !== 'number') return value;
	const n = Number(value);
	return Number.isFinite(n) ? n : value;
}

/**
 * Current post-processing parameters, reduced to what differs from default.
 * `applied` is the headline: false means the user exported the image exactly
 * as it arrived.
 */
function collectPostSettings() {
	const current = {
		gain: gain.value, contrast: contrast.value, gamma: gamma.value,
		saturation: saturation.value, saturationRepeats: saturationRepeats.value, vibrance: vibrance.value,
		autoColorBalance: autoColorBalance.value, autoStretch: autoStretch.value, autoStretchAmount: autoStretchAmount.value,
		preNoiseReduction: preNoiseReduction.value,
		waveletsRadius: waveletsRadius.value, waveletsAmount: waveletsAmount.value,
		deconvRadius: deconvRadius.value, deconvIterations: deconvIterations.value,
		usmRadius: usmRadius.value, usmAmount: usmAmount.value, usmThreshold: usmThreshold.value,
		bilateralFraction: bilateralFraction.value, bilateralRange: bilateralRange.value,
		postNoiseReduction: postNoiseReduction.value, blueDown: blueDown.value,
		sharpeningMethod: sharpeningMethod.value, sharpenLuminanceOnly: sharpenLuminanceOnly.value,
		advancedSharpen: advancedSharpen.value,
		rotation: rotation.value, edgeMaskEnabled: edgeMaskEnabled.value,
	};

	const settings = {};
	for (const [key, raw] of Object.entries(current)) {
		const value = normalizeSetting(raw, POST_DEFAULTS[key]);
		if (value !== POST_DEFAULTS[key]) settings[key] = roundSetting(value);
	}

	// The band gains are an array, so they cannot go through the
	// compare-against-default loop above. Recorded only when they actually did
	// something, and the method name is overridden because 'wavelets' would
	// misdescribe a run that also deconvolved.
	if (advancedSharpen.value && bandsAreActive.value) {
		settings.sharpeningMethod = 'bands';
		settings.waveletBands = waveletGains.value.map(roundSetting);
		if (waveletFloors.value.some(t => t > 0)) {
			settings.waveletFloor = waveletFloors.value.map(roundSetting);
		}
	}

	// Only the sharpening that actually ran is recorded. The panel keeps every
	// method's sliders alive behind its tabs, so a record built purely from
	// "differs from default" lists wavelet and unsharp values next to a run
	// that used neither, and reads as if all three had been applied at once.
	const usedDeconv = deconvSupported.value && deconvRadius.value > 0
		&& (advancedSharpen.value || sharpeningMethod.value === 'deconv');
	const usedBands = advancedSharpen.value && bandsAreActive.value;
	const usedWavelets = !advancedSharpen.value
		&& sharpeningMethod.value === 'wavelets' && waveletsAmount.value > 0;
	const usedUsm = !advancedSharpen.value
		&& sharpeningMethod.value === 'usm' && usmAmount.value > 0;
	const drop = [];
	if (!usedDeconv) drop.push('deconvRadius', 'deconvIterations');
	// Advanced mode drives the bands from the per-band gains, never from the
	// single radius/amount pair the simple tab uses.
	if (!usedWavelets) drop.push('waveletsRadius', 'waveletsAmount');
	if (!usedUsm) drop.push('usmRadius', 'usmAmount', 'usmThreshold');
	if (!usedWavelets && !usedUsm && !usedBands) drop.push('sharpenLuminanceOnly');
	// Ticking the advanced box without moving a band or the PSF sharpens
	// nothing, and on its own it would report the image as processed.
	if (!usedDeconv && !usedBands) drop.push('advancedSharpen');
	for (const key of drop) delete settings[key];

	// Geometry is not slider state, so it is recorded as what was done rather
	// than as a value: these change the pixels without changing any default.
	if (canUndoCrop.value) settings.cropped = true;
	if (hasAppliedRotation.value) settings.rotated = true;
	if (fixedAberration.red || fixedAberration.blue) {
		settings.rgbAligned = rgbAlignmentIsAuto.value ? 'auto' : 'manual';
		if (fixedAberration.red) settings.redShift = { x: fixedAberration.red.x, y: fixedAberration.red.y };
		if (fixedAberration.blue) settings.blueShift = { x: fixedAberration.blue.x, y: fixedAberration.blue.y };
	}

	return { applied: Object.keys(settings).length > 0, ...settings };
}

/**
 * A stable key for the panel's current adjustments. Whoever holds a set of
 * stacks keeps processed copies of them, and this is what tells those copies
 * apart from the ones the panel would produce now.
 *
 * Geometry is deliberately left out. Crop, rotation and RGB alignment belong to
 * the image on screen rather than to the set, they are baked into the pixels
 * when applied rather than re-run per frame, and they reset as you step through
 * the set. Including them would mark every stack stale on every move.
 */
function postSettingsSignature() {
	const { cropped, rotated, rotation, rgbAligned, redShift, blueShift, ...adjustments } = collectPostSettings();
	return JSON.stringify(adjustments);
}

/**
 * What an export event has to say about the panel.
 *
 * `type: 'processed'` only means the processed canvas was used, not that
 * anything was changed, so on its own the export event cannot tell an image
 * that was worked on from one that left exactly as it arrived. These three say
 * which it was, and name the two settings the welcome screen recommends.
 */
function exportSettingsProps() {
	return {
		post_applied: collectPostSettings().applied,
		auto_colors: autoColorBalance.value,
		auto_levels: autoStretch.value,
	};
}

/**
 * The text + EXIF to stamp on an outgoing PNG.
 * @param {{ postApplied?: boolean }} opts  pass postApplied:false for the
 *        unprocessed export, which deliberately ships the pixels as they were
 */
function buildExportMetadata({ postApplied = true } = {}) {
	const postSettings = collectPostSettings();
	return buildEiseMetadata({
		stackSettings: getStackSettings(),
		postSettings: postApplied ? postSettings : { ...postSettings, applied: false },
		sourceName: getInputFilename() || null,
		inherited: sourceMetadata.value,
		createdAt: new Date().toISOString(),
	});
}

const downloadCanvasAsPNG = async () => {
	if (!canvas || !canvas.value) return;

	const percent = clampExportPercent();
	let sourceCanvas = canvas.value;
	if (percent < 100) {
		const scale = percent / 100;
		const w = Math.max(1, Math.round(sourceCanvas.width * scale));
		const h = Math.max(1, Math.round(sourceCanvas.height * scale));
		const tmp = document.createElement('canvas');
		tmp.width = w;
		tmp.height = h;
		const ctx = tmp.getContext('2d');
		ctx.imageSmoothingEnabled = true;
		ctx.imageSmoothingQuality = 'high';
		ctx.drawImage(sourceCanvas, 0, 0, w, h);
		sourceCanvas = tmp;
	}

	track('export', { ...getTrackingContext(), type: 'processed', format: 'png', bit_depth: 8, resize_percent: percent, ...exportSettingsProps() });
	// Blob rather than the old toDataURL: metadata is spliced into the encoded
	// bytes, and a base64 data URL would have to be decoded to get at them.
	const blob = await new Promise(resolve => sourceCanvas.toBlob(resolve, 'image/png'));
	if (!blob) return;
	const stamped = await writePngMetadataToBlob(blob, buildExportMetadata());
	const url = URL.createObjectURL(stamped);
	const link = document.createElement('a');
	const filename = exportFilename.value || inputFilename.value || 'eise_app';
	link.download = `${filename}_processed.png`;
	link.href = url;
	document.body.appendChild(link); // Required for Firefox
	link.click();
	document.body.removeChild(link);
	URL.revokeObjectURL(url);
	didExport.value = true;
	openFeedbackAfterDownload();
};

const downloadUnprocessedPNG = async () => {
	if (!image16) return;

	const percent = clampExportPercent();
	const source = percent < 100 ? image16.resize(percent / 100) : image16;

	track('export', { ...getTrackingContext(), type: 'unprocessed', format: 'png', bit_depth: 16, resize_percent: percent, ...exportSettingsProps() });
	try {
		const filename = exportFilename.value || inputFilename.value || 'eise_app';
		await download16BitPNG(
			source.data,
			source.width,
			source.height,
			`${filename}_unprocessed.png`,
			// Deliberately postApplied:false — this export is the image as it
			// arrived, so it must not claim the sliders currently on screen.
			buildExportMetadata({ postApplied: false })
		);
		didExport.value = true;
		openFeedbackAfterDownload();
	} catch (e) {
		console.error('16-bit unprocessed PNG export error:', e);
	}
};

const downloadComparisonVideo = async () => {
	if (!canExport() || isExportingVideo.value) return;

	isExportingVideo.value = true;
	exportProgress.value = 'Preparing...';

	try {
		// Capture current processed image from canvas
		if (canvas && canvas.value) {
			const processedBlob = await new Promise(resolve =>
				canvas.value.toBlob(resolve, 'image/png')
			);
			captureProcessedImage(processedBlob);
		}

		track('export', { ...getTrackingContext(), type: 'comparison_video', format: 'mp4', bit_depth: null });

		const videoBlob = await generateComparisonVideo($ffmpeg, $loadFFmpeg, (status) => {
			exportProgress.value = status;
		});

		// Download the video
		const url = URL.createObjectURL(videoBlob);
		const link = document.createElement('a');
		const filename = exportFilename.value || inputFilename.value || 'eise_app';
		link.download = `${filename}_comparison.mp4`;
		link.href = url;
		document.body.appendChild(link);
		link.click();
		document.body.removeChild(link);
		URL.revokeObjectURL(url);
		didExport.value = true;
		openFeedbackAfterDownload();

	} catch (error) {
		console.error('Comparison video export failed:', error);
		alert('Failed to generate comparison video: ' + error.message);
	} finally {
		isExportingVideo.value = false;
		exportProgress.value = '';
	}
};

const downloadCroppedSer = () => {
	if (!props.croppedSerData) return;

	track('export', { ...getTrackingContext(), type: 'cropped_ser', format: 'ser', bit_depth: null });
	const url = URL.createObjectURL(props.croppedSerData.blob);
	const a = document.createElement('a');
	a.href = url;
	const filename = exportFilename.value || inputFilename.value || 'eise_app';
	a.download = `${filename}_cropped.ser`;
	document.body.appendChild(a);
	a.click();
	document.body.removeChild(a);
	URL.revokeObjectURL(url);
	didExport.value = true;
	openFeedbackAfterDownload();
};

const download16BitProcessedPNG = async () => {
	if (!sharpenedImage16) return;

	const percent = clampExportPercent();
	const source = percent < 100 ? sharpenedImage16.resize(percent / 100) : sharpenedImage16;

	track('export', { ...getTrackingContext(), type: 'processed', format: 'png', bit_depth: 16, resize_percent: percent, ...exportSettingsProps() });
	try {
		const filename = exportFilename.value || inputFilename.value || 'eise_app';
		await download16BitPNG(
			source.data,
			source.width,
			source.height,
			`${filename}_processed_16bit.png`,
			buildExportMetadata()
		);
		didExport.value = true;
		openFeedbackAfterDownload();
	} catch (e) {
		console.error('16-bit PNG export error:', e);
	}
};

let waveletWorkers = null;
let usmWorker = null;
let workersInitialized = false;


function initializeWorkers() {
	if (workersInitialized) return;
	workersInitialized = true;

	console.log('Lazy-loading sharpening workers for post-processing');
	waveletWorkers = new Array(8);
	for (let i = 0; i < waveletWorkers.length; i++) {
		waveletWorkers[i] = new Worker(workerUrl('/wavelet_worker.js'));
		waveletWorkers[i].onerror = (e) => { console.error(e); };
	}

	usmWorker = new Worker(workerUrl('/usm_worker.js'));
	usmWorker.onerror = (e) => { console.error('USM worker error:', e); };
}


const props = defineProps({
	file: Object,
	float32Data: Object,  // Float32Array from 16-bit stacking (RGBA, 0.0-1.0 range)
	imageDimensions: Object,  // { width, height } for float32Data
	croppedSerData: Object
});

const emit = defineEmits(['processed']);

const gain = ref(1);
const contrast = ref(1);
const gamma = ref(1);
const saturation = ref(1);
const saturationRepeats = ref(1);
const vibrance = ref(0);
const autoColorBalance = ref(false);
const autoStretch = ref(false);
const autoStretchAmount = ref(100);
const preNoiseReduction = ref(0);
const waveletsRadius = ref(0);
const waveletsAmount = ref(0);

// Advanced sharpening: five independent band gains plus a per-band noise floor,
// with deconvolution running as a stage before them rather than as a third
// mutually exclusive method. See WAVELET_BANDS_PLAN.md.
const BAND_SCALES = ['1-2', '2-4', '4-8', '8-16', '16-32'];
const BAND_COUNT = 5;
const GAIN_MAX = 51;      // matches what the legacy Amount slider could reach
// Share of the travel given to gains below 1.0. Suppressing a scale is a real
// capability (band 4 at 0 flattens large-scale tonal variation, band 0 at 0 is
// a blur) but it is niche now that the noise floor handles grain properly, so
// it gets a small corner of the throw rather than a third of it. Set to 0 to
// forbid suppression entirely and pin the minimum at 1.0.
const GAIN_DETENT = 0.15;
const advancedSharpen = ref(false);
const waveletGains = ref([1, 1, 1, 1, 1]);
const waveletFloors = ref([0, 0, 0, 0, 0]);
const selectedBand = ref(2);

// The old Amount/Radius pair describes a Gaussian bump over the level index, so
// it is one of the curves the band control can take. Used for the non-advanced
// path and for converting saved settings.
function bumpGains(amount, radius) {
	const out = [];
	for (let k = 0; k < BAND_COUNT; k++) {
		const d = k - radius;
		out.push(amount * Math.exp(-(d * d) / 1.5) + 1);
	}
	return out;
}

// Travel is squared above the detent so the useful 1 to 6 region sits in the
// middle of the throw instead of squashed against the bottom.
function travelToGain(f) {
	if (f <= GAIN_DETENT) return f / GAIN_DETENT;
	const t = (f - GAIN_DETENT) / (1 - GAIN_DETENT);
	return 1 + t * t * (GAIN_MAX - 1);
}
function gainToTravel(g) {
	const f = g <= 1 ? g * GAIN_DETENT : GAIN_DETENT + Math.sqrt((g - 1) / (GAIN_MAX - 1)) * (1 - GAIN_DETENT);
	return Math.round(f * 1000);
}
function quantiseGain(g) {
	return g < 10 ? Math.round(g * 10) / 10 : Math.round(g * 2) / 2;
}
function formatGain(g) {
	return g.toFixed(1) + '\u00d7';
}
const GAIN_SCALE_PX = 150;
const GAIN_THUMB_PX = 14;
const gainTicks = computed(() => [51, 20, 5, 1, 0].map(g => ({
	g,
	label: g === 1 ? '1\u00d7' : String(g),
	top: (GAIN_THUMB_PX / 2 + (1 - gainToTravel(g) / 1000) * (GAIN_SCALE_PX - GAIN_THUMB_PX)) + 'px'
})));

function setBandGain(k, travel) {
	let f = Number(travel) / 1000;
	if (Math.abs(f - GAIN_DETENT) < 0.035) f = GAIN_DETENT;
	waveletGains.value[k] = quantiseGain(travelToGain(f));
	selectedBand.value = k;
	applyProcessing();
}
function setBandFloor(v) {
	waveletFloors.value[selectedBand.value] = Number(v);
	applyProcessing();
}
function resetBands() {
	waveletGains.value = [1, 1, 1, 1, 1];
	waveletFloors.value = [0, 0, 0, 0, 0];
	applyProcessing();
}
// All gains at 1.0 with no floor reconstructs the stack exactly, so there is
// nothing to run.
const bandsAreActive = computed(() =>
	waveletGains.value.some(g => g !== 1) || waveletFloors.value.some(t => t > 0));
// Gaussian PSF sigma in pixels. 0 switches deconvolution off entirely, which
// is the default: it is a physical correction, not a taste setting, and a
// wrong PSF rings.
const deconvRadius = ref(0);
const deconvIterations = ref(10);
const deconvProgress = ref(0);
// No CPU fallback exists, so the control is hidden rather than shown broken.
const deconvSupported = ref(false);
const usmRadius = ref(1.5);
const usmAmount = ref(1);
const usmThreshold = ref(0);
const bilateralFraction = ref(0.5);
const bilateralRange = ref(50);
const postNoiseReduction = ref(0);
const blueDown = ref(0);
const isProcessing = ref(false);

// Expose processed data and state for batch export
defineExpose({
	getProcessedData: () => {
		if (sharpenedImage16) {
			return {
				float32Data: sharpenedImage16.data,
				width: sharpenedImage16.width,
				height: sharpenedImage16.height,
				settings: postSettingsSignature()
			};
		}
		return null;
	},
	getSettingsSignature: () => postSettingsSignature(),
	isProcessing,
	// Wait for processing to complete (returns Promise)
	waitForProcessing: () => {
		return new Promise((resolve) => {
			if (!isProcessing.value) {
				resolve();
				return;
			}
			const unwatch = watch(isProcessing, (processing) => {
				if (!processing) {
					unwatch();
					resolve();
				}
			});
		});
	}
});

const isLoadingImage = ref(false);
const imageLoaded = ref(false);
const sharpeningMethod = ref('wavelets'); // 'usm', 'wavelets', or 'none'
const sharpenLuminanceOnly = ref(false); // Sharpen only luminance channel to reduce color noise
const rotation = ref(0); // degrees (slider value)
const previewRotationAngle = ref(0); // CSS preview rotation while dragging
const hasAppliedRotation = ref(false);
let preRotationImage16 = null; // Backup of original 16-bit image before rotation
let appliedRotation = 0; // Track what rotation has been applied to pixels
const isAutoAligning = ref(false);
const rgbAlignmentIsAuto = ref(false); // Track if alignment was set via Auto (to re-run after crop/rotation)
const showManualRgbControls = ref(false); // Toggle visibility of manual RGB adjustment buttons

// Edge mask state
const edgeMaskMode = ref(false); // Whether we're editing the edge mask
const edgeMaskEnabled = ref(false); // Whether to apply the edge mask during processing
const edgeMaskCenterX = ref(0); // Circle center X (in image coords)
const edgeMaskCenterY = ref(0); // Circle center Y (in image coords)
const edgeMaskRadius = ref(100); // Circle radius (in image coords)
const edgeMaskBackgroundColor = ref([0, 0, 0]); // Sampled background color [r, g, b] in 0-1 range
let edgeMaskDragging = false;
let edgeMaskResizing = false;
let edgeMaskDragStart = { x: 0, y: 0 };
let edgeMaskOriginalCenter = { x: 0, y: 0 };
let edgeMaskOriginalRadius = 0;

// Check if any RGB alignment offset has been applied
const hasAlignmentOffset = computed(() => {
	return (fixedAberration.red?.x || fixedAberration.red?.y ||
	        fixedAberration.blue?.x || fixedAberration.blue?.y);
});

// Format offset for display
function formatOffset(channelOffset) {
	if (!channelOffset) return '';
	const parts = [];
	if (channelOffset.x) parts.push(`x:${channelOffset.x > 0 ? '+' : ''}${channelOffset.x}`);
	if (channelOffset.y) parts.push(`y:${channelOffset.y > 0 ? '+' : ''}${channelOffset.y}`);
	return parts.join(' ');
}

function setSharpeningMethod(method) {
	sharpeningMethod.value = method;
	// Cancel any pending debounced call and run immediately
	applyProcessing.cancel();
	applyProcessingInternal();
}

// Crop state
const cropMode = ref(false);
const cropSelection = ref(null); // { x, y, width, height }
let cropStart = null;
let preCropImageData = null; // Store 8-bit image before crop for undo
let preCropImage16 = null; // Store 16-bit image before crop for undo
let preCropRotationState = null; // Store rotation state before crop for undo
const canUndoCrop = ref(false);

onMounted(() => {
	// Lite mode keeps the heavy GPU work off constrained devices, same as the
	// other optional passes.
	deconvSupported.value = isDeconvGPUAvailable() && !liteMode.value;
	if (props.file) {
		loadImage(props.file);
	}
});

onUnmounted(() => {
	disposeWebGL();
	disposeWebGL2();
});

watch(() => props.file, (newVal) => {
	if (newVal) {
		// If we already have a canvas and float32Data, just update the image data
		// This is the fast path for batch mode - no loading states needed
		if (ctx && props.float32Data && props.imageDimensions?.width) {
			updateImageData();
		} else {
			loadImage(newVal);
		}
	}
});

// Fast path for batch mode: update image data without full reload
function updateImageData() {
	const width = props.imageDimensions.width;
	const height = props.imageDimensions.height;

	// Update image16 with new data
	image16 = Image16.fromFloat32Array(props.float32Data, width, height);
	sharpenedImage16 = null;

	// Store dimensions in case canvas needs resizing
	pendingCanvasDimensions = { width, height };

	// Re-apply processing with current settings
	applyProcessing.cancel();
	applyProcessingInternal();
}

let workingMat;
let initCanvas;
let initCanvasImageData;
let gainedImageData;
let preNoiseReducedImageData;
let sharpenedImageData;
let ctx = null;
let pendingCanvasDimensions = null; // Store dimensions to apply right before rendering

let prevGain;

let prevValues = {}

function valueIsChanged(prop, value){
	if( prevValues[prop] === undefined ){
		prevValues[prop] = value;
		return true;
	}

	let isChanged = prevValues[prop] != value;
	prevValues[prop] = value;

	return isChanged;
}

/**
 * Read the provenance and camera metadata off an opened file, log it, and keep
 * it for the next export. A file handed over by the stacker has no metadata of
 * its own to inherit — its history is the stack settings instead.
 */
async function captureSourceMetadata(file, fromStack) {
	sourceMetadata.value = null;
	if (fromStack || !file || typeof file.arrayBuffer !== 'function') return;
	try {
		const metadata = await readImageMetadata(new Uint8Array(await file.arrayBuffer()));
		sourceMetadata.value = metadata;
		addLog(`[PostProcessor] ${file.name || 'image'}: ${describeMetadata(metadata)}`);
	} catch (err) {
		// Never block opening an image over its metadata.
		console.warn('Could not read image metadata:', err);
	}
}

async function loadImage(file) {
	isLoadingImage.value = true;
	imageLoaded.value = true; // Show canvas immediately so it's available for loading

	// Wait for Vue to render the canvas
	await nextTick();

	// Lazy-load workers when first image is loaded
	initializeWorkers();

	console.log(file);

	// Check if we have 16-bit float32 data from stacking
	const hasFloat32Data = props.float32Data && props.imageDimensions &&
		props.imageDimensions.width && props.imageDimensions.height;

	await captureSourceMetadata(file, hasFloat32Data);

	// Try to decode 16-bit images directly (before browser clamps to 8-bit)
	let decoded16Bit = null;
	if (!hasFloat32Data) {
		const fileName = file.name?.toLowerCase() || '';
		const isPNG = file.type === 'image/png' || fileName.endsWith('.png');
		const isTIFF = file.type === 'image/tiff' || fileName.endsWith('.tif') || fileName.endsWith('.tiff');

		if (isPNG) {
			try {
				const buffer = await file.arrayBuffer();
				const decoded = await decodePNG(buffer);
				if (decoded.depth === 16 && decoded.float32Data) {
					decoded16Bit = {
						data: decoded.float32Data,
						width: decoded.width,
						height: decoded.height
					};
				}
			} catch (err) {
				console.warn('Failed to decode PNG:', err);
			}
		} else if (isTIFF) {
			try {
				const buffer = await file.arrayBuffer();
				const decoded = await decodeTIFF(buffer);
				// decodeTIFF always returns float32Data (even for 8-bit source)
				decoded16Bit = {
					data: decoded.float32Data,
					width: decoded.width,
					height: decoded.height
				};
				console.log(`TIFF decoded: ${decoded.width}x${decoded.height}, ${decoded.depth}-bit source`);
			} catch (err) {
				console.warn('Failed to decode TIFF:', err);
			}
		}
	}

	// Helper to finalize image loading
	function finalizeImageLoad(width, height, imageDataForCanvas) {
		// Don't resize canvas yet - store dimensions to apply right before rendering
		// This prevents the canvas from going blank while processing
		pendingCanvasDimensions = { width, height };

		// Only get context if canvas needs to be initialized
		if (!ctx) {
			ctx = canvas.value.getContext('2d', { willReadFrequently: true });
		}

		initCanvas = canvas;
		// Copy imageDataForCanvas directly instead of reading from canvas
		initCanvasImageData = new ImageData(
			new Uint8ClampedArray(imageDataForCanvas.data),
			width,
			height
		);
		gainedImageData = new ImageData(width, height);
		preNoiseReducedImageData = new ImageData(width, height);
		sharpenedImageData = new ImageData(width, height);

		// Initialize 16-bit image container
		if (hasFloat32Data) {
			image16 = Image16.fromFloat32Array(props.float32Data, props.imageDimensions.width, props.imageDimensions.height);
			console.log('16-bit image initialized from stacking data:', props.imageDimensions.width, 'x', props.imageDimensions.height);
			// Only a buffer handed over by the stacker gets checked: a file the
			// user opened here themselves is theirs, and a black one is not my
			// bug to apologise for. The same test says whether there is a stack
			// worth attaching to a report.
			stackImageBlob.value = file instanceof Blob ? file : null;
			checkStackBrightness(props.float32Data, props.imageDimensions.width, props.imageDimensions.height);
			// After the brightness check, so a black stack keeps the report form
			// to itself.
			maybeShowWelcome();
		} else if (decoded16Bit) {
			stackImageBlob.value = null;
			image16 = Image16.fromFloat32Array(decoded16Bit.data, decoded16Bit.width, decoded16Bit.height);
			console.log('16-bit image initialized from decoded file:', decoded16Bit.width, 'x', decoded16Bit.height);
		} else {
			stackImageBlob.value = null;
			image16 = Image16.fromImageData(initCanvasImageData);
			console.log('8-bit image loaded:', width, 'x', height);
		}
		sharpenedImage16 = null;

		// Initialize WebGL2 for GPU-accelerated color adjustments
		useWebGL2 = initWebGL2(width, height);

		isLoadingImage.value = false;

		// Frame the canvas in its container
		nextTick(() => {
			frameLoadedCanvas();
		});

		// Run processing immediately (skip debounce) so the processed image appears quickly
		applyProcessing.cancel();
		applyProcessingInternal();
	}

	// If we decoded the image ourselves (TIFF or 16-bit PNG), create canvas from decoded data
	// This handles browsers that don't support TIFF natively (Chrome, Firefox)
	if (decoded16Bit) {
		const { data, width, height } = decoded16Bit;
		const imageData = new ImageData(width, height);
		const pixels = imageData.data;

		// Convert Float32 (0-1) to Uint8 (0-255) for canvas display
		for (let i = 0; i < width * height; i++) {
			pixels[i * 4] = Math.round(Math.min(1, Math.max(0, data[i * 4])) * 255);
			pixels[i * 4 + 1] = Math.round(Math.min(1, Math.max(0, data[i * 4 + 1])) * 255);
			pixels[i * 4 + 2] = Math.round(Math.min(1, Math.max(0, data[i * 4 + 2])) * 255);
			pixels[i * 4 + 3] = Math.round(Math.min(1, Math.max(0, data[i * 4 + 3])) * 255);
		}

		finalizeImageLoad(width, height, imageData);
		return;
	}

	// For other formats, use browser's native image decoding
	const img = new Image();
	img.onload = function() {
		canvas.value.width = img.width;
		canvas.value.height = img.height;
		ctx = canvas.value.getContext('2d', { willReadFrequently: true });
		ctx.drawImage(img, 0, 0);
		const imageData = ctx.getImageData(0, 0, img.width, img.height);

		finalizeImageLoad(img.width, img.height, imageData);
	};
	img.onerror = function() {
		console.error('Browser failed to load image:', file.name);
		isLoadingImage.value = false;
	};
	img.src = URL.createObjectURL(file);
}

// Apply color adjustments in 16-bit (Float32Array, 0.0-1.0 range)
function applyColorAdjustments16(data, width, height, gainVal, contrastVal, gammaVal, saturationVal, vibranceVal, saturationRepeatsVal = 1) {
	const newData = new Float32Array(data.length);
	const invGamma = 1 / gammaVal;
	const pixelCount = width * height;

	for (let i = 0; i < pixelCount; i++) {
		const idx = i * 4;
		let r = data[idx];
		let g = data[idx + 1];
		let b = data[idx + 2];

		// Apply gain
		r *= gainVal;
		g *= gainVal;
		b *= gainVal;

		// Clamp before gamma (need positive values for pow)
		r = Math.max(0, r);
		g = Math.max(0, g);
		b = Math.max(0, b);

		// Apply gamma
		r = Math.pow(r, invGamma);
		g = Math.pow(g, invGamma);
		b = Math.pow(b, invGamma);

		// Apply contrast: (value - 0.5) * contrast + 0.5
		r = (r - 0.5) * contrastVal + 0.5;
		g = (g - 0.5) * contrastVal + 0.5;
		b = (b - 0.5) * contrastVal + 0.5;

		// Apply vibrance (saturation that affects less-saturated colors more)
		if (vibranceVal !== 0) {
			const maxC = Math.max(r, g, b);
			const minC = Math.min(r, g, b);
			const currentSat = maxC > 0 ? (maxC - minC) / maxC : 0;
			const vibranceAmount = vibranceVal * (1 - currentSat);
			const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
			r = r + (r - lum) * vibranceAmount;
			g = g + (g - lum) * vibranceAmount;
			b = b + (b - lum) * vibranceAmount;
		}

		// Apply saturation (repeated for smoother boosting)
		for (let rep = 0; rep < saturationRepeatsVal; rep++) {
			const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
			r = lum + saturationVal * (r - lum);
			g = lum + saturationVal * (g - lum);
			b = lum + saturationVal * (b - lum);
		}

		// Final clamp to 0-1
		newData[idx] = Math.max(0, Math.min(1, r));
		newData[idx + 1] = Math.max(0, Math.min(1, g));
		newData[idx + 2] = Math.max(0, Math.min(1, b));
		newData[idx + 3] = data[idx + 3]; // Alpha unchanged
	}

	return newData;
}

// Apply circular edge mask - pixels outside the circle become the background color
// With anti-aliased edge: 1px outside = 50% blend, 2px outside = 20% blend, beyond = 0%
function applyEdgeMaskToData(data, width, height) {
	const newData = new Float32Array(data.length);
	const cx = edgeMaskCenterX.value;
	const cy = edgeMaskCenterY.value;
	const r = edgeMaskRadius.value;
	const [bgR, bgG, bgB] = edgeMaskBackgroundColor.value;

	for (let y = 0; y < height; y++) {
		for (let x = 0; x < width; x++) {
			const idx = (y * width + x) * 4;
			const dx = x - cx;
			const dy = y - cy;
			const dist = Math.sqrt(dx * dx + dy * dy);

			let blend; // 1 = full original, 0 = full background
			if (dist <= r) {
				blend = 1;
			} else if (dist <= r + 1) {
				blend = 0.8;
			} else if (dist <= r + 2) {
				blend = 0.5;
			} else if (dist <= r + 3) {
				blend = 0.2;
			} else {
				blend = 0;
			}

			newData[idx] = data[idx] * blend + bgR * (1 - blend);
			newData[idx + 1] = data[idx + 1] * blend + bgG * (1 - blend);
			newData[idx + 2] = data[idx + 2] * blend + bgB * (1 - blend);
			newData[idx + 3] = data[idx + 3];
		}
	}

	return newData;
}

// Debounced processing - waits for user to stop dragging before heavy processing
const applyProcessingInternal = async() => {
	if (!image16) {
		console.warn('No image16 data available');
		return;
	}

	// Use pending dimensions if available (new image loading), otherwise current canvas size
	const width = pendingCanvasDimensions?.width ?? canvas?.value?.width;
	const height = pendingCanvasDimensions?.height ?? canvas?.value?.height;

	if (!width || !height) {
		console.warn('Canvas not available for processing');
		return;
	}

	isProcessing.value = true;

	let workingData = new Float32Array(image16.data); // Copy for processing

	// STEP 0: Chromatic aberration correction (FIRST - before any other processing)
	// This fixes spatial misalignment of color channels before sharpening amplifies artifacts
	workingData = applyChromaticAberrationCorrection16(
		workingData,
		width,
		height,
		fixedAberration.red,
		fixedAberration.blue
	);

	// STEP 0.5: Auto color balance (gray world)
	// Corrects color cast before sharpening amplifies color differences
	if (autoColorBalance.value) {
		workingData = applyAutoColorBalance16(workingData, width, height);
	}

	// STEP 0.6: Auto stretch (levels)
	// Stretches black/white points to full range before sharpening
	if (autoStretch.value && autoStretchAmount.value > 0) {
		workingData = applyAutoStretch16(workingData, width, height, autoStretchAmount.value / 100);
	}

	// STEP 1: Sharpening.
	// Advanced mode runs deconvolution and the band control in series:
	// deconvolution inverts the PSF (a restoration step, and its forward model
	// only holds on an unsharpened frame) and the bands then decide which scales
	// get emphasised. Outside advanced mode the three methods stay mutually
	// exclusive exactly as before.
	if (advancedSharpen.value) {
		if (deconvSupported.value && deconvRadius.value > 0) {
			try {
				const deconvolved = await deconvolveInWorker16(
					workingData, width, height,
					parseFloat(deconvRadius.value),
					parseInt(deconvIterations.value, 10)
				);
				if (deconvolved) workingData = deconvolved;
			} catch (e) {
				if (e.message === 'Deconv task superseded') {
					isProcessing.value = false;
					return;
				}
				console.warn('Deconvolution failed, continuing without it:', e.message);
				deconvProgress.value = 0;
			}
		}
		if (bandsAreActive.value) {
			try {
				workingData = await waveletSharpenInWorker16(
					workingData, width, height,
					waveletGains.value.slice(),
					waveletFloors.value.slice(),
					sharpenLuminanceOnly.value
				);
			} catch (e) {
				if (e.message !== 'Wavelet task superseded') {
					console.warn('Band sharpening failed:', e.message);
				}
				isProcessing.value = false;
				return;
			}
		}
	} else if (sharpeningMethod.value === 'usm' && usmAmount.value > 0) {
		try {
			workingData = await usmSharpenInWorker16(
				workingData,
				width,
				height,
				parseFloat(usmRadius.value),
				parseFloat(usmAmount.value),
				parseFloat(usmThreshold.value),
				sharpenLuminanceOnly.value
			);
		} catch (e) {
			console.log('USM rejected (newer task running)');
			isProcessing.value = false;
			return;
		}
	} else if (sharpeningMethod.value === 'wavelets' && waveletsAmount.value > 0) {
		try {
			workingData = await waveletSharpenInWorker16(
				workingData,
				width,
				height,
				bumpGains(parseFloat(waveletsAmount.value), parseFloat(waveletsRadius.value)),
				[0, 0, 0, 0, 0],
				sharpenLuminanceOnly.value
			);
		} catch (e) {
			if (e.message !== 'Wavelet task superseded') {
				console.warn('Wavelet sharpening failed:', e.message);
			}
			isProcessing.value = false;
			return;
		}
	} else if (sharpeningMethod.value === 'deconv' && deconvSupported.value && deconvRadius.value > 0) {
		// Deconvolution is an alternative to the two above, not a stage before
		// them: it inverts the blur rather than boosting edges, and running it
		// into a sharpener mostly amplifies the ringing a too-large PSF leaves.
		try {
			const deconvolved = await deconvolveInWorker16(
				workingData,
				width,
				height,
				parseFloat(deconvRadius.value),
				parseInt(deconvIterations.value, 10)
			);
			// null means WebGPU went away since the support check. Leaving the
			// image unsharpened beats failing the whole run.
			if (deconvolved) workingData = deconvolved;
		} catch (e) {
			if (e.message === 'Deconv task superseded') {
				isProcessing.value = false;
				return;
			}
			console.warn('Deconvolution failed, continuing without it:', e.message);
			deconvProgress.value = 0;
		}
	}

	// STEP 2: Apply color adjustments (WebGL2 or CPU fallback)
	if (useWebGL2) {
		const colorResult = processWithWebGL2(
			workingData,
			width,
			height,
			gain.value,
			contrast.value,
			gamma.value,
			saturation.value,
			vibrance.value,
			saturationRepeats.value
		);
		if (colorResult) {
			workingData = colorResult;
		} else {
			workingData = applyColorAdjustments16(workingData, width, height, gain.value, contrast.value, gamma.value, saturation.value, vibrance.value, saturationRepeats.value);
		}
	} else {
		workingData = applyColorAdjustments16(workingData, width, height, gain.value, contrast.value, gamma.value, saturation.value, vibrance.value, saturationRepeats.value);
	}

	// STEP 3: Noise reduction - WebGL2 Gaussian blur. A finishing pass over the
	// finished image, so band sharpening gets it too: the per-band floors clean
	// one scale each and leave the residual, and a hard gain earns a half-pixel
	// smooth after it. Unsharp mask and deconvolution still go without, their
	// artefact is ringing and blurring it back only spreads the halo.
	if ((advancedSharpen.value || sharpeningMethod.value === 'wavelets') && postNoiseReduction.value >= 3) {
		const ksize = parseInt(postNoiseReduction.value, 10) | 1;
		const blurResult = blurWithWebGL2(workingData, width, height, ksize);
		if (blurResult) {
			workingData = blurResult;
		}
	}

	// STEP 4: Apply edge mask (fill outside circle with background color)
	if (edgeMaskEnabled.value) {
		workingData = applyEdgeMaskToData(workingData, width, height);
	}

	// Store 16-bit result
	sharpenedImage16 = Image16.fromFloat32Array(workingData, width, height);

	// Convert to 8-bit for display
	sharpenedImageData = sharpenedImage16.toImageData();

	// Apply pending canvas dimensions only if size actually changed
	if (pendingCanvasDimensions) {
		const needsResize = canvas.value.width !== pendingCanvasDimensions.width ||
		                    canvas.value.height !== pendingCanvasDimensions.height;
		if (needsResize) {
			canvas.value.width = pendingCanvasDimensions.width;
			canvas.value.height = pendingCanvasDimensions.height;
			ctx = canvas.value.getContext('2d', { willReadFrequently: true });
		}
		pendingCanvasDimensions = null;
	}

	// Render processed image
	ctx.putImageData(sharpenedImageData, 0, 0);

	// Draw green circle overlay when in edge mask mode
	if (edgeMaskMode.value) {
		ctx.strokeStyle = '#00ff00';
		ctx.lineWidth = 2;
		ctx.beginPath();
		ctx.arc(edgeMaskCenterX.value, edgeMaskCenterY.value, edgeMaskRadius.value, 0, Math.PI * 2);
		ctx.stroke();
	}

	// Emit processed data for batch export. The signature rides along so a
	// holder of many stacks can tell which of its copies predate the settings
	// that are on screen now.
	if (sharpenedImage16) {
		emit('processed', {
			float32Data: sharpenedImage16.data,
			width: sharpenedImage16.width,
			height: sharpenedImage16.height,
			settings: postSettingsSignature()
		});
	}

	isProcessing.value = false;
};

// Debounce: wait 50ms after last input before processing (prevents memory buildup)
const applyProcessing = debounce(applyProcessingInternal, 50);

// WebGPU Richardson-Lucy deconvolution. Only one run is meaningful at a time:
// every slider change supersedes the one before it, and the result of a stale
// run would be applied to the wrong settings.
let deconvTaskId = 0;

async function deconvolveInWorker16(floatData, width, height, sigma, iterations) {
	deconvTaskId++;
	const currentTask = deconvTaskId;

	const t0 = performance.now();
	const result = await deconvolveGPU(floatData, width, height, sigma, iterations, (progress) => {
		if (deconvTaskId === currentTask) deconvProgress.value = progress;
	});
	// A run cannot be cancelled once it is on the GPU, so a superseded one is
	// let finish and then dropped. Throwing matches how the sharpening workers
	// signal the same thing to applyProcessingInternal.
	if (deconvTaskId !== currentTask) throw new Error('Deconv task superseded');
	deconvProgress.value = 0;

	console.log(`[Deconv] sigma=${sigma}, ${iterations} iterations, ${width}x${height} in ${Math.round(performance.now() - t0)}ms`);
	return result;
}

function logCopy(name, array){
	if( array === undefined ){
		console.log(name, 'undefined');
		return;
	}
	console.log(name, JSON.parse(JSON.stringify(array)));
}

function applyConditionalGain(imageData, gain, threshold, reducedGainFactor) {
	const data = imageData.data;
	const width = imageData.width;
	const height = imageData.height;
	const newData = new Uint8ClampedArray(data.length);

	for (let i = 0; i < data.length; i += 4) {
		// For RGB channels
		for (let j = 0; j < 3; j++) {
			const value = data[i + j];
			const applyFullGain = value > threshold; // Determine whether to apply full gain
			const effectiveGain = applyFullGain ? gain : gain * reducedGainFactor;
			newData[i + j] = value * effectiveGain;
		}
		// Copy the alpha channel without change
		newData[i + 3] = data[i + 3];
	}

	return new ImageData(newData, width, height);
}

// WebGPU is the primary path; the WASM worker below is the fallback for
// browsers without it. Wavelets are the main sharpening method, so unlike
// deconvolution this cannot simply be hidden when WebGPU is missing.
let waveletGpuUsable = true;
let waveletSeq = 0;

async function waveletSharpenInWorker16(data, width, height, gains, floors, luminanceOnly = false) {
	if (waveletGpuUsable) {
		// The WASM path rejects superseded tasks by id. The GPU path has no
		// such notion, so without this a slow older result could land after a
		// newer one and repaint a stale image mid-drag.
		const seq = ++waveletSeq;
		try {
			const out = await waveletBandsGPU(data, width, height, gains, floors, luminanceOnly);
			if (out) {
				if (seq !== waveletSeq) throw new Error('Wavelet task superseded');
				return out;
			}
			// null means no WebGPU at all. Stop asking.
			waveletGpuUsable = false;
		} catch (e) {
			if (e.message === 'Wavelet task superseded') throw e;
			console.warn('GPU wavelets failed, falling back to WASM:', e.message);
			waveletGpuUsable = false;
		}
	}
	return waveletSharpenInWasm16(data, width, height, gains, floors, luminanceOnly);
}

// Wavelet sharpening worker wrapper
let currentTaskId16 = 0;
let lastReturnedTaskId16 = 0;
function waveletSharpenInWasm16(data, width, height, gains, floors, luminanceOnly = false) {
	currentTaskId16++;
	const workerId = currentTaskId16 % waveletWorkers.length;
	const currentTask = currentTaskId16;

	return new Promise((resolve, reject) => {
		// Last line of defence. The spinner is driven by this promise settling,
		// so a worker that never replies pins it on screen with no way back
		// except changing another setting. Whatever goes wrong downstream, the
		// UI has to recover.
		const timer = setTimeout(() => {
			waveletWorkers[workerId].removeEventListener('message', handleWorkerMsg);
			reject(new Error('Wavelet worker did not respond within 30s'));
		}, 30000);

		function handleWorkerMsg(e) {
			clearTimeout(timer);
			waveletWorkers[workerId].removeEventListener('message', handleWorkerMsg);

			if (!e.data) {
				reject(new Error('Wavelet worker returned no data (likely out of memory)'));
				return;
			}
			if (e.data.error) {
				reject(new Error(`Wavelet worker error: ${e.data.error}`));
				return;
			}

			const { imageData: resultData, taskId, is16bit } = e.data;

			if (currentTask === taskId || taskId > lastReturnedTaskId16) {
				lastReturnedTaskId16 = taskId;
				// Result is already Float32Array
				resolve(resultData);
			} else {
				console.log('reject 16-bit wavelet', currentTask, taskId);
				reject(new Error('Wavelet task superseded'));
			}
		}

		waveletWorkers[workerId].addEventListener('message', handleWorkerMsg);

		// Send copy to worker (no transfer to avoid data corruption issues)
		const dataCopy = new Float32Array(data);
		waveletWorkers[workerId].postMessage(
			{ imageData: dataCopy, width, height, gains: Float32Array.from(gains), floors: Float32Array.from(floors), taskId: currentTask, is16bit: true, luminanceOnly }
		);
	});
}

// 16-bit USM sharpening worker wrapper
let usmTaskId16 = 0;
let lastUsmTaskId16 = 0;
function usmSharpenInWorker16(data, width, height, radius, amount, threshold, luminanceOnly = false) {
	usmTaskId16++;
	const currentTask = usmTaskId16;

	return new Promise((resolve, reject) => {
		function handleWorkerMsg(e) {
			usmWorker.removeEventListener('message', handleWorkerMsg);

			if (!e.data) {
				reject(new Error('USM worker returned no data (likely out of memory)'));
				return;
			}
			if (e.data.error) {
				reject(new Error(`USM worker error: ${e.data.error}`));
				return;
			}

			const { imageData: resultData, taskId, is16bit } = e.data;

			if (currentTask === taskId || taskId > lastUsmTaskId16) {
				lastUsmTaskId16 = taskId;
				// Result is already Float32Array
				resolve(resultData);
			} else {
				reject(new Error('USM task superseded'));
			}
		}

		usmWorker.addEventListener('message', handleWorkerMsg);

		// Send copy to worker (no transfer to avoid data corruption issues)
		const dataCopy = new Float32Array(data);
		usmWorker.postMessage(
			{ imageData: dataCopy, width, height, radius, amount, threshold, taskId: currentTask, is16bit: true, luminanceOnly }
		);
	});
}

let fixedAberration = reactive({});

// ==================== CHROMATIC ABERRATION CORRECTION ====================
// These functions work on image data directly (not canvas) for proper pipeline integration

// Apply chromatic aberration correction to 16-bit Float32Array data
function applyChromaticAberrationCorrection16(data, width, height, redOffset, blueOffset) {
	const hasRedOffset = redOffset && (redOffset.x || redOffset.y);
	const hasBlueOffset = blueOffset && (blueOffset.x || blueOffset.y);

	if (!hasRedOffset && !hasBlueOffset) return data;

	const result = new Float32Array(data.length);
	// Copy all data first (we'll overwrite shifted channels)
	result.set(data);

	// Apply red channel shift
	if (hasRedOffset) {
		shiftChannel16(data, result, width, height, 0, -(redOffset.x || 0), -(redOffset.y || 0));
	}

	// Apply blue channel shift
	if (hasBlueOffset) {
		shiftChannel16(data, result, width, height, 2, -(blueOffset.x || 0), -(blueOffset.y || 0));
	}

	return result;
}

// Shift a single channel using bilinear interpolation (16-bit)
function shiftChannel16(srcData, dstData, width, height, channelIndex, offsetX, offsetY) {
	const needsInterpolation = (offsetX % 1 !== 0) || (offsetY % 1 !== 0);

	for (let y = 0; y < height; y++) {
		for (let x = 0; x < width; x++) {
			const dstIdx = (y * width + x) * 4 + channelIndex;

			const srcX = x + offsetX;
			const srcY = y + offsetY;

			if (needsInterpolation) {
				// Bilinear interpolation for sub-pixel precision
				const x0 = Math.floor(srcX);
				const y0 = Math.floor(srcY);
				const x1 = x0 + 1;
				const y1 = y0 + 1;
				const fx = srcX - x0;
				const fy = srcY - y0;

				if (x0 >= 0 && x1 < width && y0 >= 0 && y1 < height) {
					const v00 = srcData[(y0 * width + x0) * 4 + channelIndex];
					const v01 = srcData[(y0 * width + x1) * 4 + channelIndex];
					const v10 = srcData[(y1 * width + x0) * 4 + channelIndex];
					const v11 = srcData[(y1 * width + x1) * 4 + channelIndex];

					dstData[dstIdx] = v00 * (1 - fx) * (1 - fy) +
					                  v01 * fx * (1 - fy) +
					                  v10 * (1 - fx) * fy +
					                  v11 * fx * fy;
				} else {
					// Edge case: clamp to nearest valid pixel
					const clampedX = Math.max(0, Math.min(width - 1, Math.round(srcX)));
					const clampedY = Math.max(0, Math.min(height - 1, Math.round(srcY)));
					dstData[dstIdx] = srcData[(clampedY * width + clampedX) * 4 + channelIndex];
				}
			} else {
				// Integer offset - direct lookup
				const srcXi = Math.round(srcX);
				const srcYi = Math.round(srcY);

				if (srcXi >= 0 && srcXi < width && srcYi >= 0 && srcYi < height) {
					dstData[dstIdx] = srcData[(srcYi * width + srcXi) * 4 + channelIndex];
				} else {
					// Edge case: clamp to nearest valid pixel
					const clampedX = Math.max(0, Math.min(width - 1, srcXi));
					const clampedY = Math.max(0, Math.min(height - 1, srcYi));
					dstData[dstIdx] = srcData[(clampedY * width + clampedX) * 4 + channelIndex];
				}
			}
		}
	}
}

// ==================== AUTO COLOR BALANCE ====================
// Gray World assumption: adjusts R/G/B so their averages match (using green as reference)

// Apply auto color balance to 16-bit Float32Array data
function applyAutoColorBalance16(data, width, height) {
	const pixelCount = width * height;

	// Calculate average for each channel
	let sumR = 0, sumG = 0, sumB = 0;
	for (let i = 0; i < pixelCount; i++) {
		const idx = i * 4;
		sumR += data[idx];
		sumG += data[idx + 1];
		sumB += data[idx + 2];
	}

	const avgR = sumR / pixelCount;
	const avgG = sumG / pixelCount;
	const avgB = sumB / pixelCount;

	// Use green as reference (typically most accurate in camera sensors)
	// Calculate scale factors to match green's average
	const scaleR = avgG / avgR;
	const scaleB = avgG / avgB;

	// Skip if already balanced (within 0.1% tolerance)
	if (Math.abs(scaleR - 1) < 0.001 && Math.abs(scaleB - 1) < 0.001) {
		return data;
	}

	console.log(`Auto color balance: R×${scaleR.toFixed(3)}, B×${scaleB.toFixed(3)}`);

	// Apply scaling
	const result = new Float32Array(data.length);
	for (let i = 0; i < pixelCount; i++) {
		const idx = i * 4;
		result[idx] = Math.min(1, data[idx] * scaleR);
		result[idx + 1] = data[idx + 1]; // Green unchanged
		result[idx + 2] = Math.min(1, data[idx + 2] * scaleB);
		result[idx + 3] = data[idx + 3]; // Alpha unchanged
	}

	return result;
}

// ==================== AUTO STRETCH ====================
// Applies levels adjustment: maps black/white points to 0/1 range

function applyAutoStretch16(data, width, height, amount = 1) {
	const pixelCount = width * height;

	// Sample every Nth pixel for speed (max ~100k samples)
	const sampleStep = Math.max(1, Math.floor(pixelCount / 100000));

	// Collect luminance values (excluding near-black background)
	const luminances = [];
	for (let i = 0; i < pixelCount; i += sampleStep) {
		const idx = i * 4;
		const r = data[idx];
		const g = data[idx + 1];
		const b = data[idx + 2];
		// Standard luminance formula
		const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
		// Skip pure black pixels (likely background)
		if (lum > 0.005) {
			luminances.push(lum);
		}
	}

	if (luminances.length < 100) {
		console.warn('Auto stretch: not enough non-black pixels, skipping');
		return data;
	}

	// Sort to find percentiles
	luminances.sort((a, b) => a - b);

	// Find 0.5% and 99.5% percentiles
	const lowIdx = Math.floor(luminances.length * 0.005);
	const highIdx = Math.floor(luminances.length * 0.995);
	const blackPoint = luminances[lowIdx];
	const whitePoint = luminances[highIdx];
	const range = whitePoint - blackPoint;

	if (range < 0.01) {
		console.warn('Auto stretch: image already has full range, skipping');
		return data;
	}

	console.log(`Auto stretch: black=${blackPoint.toFixed(4)}, white=${whitePoint.toFixed(4)}, range=${range.toFixed(4)}`);

	// Apply levels with headroom for sharpening
	// Stretch to 0.0-0.9 range (90%) to leave room for wavelet boosts
	const targetMax = 0.9;
	const scale = targetMax / range;

	const inv = 1 - amount;
	const result = new Float32Array(data.length);
	for (let i = 0; i < pixelCount; i++) {
		const idx = i * 4;
		const r = data[idx];
		const g = data[idx + 1];
		const b = data[idx + 2];
		const sr = Math.max(0, Math.min(1, (r - blackPoint) * scale));
		const sg = Math.max(0, Math.min(1, (g - blackPoint) * scale));
		const sb = Math.max(0, Math.min(1, (b - blackPoint) * scale));
		result[idx] = r * inv + sr * amount;
		result[idx + 1] = g * inv + sg * amount;
		result[idx + 2] = b * inv + sb * amount;
		result[idx + 3] = data[idx + 3]; // Alpha unchanged
	}

	return result;
}

// Crop functions
function startCropMode() {
	cropMode.value = true;
	cropSelection.value = null;

	// Add mouse event listeners to canvas
	const canvasEl = canvas.value;
	canvasEl.style.cursor = 'crosshair';
	canvasEl.addEventListener('mousedown', onCropMouseDown);
	canvasEl.addEventListener('mousemove', onCropMouseMove);
	canvasEl.addEventListener('mouseup', onCropMouseUp);

	// Add keyboard listener for Escape
	document.addEventListener('keydown', onCropKeyDown);
}

function onCropKeyDown(e) {
	if (e.key === 'Escape') {
		cancelCrop();
	}
}

function cancelCrop() {
	cropMode.value = false;
	cropSelection.value = null;
	cropStart = null;

	// Remove event listeners and restore canvas
	const canvasEl = canvas.value;
	canvasEl.style.cursor = 'default';
	canvasEl.removeEventListener('mousedown', onCropMouseDown);
	canvasEl.removeEventListener('mousemove', onCropMouseMove);
	canvasEl.removeEventListener('mouseup', onCropMouseUp);
	document.removeEventListener('keydown', onCropKeyDown);

	// Redraw to remove selection rectangle
	applyProcessing();
}

function onCropMouseDown(e) {
	const rect = canvas.value.getBoundingClientRect();
	const scaleX = canvas.value.width / rect.width;
	const scaleY = canvas.value.height / rect.height;

	cropStart = {
		x: Math.round((e.clientX - rect.left) * scaleX),
		y: Math.round((e.clientY - rect.top) * scaleY)
	};
	cropSelection.value = null;
}

function onCropMouseMove(e) {
	if (!cropStart) return;

	const rect = canvas.value.getBoundingClientRect();
	const scaleX = canvas.value.width / rect.width;
	const scaleY = canvas.value.height / rect.height;

	const currentX = Math.round((e.clientX - rect.left) * scaleX);
	const currentY = Math.round((e.clientY - rect.top) * scaleY);

	// Calculate selection rectangle (handle negative drag)
	const x = Math.min(cropStart.x, currentX);
	const y = Math.min(cropStart.y, currentY);
	const width = Math.abs(currentX - cropStart.x);
	const height = Math.abs(currentY - cropStart.y);

	// Clamp to canvas bounds
	cropSelection.value = {
		x: Math.max(0, x),
		y: Math.max(0, y),
		width: Math.min(width, canvas.value.width - x),
		height: Math.min(height, canvas.value.height - y)
	};

	// Draw selection rectangle
	drawCropOverlay();
}

function onCropMouseUp(e) {
	cropStart = null;
	// Keep selection visible for confirmation
}

function drawCropOverlay() {
	if (!cropSelection.value || !sharpenedImageData) return;

	// Redraw the current processed image
	ctx.putImageData(sharpenedImageData, 0, 0);

	const sel = cropSelection.value;

	// Draw semi-transparent overlay outside selection
	ctx.fillStyle = 'rgba(0, 0, 0, 0.5)';
	// Top
	ctx.fillRect(0, 0, canvas.value.width, sel.y);
	// Bottom
	ctx.fillRect(0, sel.y + sel.height, canvas.value.width, canvas.value.height - sel.y - sel.height);
	// Left
	ctx.fillRect(0, sel.y, sel.x, sel.height);
	// Right
	ctx.fillRect(sel.x + sel.width, sel.y, canvas.value.width - sel.x - sel.width, sel.height);

	// Draw selection border
	ctx.strokeStyle = '#00ff00';
	ctx.lineWidth = 2;
	ctx.strokeRect(sel.x, sel.y, sel.width, sel.height);

	// Show dimensions
	ctx.fillStyle = '#00ff00';
	ctx.font = '14px sans-serif';
	ctx.fillText(`${sel.width} x ${sel.height}`, sel.x + 5, sel.y + sel.height - 5);
}

function applyCrop() {
	if (!cropSelection.value) return;

	// Remove edge mask since coordinates become invalid after crop
	edgeMaskEnabled.value = false;

	const sel = cropSelection.value;

	// Save current state for undo (both 8-bit and 16-bit)
	preCropImageData = new ImageData(
		new Uint8ClampedArray(initCanvasImageData.data),
		initCanvasImageData.width,
		initCanvasImageData.height
	);
	preCropImage16 = image16.clone();
	preCropRotationState = {
		preRotationImage16: preRotationImage16 ? preRotationImage16.clone() : null,
		hasAppliedRotation: hasAppliedRotation.value,
		appliedRotation,
		rotation: rotation.value
	};
	canUndoCrop.value = true;

	// Crop from 16-bit image16 directly to preserve precision
	const srcWidth = image16.width;
	const srcData = image16.data;
	const croppedFloatData = new Float32Array(sel.width * sel.height * 4);

	for (let y = 0; y < sel.height; y++) {
		for (let x = 0; x < sel.width; x++) {
			const srcIdx = ((sel.y + y) * srcWidth + (sel.x + x)) * 4;
			const dstIdx = (y * sel.width + x) * 4;
			croppedFloatData[dstIdx] = srcData[srcIdx];
			croppedFloatData[dstIdx + 1] = srcData[srcIdx + 1];
			croppedFloatData[dstIdx + 2] = srcData[srcIdx + 2];
			croppedFloatData[dstIdx + 3] = srcData[srcIdx + 3];
		}
	}

	// Update canvas size
	canvas.value.width = sel.width;
	canvas.value.height = sel.height;

	// Update 16-bit image container from cropped float data
	image16 = Image16.fromFloat32Array(croppedFloatData, sel.width, sel.height);
	sharpenedImage16 = null;

	// Clear rotation backup (no longer valid for cropped dimensions)
	preRotationImage16 = null;
	hasAppliedRotation.value = false;
	appliedRotation = 0;
	rotation.value = 0;

	// Derive 8-bit initCanvasImageData from 16-bit for compatibility
	initCanvasImageData = image16.toImageData();
	gainedImageData = new ImageData(sel.width, sel.height);
	preNoiseReducedImageData = new ImageData(sel.width, sel.height);
	sharpenedImageData = new ImageData(sel.width, sel.height);

	// Clear caches
	prevValues = {};

	// Keep existing RGB alignment - CA is a global optical property, same offset applies to cropped region
	// (Don't re-run auto-alignment on crop - correlation often fails on smaller/different regions)

	// Reinitialize WebGL2 for new dimensions
	useWebGL2 = initWebGL2(sel.width, sel.height);

	// Adjust canvas position so cropped area stays in the same screen location
	zoomableCanvasRef.value?.adjustPositionForCrop(sel);

	// Exit crop mode
	cropMode.value = false;
	cropSelection.value = null;
	cropStart = null;

	const canvasEl = canvas.value;
	canvasEl.style.cursor = 'default';
	canvasEl.removeEventListener('mousedown', onCropMouseDown);
	canvasEl.removeEventListener('mousemove', onCropMouseMove);
	canvasEl.removeEventListener('mouseup', onCropMouseUp);
	document.removeEventListener('keydown', onCropKeyDown);

	// Reprocess with existing alignment settings
	applyProcessing();
}

function undoCrop() {
	if (!preCropImageData) return;

	// Restore canvas size
	canvas.value.width = preCropImageData.width;
	canvas.value.height = preCropImageData.height;

	// Restore 16-bit image from backup (or fall back to 8-bit conversion)
	if (preCropImage16) {
		image16 = preCropImage16;
		initCanvasImageData = image16.toImageData();
	} else {
		initCanvasImageData = preCropImageData;
		image16 = Image16.fromImageData(initCanvasImageData);
	}
	gainedImageData = new ImageData(preCropImageData.width, preCropImageData.height);
	preNoiseReducedImageData = new ImageData(preCropImageData.width, preCropImageData.height);
	sharpenedImageData = new ImageData(preCropImageData.width, preCropImageData.height);
	sharpenedImage16 = null;

	// Restore rotation state
	if (preCropRotationState) {
		preRotationImage16 = preCropRotationState.preRotationImage16;
		hasAppliedRotation.value = preCropRotationState.hasAppliedRotation;
		appliedRotation = preCropRotationState.appliedRotation;
		rotation.value = preCropRotationState.rotation;
	}

	// Force reprocess by clearing cached values
	prevValues = {};

	// Keep existing RGB alignment - CA is a global optical property

	preCropImageData = null;
	preCropImage16 = null;
	preCropRotationState = null;
	canUndoCrop.value = false;

	// Reinitialize WebGL2 for restored dimensions
	useWebGL2 = initWebGL2(canvas.value.width, canvas.value.height);

	// Reprocess with existing alignment settings
	applyProcessing();

	// Recenter the canvas since the image is now larger
	zoomableCanvasRef.value?.centerCanvas();
}

// Rotation functions
function previewRotation() {
	// Show CSS rotation preview (difference from applied rotation)
	previewRotationAngle.value = rotation.value - appliedRotation;
}

async function applyRotation() {
	// If rotation is same as already applied, nothing to do
	if (rotation.value === appliedRotation) {
		previewRotationAngle.value = 0;
		return;
	}

	// If rotation is 0 and we have applied rotation, reset instead
	if (rotation.value === 0 && hasAppliedRotation.value) {
		resetRotation();
		return;
	}

	// Image can still be loading if the user drags the rotation slider before
	// loadImage() has produced image16. EISE-Q6: null.clone() on iOS Safari.
	if (!image16) return;

	// Remove edge mask since coordinates become invalid after rotation
	edgeMaskEnabled.value = false;

	// Save backup before first rotation
	if (!preRotationImage16) {
		preRotationImage16 = image16.clone();
	}

	// Rotate from the original backup (not current state - avoids accumulated interpolation).
	// GPU bicubic when available; falls back to CPU bilinear. Bilinear on near-Nyquist
	// detail produces visible moiré on stacked planetary images.
	image16 = await preRotationImage16.rotateAsync(rotation.value);
	sharpenedImage16 = null;

	// Convert rotated Image16 to ImageData for display
	const rotatedData = image16.toImageData();

	// Update canvas size
	canvas.value.width = rotatedData.width;
	canvas.value.height = rotatedData.height;

	// Update all image data references
	initCanvasImageData = rotatedData;
	gainedImageData = new ImageData(rotatedData.width, rotatedData.height);
	preNoiseReducedImageData = new ImageData(rotatedData.width, rotatedData.height);
	sharpenedImageData = new ImageData(rotatedData.width, rotatedData.height);

	// Clear caches
	prevValues = {};

	// Keep existing RGB alignment - CA is a global optical property

	// Reinitialize WebGL2 for new dimensions
	useWebGL2 = initWebGL2(rotatedData.width, rotatedData.height);

	hasAppliedRotation.value = true;
	appliedRotation = rotation.value;

	// Clear CSS preview after pixels are rotated
	previewRotationAngle.value = 0;

	// Reprocess with existing alignment settings
	applyProcessing();
}

function resetRotation() {
	// Clear CSS preview
	previewRotationAngle.value = 0;

	if (!preRotationImage16) {
		rotation.value = 0;
		appliedRotation = 0;
		return;
	}

	// Restore from 16-bit backup
	image16 = preRotationImage16.clone();
	sharpenedImage16 = null;

	// Convert to ImageData for display
	initCanvasImageData = image16.toImageData();

	// Restore canvas size
	canvas.value.width = initCanvasImageData.width;
	canvas.value.height = initCanvasImageData.height;

	gainedImageData = new ImageData(initCanvasImageData.width, initCanvasImageData.height);
	preNoiseReducedImageData = new ImageData(initCanvasImageData.width, initCanvasImageData.height);
	sharpenedImageData = new ImageData(initCanvasImageData.width, initCanvasImageData.height);

	// Clear caches
	prevValues = {};

	// Keep existing RGB alignment - CA is a global optical property

	// Clear backup and reset values
	preRotationImage16 = null;
	rotation.value = 0;
	appliedRotation = 0;
	hasAppliedRotation.value = false;

	// Reinitialize WebGL2 for original dimensions
	useWebGL2 = initWebGL2(canvas.value.width, canvas.value.height);

	// Reprocess with existing alignment settings
	applyProcessing();
}

// ============ Edge Mask Functions ============

function startEdgeMaskMode() {
	edgeMaskMode.value = true;

	// Only auto-detect if no mask exists yet; otherwise keep existing position
	if (!edgeMaskEnabled.value) {
		autoDetectEdgeMaskCircle();
	}

	// Add mouse event listeners to canvas
	const canvasEl = canvas.value;
	canvasEl.style.cursor = 'move';
	canvasEl.addEventListener('mousedown', onEdgeMaskMouseDown);
	canvasEl.addEventListener('mousemove', onEdgeMaskMouseMove);
	canvasEl.addEventListener('mouseup', onEdgeMaskMouseUp);
	document.addEventListener('keydown', onEdgeMaskKeyDown);

	// Redraw with the green circle
	applyProcessing();
}

function autoDetectEdgeMaskCircle() {
	if (!initCanvasImageData) return;

	const width = initCanvasImageData.width;
	const height = initCanvasImageData.height;
	const data = image16 ? image16.data : initCanvasImageData.data;
	const isFloat = image16 !== null;

	// Find bounding box of bright pixels
	let minX = width, maxX = 0, minY = height, maxY = 0;
	const threshold = isFloat ? 0.1 : 25;

	for (let y = 0; y < height; y++) {
		for (let x = 0; x < width; x++) {
			const idx = (y * width + x) * 4;
			const brightness = isFloat
				? (data[idx] + data[idx + 1] + data[idx + 2]) / 3
				: (data[idx] + data[idx + 1] + data[idx + 2]) / 3;
			if (brightness > threshold) {
				minX = Math.min(minX, x);
				maxX = Math.max(maxX, x);
				minY = Math.min(minY, y);
				maxY = Math.max(maxY, y);
			}
		}
	}

	if (maxX > minX && maxY > minY) {
		edgeMaskCenterX.value = (minX + maxX) / 2;
		edgeMaskCenterY.value = (minY + maxY) / 2;
		// Use the larger dimension for radius, add small margin
		edgeMaskRadius.value = Math.max(maxX - minX, maxY - minY) / 2 + 5;
	} else {
		// Fallback to center of image
		edgeMaskCenterX.value = width / 2;
		edgeMaskCenterY.value = height / 2;
		edgeMaskRadius.value = Math.min(width, height) / 3;
	}
}

function onEdgeMaskKeyDown(e) {
	if (e.key === 'Escape') {
		cancelEdgeMask();
	}
}

function cancelEdgeMask() {
	edgeMaskMode.value = false;

	const canvasEl = canvas.value;
	canvasEl.style.cursor = 'default';
	canvasEl.removeEventListener('mousedown', onEdgeMaskMouseDown);
	canvasEl.removeEventListener('mousemove', onEdgeMaskMouseMove);
	canvasEl.removeEventListener('mouseup', onEdgeMaskMouseUp);
	document.removeEventListener('keydown', onEdgeMaskKeyDown);

	applyProcessing();
}

function onEdgeMaskMouseDown(e) {
	const rect = canvas.value.getBoundingClientRect();
	const scaleX = canvas.value.width / rect.width;
	const scaleY = canvas.value.height / rect.height;
	const x = (e.clientX - rect.left) * scaleX;
	const y = (e.clientY - rect.top) * scaleY;

	const dx = x - edgeMaskCenterX.value;
	const dy = y - edgeMaskCenterY.value;
	const dist = Math.sqrt(dx * dx + dy * dy);

	// Check if near the edge (within 15px for resize)
	if (Math.abs(dist - edgeMaskRadius.value) < 15) {
		edgeMaskResizing = true;
		edgeMaskOriginalRadius = edgeMaskRadius.value;
	} else if (dist < edgeMaskRadius.value) {
		// Inside circle - drag to move
		edgeMaskDragging = true;
		edgeMaskDragStart = { x, y };
		edgeMaskOriginalCenter = { x: edgeMaskCenterX.value, y: edgeMaskCenterY.value };
	}
}

function onEdgeMaskMouseMove(e) {
	const rect = canvas.value.getBoundingClientRect();
	const scaleX = canvas.value.width / rect.width;
	const scaleY = canvas.value.height / rect.height;
	const x = (e.clientX - rect.left) * scaleX;
	const y = (e.clientY - rect.top) * scaleY;

	if (edgeMaskDragging) {
		const dx = x - edgeMaskDragStart.x;
		const dy = y - edgeMaskDragStart.y;
		edgeMaskCenterX.value = edgeMaskOriginalCenter.x + dx;
		edgeMaskCenterY.value = edgeMaskOriginalCenter.y + dy;
		redrawEdgeMaskCircle();
	} else if (edgeMaskResizing) {
		const dx = x - edgeMaskCenterX.value;
		const dy = y - edgeMaskCenterY.value;
		edgeMaskRadius.value = Math.max(10, Math.sqrt(dx * dx + dy * dy));
		redrawEdgeMaskCircle();
	} else {
		// Update cursor based on position
		const dx = x - edgeMaskCenterX.value;
		const dy = y - edgeMaskCenterY.value;
		const dist = Math.sqrt(dx * dx + dy * dy);
		if (Math.abs(dist - edgeMaskRadius.value) < 15) {
			canvas.value.style.cursor = 'ew-resize';
		} else if (dist < edgeMaskRadius.value) {
			canvas.value.style.cursor = 'move';
		} else {
			canvas.value.style.cursor = 'default';
		}
	}
}

function onEdgeMaskMouseUp() {
	edgeMaskDragging = false;
	edgeMaskResizing = false;
}

function applyEdgeMask() {
	// Sample background color from corners
	sampleBackgroundColor();

	edgeMaskEnabled.value = true;
	edgeMaskMode.value = false;

	const canvasEl = canvas.value;
	canvasEl.style.cursor = 'default';
	canvasEl.removeEventListener('mousedown', onEdgeMaskMouseDown);
	canvasEl.removeEventListener('mousemove', onEdgeMaskMouseMove);
	canvasEl.removeEventListener('mouseup', onEdgeMaskMouseUp);
	document.removeEventListener('keydown', onEdgeMaskKeyDown);

	applyProcessing();
}

function sampleBackgroundColor() {
	if (!image16) return;

	const width = canvas.value.width;
	const height = canvas.value.height;
	const data = image16.data;
	const cx = edgeMaskCenterX.value;
	const cy = edgeMaskCenterY.value;
	const r = edgeMaskRadius.value;
	const rSq = r * r;

	// Collect minimum channel values from all pixels outside the mask circle
	const darkValues = [];

	for (let y = 0; y < height; y++) {
		for (let x = 0; x < width; x++) {
			const dx = x - cx;
			const dy = y - cy;
			const distSq = dx * dx + dy * dy;

			// Only sample pixels outside the circle
			if (distSq > rSq) {
				const idx = (y * width + x) * 4;
				const pr = data[idx];
				const pg = data[idx + 1];
				const pb = data[idx + 2];
				// Use minimum channel to ignore color fringe contamination
				const minChannel = Math.min(pr, pg, pb);
				darkValues.push(minChannel);
			}
		}
	}

	if (darkValues.length === 0) {
		edgeMaskBackgroundColor.value = [0, 0, 0];
		return;
	}

	// Sort and average the darkest 20%
	darkValues.sort((a, b) => a - b);
	const darkest20Count = Math.max(1, Math.floor(darkValues.length * 0.2));
	let sum = 0;
	for (let i = 0; i < darkest20Count; i++) {
		sum += darkValues[i];
	}
	const avgDark = sum / darkest20Count;

	edgeMaskBackgroundColor.value = [avgDark, avgDark, avgDark];
}

function removeEdgeMask() {
	edgeMaskEnabled.value = false;
	applyProcessing();
}

// Lightweight redraw - just redraws existing image + green circle (no reprocessing)
function redrawEdgeMaskCircle() {
	if (!sharpenedImageData) return;
	const ctx = canvas.value.getContext('2d');
	ctx.putImageData(sharpenedImageData, 0, 0);
	ctx.strokeStyle = '#00ff00';
	ctx.lineWidth = 2;
	ctx.beginPath();
	ctx.arc(edgeMaskCenterX.value, edgeMaskCenterY.value, edgeMaskRadius.value, 0, Math.PI * 2);
	ctx.stroke();
}

// ============ End Edge Mask Functions ============

function processChromaticAberration(channel, axis, magnitude){
	// Manual adjustment - no longer auto-aligned
	rgbAlignmentIsAuto.value = false;

	// Update the offset state (CA correction is now applied at the start of the pipeline)
	if( fixedAberration[channel] == undefined ){
		fixedAberration[channel] = {};
	}

	if( fixedAberration[channel][axis] == undefined ){
		fixedAberration[channel][axis] = 0;
	}

	fixedAberration[channel][axis] += magnitude;

	// Trigger full reprocessing with updated CA correction
	applyProcessing();
}

function resetRGBAlignment() {
	rgbAlignmentIsAuto.value = false;
	fixedAberration.red = undefined;
	fixedAberration.blue = undefined;
	applyProcessing();
}

// Handle Auto checkbox change
function onAutoAlignCheckboxChange() {
	if (rgbAlignmentIsAuto.value) {
		// Checkbox was just checked - run auto alignment
		autoAlignRGB();
	} else {
		// Checkbox was unchecked - revert alignment
		fixedAberration.red = undefined;
		fixedAberration.blue = undefined;
		applyProcessing();
	}
}

// Auto-detect RGB alignment using cross-correlation
async function autoAlignRGB() {
	// Use pre-crop image if available (larger image = more reliable correlation)
	// CA is a global optical property, so detecting on full image works for cropped regions too
	const sourceImage = preCropImage16 || image16;
	if (!sourceImage) return;

	isAutoAligning.value = true;

	// Use setTimeout to allow UI to update
	await new Promise(resolve => setTimeout(resolve, 10));

	try {
		// Extract channels from 16-bit data (scale to 0-255 for correlation)
		const width = sourceImage.width;
		const height = sourceImage.height;
		const data = sourceImage.data;
		const red = new Float32Array(width * height);
		const green = new Float32Array(width * height);
		const blue = new Float32Array(width * height);

		for (let i = 0; i < width * height; i++) {
			red[i] = data[i * 4] * 255;
			green[i] = data[i * 4 + 1] * 255;
			blue[i] = data[i * 4 + 2] * 255;
		}

		// Find offset using cross-correlation (green is reference)
		const redOffset = findChannelOffset(green, red, width, height);
		const blueOffset = findChannelOffset(green, blue, width, height);

		// Reset existing alignment
		fixedAberration.red = undefined;
		fixedAberration.blue = undefined;

		// Apply detected offsets (negated - correlation finds where channel IS, we need to shift it BACK)
		if (redOffset.x !== 0 || redOffset.y !== 0) {
			fixedAberration.red = { x: -redOffset.x, y: -redOffset.y };
		}
		if (blueOffset.x !== 0 || blueOffset.y !== 0) {
			fixedAberration.blue = { x: -blueOffset.x, y: -blueOffset.y };
		}

		// Mark as auto-aligned (so we re-run after crop/rotation)
		rgbAlignmentIsAuto.value = true;

		// Reapply processing with new alignment
		applyProcessing();

	} finally {
		isAutoAligning.value = false;
	}
}

// Find channel offset using normalized cross-correlation
function findChannelOffset(ref, target, width, height) {
	const maxSearch = 5; // Search range in pixels
	let bestScore = -Infinity;
	let bestX = 0;
	let bestY = 0;

	// Coarse search (1px steps)
	for (let dy = -maxSearch; dy <= maxSearch; dy++) {
		for (let dx = -maxSearch; dx <= maxSearch; dx++) {
			const score = correlationScore(ref, target, width, height, dx, dy);
			if (score > bestScore) {
				bestScore = score;
				bestX = dx;
				bestY = dy;
			}
		}
	}

	// Fine search around best (0.5px steps)
	// Store boundaries before loop to prevent drift
	const fineMinX = bestX - 1;
	const fineMaxX = bestX + 1;
	const fineMinY = bestY - 1;
	const fineMaxY = bestY + 1;

	for (let dy = fineMinY; dy <= fineMaxY; dy += 0.5) {
		for (let dx = fineMinX; dx <= fineMaxX; dx += 0.5) {
			const score = correlationScore(ref, target, width, height, dx, dy);
			if (score > bestScore) {
				bestScore = score;
				bestX = dx;
				bestY = dy;
			}
		}
	}

	// Round to 0.5px and clamp to search range
	return {
		x: Math.max(-maxSearch - 1, Math.min(maxSearch + 1, Math.round(bestX * 2) / 2)),
		y: Math.max(-maxSearch - 1, Math.min(maxSearch + 1, Math.round(bestY * 2) / 2))
	};
}

// Calculate correlation score between reference and shifted target
function correlationScore(ref, target, width, height, dx, dy) {
	let sum = 0;
	let count = 0;

	// Use center region only (avoid edges, faster)
	const margin = Math.max(10, Math.ceil(Math.abs(dx)) + 1, Math.ceil(Math.abs(dy)) + 1);

	for (let y = margin; y < height - margin; y++) {
		for (let x = margin; x < width - margin; x++) {
			const refIdx = y * width + x;

			// Bilinear interpolation for sub-pixel offset
			const srcX = x + dx;
			const srcY = y + dy;
			const x0 = Math.floor(srcX);
			const y0 = Math.floor(srcY);
			const fx = srcX - x0;
			const fy = srcY - y0;

			const idx00 = y0 * width + x0;
			const idx01 = y0 * width + (x0 + 1);
			const idx10 = (y0 + 1) * width + x0;
			const idx11 = (y0 + 1) * width + (x0 + 1);

			const val = target[idx00] * (1 - fx) * (1 - fy) +
			            target[idx01] * fx * (1 - fy) +
			            target[idx10] * (1 - fx) * fy +
			            target[idx11] * fx * fy;

			// Normalized correlation (multiply centered values)
			sum += (ref[refIdx] - 128) * (val - 128);
			count++;
		}
	}

	return count > 0 ? sum / count : 0;
}



</script>

<style scoped>
canvas {

}
.content {
	max-width: none;
}

/* Disabled controls state when no image loaded */
.controls-disabled {
	opacity: 0.5;
	pointer-events: none;
	user-select: none;
}

/* Intro content styling */
.intro-content {
	max-width: 720px;
}
.pp-picker {
	position: relative;
	margin-bottom: 0;
}
.pp-picker-label {
	display: flex;
	align-items: center;
	justify-content: center;
	gap: 10px;
	width: 100%;
	max-width: 460px;
	padding: 26px 24px;
	border-radius: 10px;
	border: 1px dashed rgba(255, 255, 255, 0.24);
	background: rgba(0, 0, 0, 0.16);
	color: var(--eise-bright);
	font-size: 16px;
	font-weight: 600;
	text-align: center;
	cursor: pointer;
	transition: background 120ms ease, border-color 120ms ease;
}
/* The transparent file input sits on top of the label, so the hover has to
   hang off the wrapper - a bare .pp-picker-label:hover never fires, and the
   light-theme .file-input-wrapper:hover rule would win instead. */
.pp-picker:hover .pp-picker-label,
.pp-picker-label:hover {
	border-color: var(--eise-gilt);
	background: rgba(217, 169, 74, 0.1);
}
.intro-content .supported-formats {
	margin: 10px 0 0;
	font-family: var(--eise-mono);
	font-size: 11px;
	letter-spacing: 0.06em;
	color: var(--eise-muted);
}
.pp-intro-copy {
	margin-top: 40px;
}
.pp-intro-copy h1 {
	margin: 0 0 10px;
	font-size: 30px;
	line-height: 1.2;
	font-weight: 600;
	letter-spacing: -0.02em;
	color: #ffffff;
}
.pp-lede {
	margin: 0 0 34px;
	font-size: 15px;
	line-height: 1.65;
	color: #b7ccd2;
	text-wrap: pretty;
}
.pp-feature-summary {
	display: block;
	margin-bottom: 7px;
}
.pp-feature-item {
	display: block;
	margin-top: 7px;
	color: var(--eise-muted-2);
}
/* Most sections have no summary line, so the first item sits directly under
   the feature name. */
.pp-feature-summary + .pp-feature-item {
	margin-top: 0;
}
.pp-feature-item:first-child {
	margin-top: 0;
}
.pp-feature-item strong {
	color: var(--eise-body);
	font-weight: 600;
}
.pp-features-label {
	margin-bottom: 4px;
	font-size: 11px;
	font-weight: 600;
	letter-spacing: 0.08em;
	text-transform: uppercase;
	color: var(--eise-gilt);
}
.pp-features :deep(.spec-row) {
	grid-template-columns: 190px 1fr;
	padding: 14px 0;
}
/* The global rule drops these rows to one column on a phone; this override is
   more specific than it, so it has to step aside at the same width or the
   feature name keeps half the screen and the text reads a word at a time. */
@media (max-width: 560px) {
	.pp-features :deep(.spec-row) {
		grid-template-columns: 1fr;
		gap: 4px;
	}
}

@media (max-width: 400px) {
	.report-qualifier {
		display: none;
	}
}

/* Toolbar actions wrapper */
.toolbar-actions,
.toolbar-feedback {
	display: flex;
	align-items: center;
	gap: 8px;
	flex-wrap: wrap;
}
.toolbar-actions > button,
.toolbar-feedback > button,
.toolbar-actions .btn-export {
	display: inline-flex;
	align-items: center;
	gap: 7px;
	font-size: 14px;
	line-height: 1;
}
/* The glyph in front of a label. Slightly larger than the text and never the
   thing that stretches, so the gap stays even whichever glyph it holds. */
.btn-icon {
	flex: 0 0 auto;
	font-size: 15px;
	line-height: 1;
}
/* A bare + has far less ink than ★ or ⬇, so it needs the extra weight and size
   to carry the same optical weight beside them. */
.btn-icon-plus {
	font-size: 17px;
	font-weight: 600;
}
/* Every button in either group except Export, which is the one primary action
   on the row. Rate and Report are peers of Publish, not calls to action. */
.toolbar-feedback .btn-rate,
.toolbar-feedback .btn-report,
.toolbar-actions .btn-publish {
	padding: 8px 15px;
	border-radius: 7px;
	background: rgba(255, 255, 255, 0.06);
	border: 1px solid rgba(255, 255, 255, 0.16);
	color: var(--eise-bright);
	font-weight: 500;
}
.toolbar-feedback .btn-rate:hover:not(:disabled),
.toolbar-feedback .btn-report:hover,
.toolbar-actions .btn-publish:hover {
	background: rgba(255, 255, 255, 0.11);
	color: #ffffff;
}
/* Export is the primary action. */
.toolbar-actions .btn-export {
	padding: 8px 15px;
	border-radius: 7px;
	background: var(--eise-gilt);
	color: var(--eise-ink);
	font-weight: 600;
}
.toolbar-actions .btn-export:hover {
	background: #f3d290;
}
/* Kebab menu */
.kebab-menu {
	position: relative;
	display: inline-block;
}
.kebab-btn {
	width: 34px;
	height: 34px;
	display: grid;
	place-items: center;
	background: transparent;
	border: 1px solid var(--eise-panel-border);
	color: var(--eise-on-dark);
	font-size: 15px;
	padding: 0;
	cursor: pointer;
	border-radius: 7px;
	line-height: 1;
}
.kebab-btn:hover {
	background: rgba(255, 255, 255, 0.07);
	color: #ffffff;
}
.kebab-backdrop {
	position: fixed;
	top: 0;
	left: 0;
	right: 0;
	bottom: 0;
	z-index: 99;
}
.kebab-dropdown {
	position: absolute;
	top: 100%;
	right: 0;
	margin-top: 6px;
	background: var(--eise-panel);
	border: 1px solid var(--eise-panel-border);
	border-radius: 10px;
	box-shadow: 0 12px 32px rgba(3, 11, 20, 0.5);
	z-index: 100;
	min-width: 180px;
	overflow: hidden;
	padding: 4px;
}
.kebab-dropdown button {
	display: block;
	width: 100%;
	padding: 10px 15px;
	border: none;
	background: none;
	text-align: left;
	cursor: pointer;
	font-size: 14px;
	font-weight: 500;
	border-radius: 7px;
	color: var(--eise-body);
}
.kebab-dropdown button:hover {
	background: rgba(255, 255, 255, 0.07);
	color: var(--eise-bright);
}
/* Rating, once it is in: the item stays as the receipt the button used to be,
   with nothing left to click. */
.kebab-dropdown button:disabled {
	color: var(--eise-muted-2);
	cursor: default;
}
.kebab-dropdown button:disabled:hover {
	background: none;
	color: var(--eise-muted-2);
}

/* ---- Advanced band sharpening -------------------------------------- */

.sharpen-head {
	display: flex;
	align-items: center;
	justify-content: space-between;
	gap: 12px;
}
.sharpen-head .panel-label { margin: 0; }
.sharpen-head { margin-bottom: 16px; }
.sharpen-advanced { font-size: 13px; gap: 7px; }

/* The two groups have to read as groups: deconvolution hangs off the section
   title, band sharpening starts a new block below it. */
.band-head-row {
	display: flex;
	align-items: baseline;
	justify-content: space-between;
	gap: 12px;
	margin: 22px 0 10px;
}
.band-head {
	margin: 0 0 10px;
	font-size: 11px;
	font-weight: 600;
	letter-spacing: 0.06em;
	text-transform: uppercase;
	color: var(--eise-label);
}
.band-reset {
	background: none;
	border: 0;
	padding: 0;
	font: inherit;
	font-size: 12px;
	color: var(--eise-link);
	cursor: pointer;
}
.band-reset:hover { color: var(--eise-bright); }

/* Five band columns plus a gain axis. The sidebar is 280px at its narrowest
   (app.vue .pp-layout) less 44px of section padding, so a column gets about
   41px. That is enough for a vertical range and a readout and nothing else. */
.band-row {
	display: grid;
	grid-template-columns: 30px repeat(5, minmax(0, 1fr));
	gap: 4px;
	margin-top: 2px;
}
.band-axis {
	display: flex;
	flex-direction: column;
	align-items: flex-end;
	padding-top: 5px;
}
.band-axis-title {
	font-family: var(--eise-mono);
	font-size: 9px;
	letter-spacing: 0.08em;
	text-transform: uppercase;
	color: var(--eise-muted-2);
	margin-bottom: 4px;
}
.band-axis-scale { position: relative; width: 100%; height: 150px; }
.band-tick {
	position: absolute;
	right: 0;
	transform: translateY(-50%);
	font-family: var(--eise-mono);
	font-size: 9px;
	font-variant-numeric: tabular-nums;
	color: var(--eise-label);
}
.band-tick.unity { color: var(--eise-muted-2); }

.band-col {
	display: flex;
	flex-direction: column;
	align-items: center;
	gap: 5px;
	padding: 5px 0 4px;
	border-radius: 7px;
	cursor: pointer;
}
.band-col.selected { background: rgba(255, 255, 255, 0.07); }

/* Native range turned on its side, not a custom fader: same control, same
   accent-color, same everything as the rest of the panel. */
.panel .band-fader {
	writing-mode: vertical-lr;
	direction: rtl;
	width: 4px;
	height: 150px;
	margin: 0;
}
.band-val {
	font-family: var(--eise-mono);
	font-size: 11px;
	font-variant-numeric: tabular-nums;
	color: var(--eise-bright);
}
.band-val.neutral { color: var(--eise-label); }
.band-px {
	font-family: var(--eise-mono);
	font-size: 9px;
	color: var(--eise-label);
	text-align: center;
	line-height: 1.2;
}
/* A floored band reads differently from one that is merely quiet. */
.band-px.floored { color: var(--eise-link); }

/* Inside the band group it is a band setting, so it sits with the faders
   rather than floating between the two groups. */
.band-lum { margin: 0 0 12px; }
.band-head-row .band-head { margin: 0; }
.band-floor-row,
/* The finishing blur is not a band setting, so it gets the same gap that
   separates the floor from the faders rather than sitting tight to its hint. */
.band-denoise-row { margin-top: 14px; }
.band-hint {
	margin: 0;
	font-size: 11.5px;
	line-height: 1.45;
	color: var(--eise-label);
}

/* RGB alignment: checkbox left, manual toggle right, on one line. */
.rgb-align-row {
	display: flex;
	align-items: center;
	justify-content: space-between;
	gap: 12px;
}
.manual-rgb-controls h5 {
	margin: 8px 0 4px 0;
	font-size: 11px;
	letter-spacing: 0.06em;
	text-transform: uppercase;
}
.manual-rgb-controls button {
	margin-right: 2px;
	min-width: 50px;
	padding: 4px 8px;
	background: rgba(255, 255, 255, 0.06);
	border: 1px solid var(--eise-panel-border);
	border-radius: 5px;
	color: var(--eise-body);
	font-family: var(--eise-mono);
	font-size: 12px;
}
.manual-rgb-controls button:hover {
	background: rgba(255, 255, 255, 0.12);
	color: #fff;
}
.manual-link {
	margin-left: auto;
	font-size: 12px;
	font-weight: normal;
	text-transform: none;
	letter-spacing: 0;
	color: var(--eise-link);
	border-bottom: 1px solid rgba(143, 207, 224, 0.35);
}
.manual-link:hover {
	color: #b7e4f2;
	border-bottom-color: rgba(183, 228, 242, 0.6);
}
.manual-rgb-controls {
	margin-top: 10px;
	padding: 10px;
	background: rgba(0, 0, 0, 0.2);
	border: 1px solid var(--eise-panel-line);
	border-radius: 6px;
}
.check-stack {
	display: flex;
	flex-direction: column;
	gap: 11px;
}
.stretch-input {
	width: 54px;
	margin-left: auto;
}
.check-hint {
	color: var(--eise-muted);
}
.field-row {
	display: flex;
	align-items: center;
	justify-content: space-between;
	gap: 12px;
	margin-top: 14px;
	font-size: 14px;
	color: var(--eise-body);
}
.field-row .number-input {
	width: 54px;
}
.checkbox-label {
	display: flex;
	align-items: center;
	gap: 8px;
	cursor: pointer;
	font-size: 14px;
	color: var(--eise-body);
}
.checkbox-label input[type="checkbox"] {
	width: 15px;
	height: 15px;
	cursor: pointer;
}
.luminance-only-option {
	margin: 14px 0 0;
	font-size: 12px;
}
/* A drawn icon rather than the ⓘ character: the character renders with a
   capital I in this font, and nothing about it is adjustable. Same shape as the
   help toggle in the export modal. */
.info-icon {
	display: inline-flex;
	align-items: center;
	vertical-align: -2px;
	margin-left: 2px;
	padding: 0;
	border: none;
	background: transparent;
	cursor: pointer;
	color: var(--eise-label);
}
.info-icon:hover {
	color: var(--eise-on-dark);
}
.info-text {
	margin-bottom: 12px;
	padding: 10px 12px;
	border-radius: 6px;
	background: rgba(0, 0, 0, 0.2);
	border: 1px solid var(--eise-panel-line);
	font-size: 12px;
	line-height: 1.55;
	color: var(--eise-muted-2);
}
/* An ⓘ panel lists one paragraph per control, so it needs the spacing a single
   block of prose did not. */
.panel-help p {
	margin: 0 0 8px;
}
.panel-help p:last-child {
	margin-bottom: 0;
}

/* Rotation is the second half of the crop & rotation section, so it needs the
   air a section border used to give it. */
.rotation-row {
	margin-top: 16px;
}
/* Crop | edge mask, side by side; a group in editing mode takes the full row. */
.tool-duo {
	display: grid;
	grid-template-columns: 1fr 1fr;
	gap: 10px;
	align-items: start;
}
.crop-controls,
.edge-mask-controls {
	display: flex;
	gap: 10px;
	align-items: center;
	flex-wrap: wrap;
}
.tool-duo .crop-controls.is-active,
.tool-duo .edge-mask-controls.is-active {
	grid-column: 1 / -1;
}
.tool-duo .panel-btn {
	flex: 1 1 auto;
	text-align: center;
}
/* Buttons here carry .panel-btn; these only add the state colours. */
.crop-controls .undo-crop {
	border-color: rgba(255, 152, 0, 0.45);
	color: #f3b14d;
}
.edge-mask-controls .remove-mask {
	border-color: rgba(217, 83, 79, 0.45);
	color: #e58a8a;
}
.crop-hint,
.edge-mask-hint {
	font-size: 12px;
	color: var(--eise-muted-2);
}

/* Sharpening: segmented picker + sliders (.seg-group carries the looks). */
.sharpening-tabs {
	margin-bottom: 0;
}
.seg-icon {
	flex: 0 0 auto;
	width: 34px;
	display: grid;
	place-items: center;
}
.sharpening-info {
	margin-bottom: 12px;
}
.sharpening-content {
	margin-top: 16px;
}
.processing-indicator {
	position: absolute;
	top: 10px;
	right: 10px;
	display: flex;
	align-items: center;
	gap: 8px;
}
.processing-step {
	font-size: 0.75rem;
	color: var(--eise-muted);
	white-space: nowrap;
}
.spinner {
	width: 14px;
	height: 14px;
	border: 2px solid #27587c;
	border-top-color: transparent;
	border-radius: 50%;
	animation: spin 0.8s linear infinite;
}
@keyframes spin {
	to { transform: rotate(360deg); }
}
.controls {
	position: relative;
}
.loading-inline {
	position: absolute;
	top: 10px;
	left: 10px;
	display: inline-flex;
	align-items: center;
	gap: 6px;
	color: white;
	font-size: 14px;
	z-index: 10;
}
/* Sits under the slider, right-aligned with the value column instead of
   hanging off the label. */
.reset-rotation {
	display: block;
	margin: 12px 0 0 auto;
	padding: 5px 12px;
	font-size: 12px;
}
.export-hint {
	font-size: 12px;
	color: #888;
	margin-top: 5px;
}
.comparison-btn:disabled {
	opacity: 0.6;
	cursor: not-allowed;
}
/* Clears the sticky chrome rather than fighting it: layouts/default.vue puts
   .app-content in its own stacking context (position: relative; z-index: 1),
   so the header (z-index 20) and the Logger bar (20) paint over any overlay
   rendered inside it no matter how high its z-index. Sitting below the header
   instead of behind it needs no z-index at all. */
.export-popup-overlay {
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
/* Dark panel, matching the toolbar and the other redesigned surfaces. Two
   columns: the image on the left, everything you decide on the right. */
.export-popup {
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
/* Nothing to undo any more: PopupCloseButton brings its own appearance and is
   already a flex item. */
.export-popup h3 {
	margin: 0 0 6px;
	font-size: 18px;
	font-weight: 600;
	letter-spacing: -0.01em;
	color: var(--eise-bright);
}
.popup-intro {
	margin: 0;
	max-width: 68ch;
	font-size: 14px;
	line-height: 1.55;
	color: var(--eise-muted-2);
	text-wrap: pretty;
}
/* Tabs for a set: the two shapes an export of many stacks can take. They sit
   under the header rather than inside the controls column because switching
   swaps both columns, not just the buttons. */
.export-tabs {
	display: flex;
	gap: 4px;
	margin: 16px 24px 0;
	padding: 4px;
	border-radius: 10px;
	background: rgba(255, 255, 255, 0.05);
	border: 1px solid var(--eise-panel-line);
}
.export-tab {
	flex: 1 1 0;
	height: 34px;
	padding: 0 14px;
	border: none;
	border-radius: 7px;
	background: transparent;
	color: var(--eise-muted-2);
	font-family: inherit;
	font-size: 14px;
	font-weight: 600;
	cursor: pointer;
	transition: background-color 0.15s, color 0.15s;
}
.export-tab:hover:not(.active) {
	background: rgba(255, 255, 255, 0.07);
	color: var(--eise-bright);
}
.export-tab.active {
	background: rgba(255, 255, 255, 0.12);
	color: var(--eise-bright);
}

.modal-grid {
	display: grid;
	grid-template-columns: minmax(0, 1.25fr) minmax(0, 1fr);
	gap: 24px;
	padding: 20px 24px 24px;
}
.modal-media { min-width: 0; }
.modal-controls {
	min-width: 0;
	display: flex;
	flex-direction: column;
	gap: 18px;
}
.export-preview-frame {
	position: relative;
	aspect-ratio: 4 / 3;
	/* Inset for the same reason as .publish-preview: the stack's own black
	   background would otherwise run straight into the rounded corners. */
	padding: 10px;
	box-sizing: border-box;
	background: #000000;
	border: 1px solid rgba(255, 255, 255, 0.09);
	border-radius: 10px;
	overflow: hidden;
}
.export-preview-frame canvas {
	display: block;
	width: 100%;
	height: 100%;
}

/* Shared label/field scaffolding for the right column. */
.field {
	display: flex;
	flex-direction: column;
	gap: 7px;
	min-width: 0;
}
.field-label {
	font-size: 11px;
	font-weight: 600;
	letter-spacing: 0.08em;
	text-transform: uppercase;
	color: var(--eise-label);
}
.field-row {
	display: flex;
	align-items: baseline;
	gap: 10px;
}
.filename-input {
	display: flex;
	align-items: center;
	height: 38px;
	box-sizing: border-box;
	border-radius: 7px;
	background: rgba(255, 255, 255, 0.05);
	border: 1px solid var(--eise-panel-border);
	overflow: hidden;
}
.filename-input:focus-within { border-color: rgba(217, 169, 74, 0.6); }
.filename-input input {
	flex: 1;
	min-width: 0;
	height: 100%;
	padding: 0 11px;
	background: transparent;
	border: none;
	outline: none;
	color: var(--eise-bright);
	font-family: var(--eise-mono);
	font-size: 12px;
}
.size-value {
	font-family: var(--eise-mono);
	font-size: 14px;
	color: var(--eise-gilt-lt);
}
.size-toggle {
	margin-left: auto;
	padding: 0;
	border: none;
	background: none;
	font: inherit;
	font-size: 12px;
	color: var(--eise-link);
	border-bottom: 1px solid rgba(143, 207, 224, 0.35);
	cursor: pointer;
}
.size-toggle:hover { color: #b7e4f2; }
.size-hint {
	margin: 0 0 7px;
	font-size: 12px;
	color: var(--eise-muted-2);
}
.size-controls {
	display: flex;
	gap: 8px;
}
.preset-group {
	flex: 1;
	min-width: 0;
	display: grid;
	grid-auto-flow: column;
	grid-auto-columns: minmax(0, 1fr);
	gap: 3px;
	padding: 3px;
	border-radius: 8px;
	background: rgba(0, 0, 0, 0.2);
	border: 1px solid rgba(255, 255, 255, 0.09);
}
.preset-btn {
	display: flex;
	flex-direction: column;
	align-items: center;
	gap: 1px;
	padding: 6px 4px;
	border: none;
	border-radius: 6px;
	background: transparent;
	color: var(--eise-body);
	font-family: inherit;
	cursor: pointer;
}
.preset-btn:hover:not(.active) { background: rgba(255, 255, 255, 0.06); }
.preset-btn.active {
	background: var(--eise-gilt);
	color: var(--eise-ink);
}
.preset-pct {
	font-family: var(--eise-mono);
	font-size: 14px;
	font-weight: 500;
}
.preset-label {
	font-size: 11px;
	opacity: 0.8;
}
.custom-size {
	flex: 0 0 auto;
	display: flex;
	align-items: center;
	gap: 4px;
	padding: 0 10px;
	border-radius: 8px;
	background: rgba(255, 255, 255, 0.05);
	border: 1px solid var(--eise-panel-border);
}
.custom-size input {
	width: 44px;
	background: transparent;
	border: none;
	outline: none;
	color: var(--eise-bright);
	font-family: var(--eise-mono);
	font-size: 14px;
	text-align: right;
}
.custom-size-unit {
	font-family: var(--eise-mono);
	font-size: 12px;
	color: var(--eise-muted-2);
}
.help-toggle {
	display: grid;
	place-items: center;
	width: 18px;
	height: 18px;
	padding: 0;
	border: none;
	border-radius: 50%;
	background: transparent;
	color: var(--eise-label);
	cursor: pointer;
}
.help-toggle.active {
	background: rgba(217, 169, 74, 0.16);
	color: var(--eise-gilt-lt);
}
.export-help {
	padding: 12px 14px;
	border-radius: 8px;
	background: rgba(0, 0, 0, 0.2);
	border: 1px solid rgba(255, 255, 255, 0.09);
	font-size: 12px;
	line-height: 1.55;
	color: var(--eise-muted-2);
}
.export-help p { margin: 0 0 8px; }
.export-help p:last-child { margin: 0; }
.export-help strong {
	font-weight: 600;
	color: var(--eise-bright);
}

/* Crop comparison, shown only while the size panel is open. */
.resize-preview {
	display: grid;
	grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
	gap: 10px;
	padding: 12px;
	border-radius: 10px;
	background: rgba(0, 0, 0, 0.22);
	border: 1px solid rgba(255, 255, 255, 0.09);
}
.resize-preview .preview-cell { min-width: 0; }
.resize-preview .preview-label {
	margin-bottom: 7px;
	font-family: var(--eise-mono);
	font-size: 11px;
	color: var(--eise-muted-2);
}
.preview-label-pct { color: var(--eise-gilt-lt); }
/* The scaled canvas is physically smaller than the full-size one, so it is
   centred in a fixed square rather than stretched back up, which would undo the
   very downscale being judged. */
.preview-canvas-box {
	display: grid;
	place-items: center;
	aspect-ratio: 1 / 1;
	background: #000000;
	border-radius: 6px;
	overflow: hidden;
	cursor: grab;
}
.preview-canvas-box canvas {
	display: block;
	/* See .publish-preview img: a grid item's automatic minimum size overrides
	   max-height, so a crop taller than the box would overflow and be clipped. */
	min-width: 0;
	min-height: 0;
	max-width: 100%;
	max-height: 100%;
	image-rendering: pixelated;
}
.preview-canvas-box:active { cursor: grabbing; }
.preview-hint {
	margin: 8px 0 0;
	font-size: 12px;
	color: var(--eise-muted);
	text-align: center;
}

.export-buttons {
	display: flex;
	flex-wrap: wrap;
	gap: 8px;
}
.export-option {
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
.export-option:hover:not(:disabled) {
	background: rgba(255, 255, 255, 0.12);
	border-color: rgba(255, 255, 255, 0.3);
}
.export-option .dl-icon {
	flex: 0 0 auto;
	color: var(--eise-gilt-lt);
}
.export-option.primary {
	background: var(--eise-gilt);
	border-color: transparent;
	color: var(--eise-panel);
}
.export-option.primary:hover:not(:disabled) { background: #f3d290; }
.export-option.primary .dl-icon { color: currentColor; }
.export-option:disabled {
	opacity: 0.5;
	cursor: not-allowed;
}
.share-note {
	margin: 0;
	font-size: 12px;
	line-height: 1.55;
	color: var(--eise-muted-2);
}
/* The donation ask rides on the credit line because this is the one moment the
   result is already on screen and good. beacon.js auto-tracks outbound clicks,
   so this needs no handler to show up as a coffee click from /post-processor. */
.share-note a {
	color: var(--eise-link);
	font-weight: 600;
}
/* The two asks under the export options. The old version was a gilt-tinted
   banner, which put a second gold surface next to the gold Export button and
   read as an advert. This one borrows the export options' own inset surface
   instead, so it belongs to the modal, and spends the only gold in it on the
   stars - which is the one thing here meant to be clicked on sight. */
.after-export {
	margin-top: auto;
	border-radius: 9px;
	background: rgba(255, 255, 255, 0.04);
	border: 1px solid rgba(255, 255, 255, 0.12);
}
.after-export-row {
	display: flex;
	align-items: center;
	justify-content: space-between;
	gap: 14px;
	padding: 11px 14px;
}
/* The same hairline the toolbar uses between its rows. Only between rows, so a
   single-row card (an image opened directly, with nothing to rate) has none. */
.after-export-row + .after-export-row {
	border-top: 1px solid var(--eise-panel-line);
}
.after-export-copy {
	display: flex;
	flex-direction: column;
	gap: 2px;
	min-width: 0;
	text-wrap: pretty;
}
.after-export-copy strong {
	font-size: 14px;
	font-weight: 600;
	color: var(--eise-bright);
}
.after-export-copy span {
	font-size: 12.5px;
	line-height: 1.45;
	color: var(--eise-muted-2);
}
.after-export-stars {
	display: flex;
	flex: 0 0 auto;
	gap: 1px;
}
.star-glyph {
	font-size: 23px;
	line-height: 1;
	color: var(--eise-panel-border);
}
.star-glyph.filled {
	color: #ffc107;
}
.star-btn-inline {
	background: none;
	border: none;
	padding: 2px 3px;
	cursor: pointer;
	transition: color 0.12s, transform 0.1s;
}
.star-btn-inline:hover {
	transform: scale(1.12);
}
.star-btn-inline:focus-visible {
	outline: 2px solid var(--eise-gilt);
	outline-offset: 2px;
	border-radius: 4px;
}
/* A receipt, not a control: smaller, and no pointer affordance. */
.after-export-stars.is-rated .star-glyph {
	font-size: 18px;
	padding: 0 1px;
}
/* The donation link is .eise-cta, the global gilt button from app.vue - the
   literal header "Buy me a coffee", not a copy of it. Hand-rolling a lookalike
   here is how the close button drifted into four different versions. */
/* Scoped so the toolbar's own .btn-publish keeps its rules. */
.after-export .btn-publish {
	flex: 0 0 auto;
	display: inline-flex;
	align-items: center;
	gap: 7px;
	height: 36px;
	padding: 0 14px;
	border-radius: 7px;
	background: rgba(255, 255, 255, 0.06);
	border: 1px solid rgba(255, 255, 255, 0.16);
	color: var(--eise-bright);
	font-size: 14px;
	font-weight: 500;
}
.after-export .btn-publish:hover { background: rgba(255, 255, 255, 0.11); }
.after-export .btn-icon-plus { color: var(--eise-gilt-lt); }
/* One column once the two would be too narrow to compare crops in. */
@media (max-width: 860px) {
	.modal-grid { grid-template-columns: minmax(0, 1fr); }
	.after-export-row { flex-wrap: wrap; }
	/* Stacked, a 4:3 preview eats most of the viewport and pushes the export
	   buttons off-screen. It is only there to confirm which image this is, and
	   the full-size version is already behind the modal, so it shrinks to a
	   strip rather than disappearing. The crop comparison keeps its size: that
	   one exists to be looked at closely. */
	.export-preview-frame {
		aspect-ratio: auto;
		height: 130px;
		max-width: 190px;
		margin: 0 auto;
	}
}
.btn-publish {
	padding: 10px 20px;
	border: none;
	border-radius: 5px;
	cursor: pointer;
	font-size: 14px;
	font-weight: bold;
	background-color: #6b8afd;
	color: #fff;
}
.btn-publish:hover {
	background-color: #5a7aec;
}

/* Rated: the receipt state. Quieter than the live button and not clickable,
   but still present - a button that disappears once used reads as a bug. */
.toolbar-feedback .btn-rate.is-rated {
	background: transparent;
	color: var(--eise-muted-2);
	cursor: default;
	opacity: 1;
}
.rated-stars {
	color: #ffc107;
	letter-spacing: -1px;
}

/* Only when the stack was measured as black. Nothing moves or changes size, so
   the row does not reflow when it turns on. */
.toolbar-feedback .btn-report.needs-attention {
	border-color: var(--eise-gilt);
	color: var(--eise-gilt-lt);
	background: rgba(217, 169, 74, 0.12);
}


.export-popup,
.help-popup { position: relative; }

/* Help popup. Dark, like every other modal here: it was the last light one,
   which is why it kept looking like a different app. The close button comes
   from PopupCloseButton (this panel only says where it sits) and the base
   `.popup-close-x` rule that used to live here, written for a grey glyph in a
   round box, is gone with it. */
.help-popup-overlay {
	position: fixed;
	inset: 0;
	display: grid;
	place-items: center;
	/* See .export-popup-overlay: below the sticky header, not behind it. */
	padding: calc(var(--eise-topbar-h, 60px) + 12px) 16px 52px;
	box-sizing: border-box;
	background: rgba(3, 16, 22, 0.6);
	backdrop-filter: blur(3px);
	z-index: 1000;
}
.help-popup {
	width: 100%;
	max-width: 640px;
	max-height: 100%;
	overflow-y: auto;
	box-sizing: border-box;
	background: var(--eise-panel);
	border: 1px solid var(--eise-panel-border);
	border-radius: 14px;
	box-shadow: 0 24px 70px rgba(0, 0, 0, 0.5);
	color: var(--eise-body);
	padding-bottom: 22px;
}
.help-popup h3 {
	margin: 0 0 6px;
	font-size: 18px;
	font-weight: 600;
	letter-spacing: -0.01em;
	color: var(--eise-bright);
}
.help-body {
	padding: 0 24px;
}
.help-section {
	margin-top: 22px;
	padding-top: 18px;
	border-top: 1px solid var(--eise-panel-line);
}
/* First section sits directly under the title now that there is no intro
   paragraph between them. */
.help-section:first-child {
	margin-top: 16px;
	padding-top: 0;
	border-top: none;
}
.help-section h4 {
	margin: 0 0 10px;
	font-size: 14px;
	font-weight: 600;
	color: var(--eise-bright);
}
.help-item {
	margin: 0 0 8px;
	font-size: 13px;
	line-height: 1.6;
	color: var(--eise-body);
}
.help-item strong,
.panel-help strong {
	color: var(--eise-bright);
	font-weight: 600;
}

/* ------------------------------------------------------------------
   Narrow screens: image first, controls as tabs under it.
   ------------------------------------------------------------------ */

/* The strip scrolls sideways rather than wrapping: a second row of tabs costs
   the same vertical space the tabs were introduced to save, and the four names
   do not fit across a phone. Same treatment as the export modal's tabs. */
.pp-tabs {
	display: flex;
	gap: 4px;
	margin: 12px 12px 0;
	padding: 4px;
	border-radius: 10px;
	background: rgba(255, 255, 255, 0.05);
	border: 1px solid var(--eise-panel-line);
	overflow-x: auto;
	/* Touch momentum without the scrollbar sitting on top of the labels. */
	-webkit-overflow-scrolling: touch;
	scrollbar-width: none;
}
.pp-tabs::-webkit-scrollbar {
	display: none;
}
.pp-tab {
	flex: 0 0 auto;
	height: 34px;
	padding: 0 14px;
	border: none;
	border-radius: 7px;
	background: transparent;
	color: var(--eise-muted-2);
	font-family: inherit;
	font-size: 14px;
	font-weight: 600;
	white-space: nowrap;
	cursor: pointer;
	transition: background-color 0.15s, color 0.15s;
}
.pp-tab:hover:not(.active) {
	background: rgba(255, 255, 255, 0.07);
	color: var(--eise-bright);
}
.pp-tab.active {
	background: rgba(255, 255, 255, 0.12);
	color: var(--eise-bright);
}

/* Keep this breakpoint equal to CONTROLS_TABBED_QUERY in the script above and
   to the one-column step in app.vue. */
@media (max-width: 760px) {
	/* The stack is what the page is about, so it comes first; the panel that
	   used to sit between the top of the page and the image follows it. */
	.pp-layout > .content {
		order: -1;
	}
	/* Short enough that the tab strip and the controls under it are on screen
	   with the image, which is the whole point of putting the image first. */
	.pp-layout > .content :deep(.zoomable-canvas-wrapper) {
		height: min(42vh, 360px);
	}
	/* app.vue caps the stacked panel at 420px so it does not read as a banner.
	   A tab strip is a banner shape already, and a half-width one looks
	   truncated. */
	.pp-layout > .panel {
		max-width: none;
	}
	/* Only one section is ever on screen, so the hairline that separates
	   sections has nothing to separate: it would just underline the tabs. */
	.controls.is-tabbed .panel-section + .panel-section {
		border-top: none;
	}
	.controls.is-tabbed .panel-section {
		padding: 16px 16px 20px;
	}
}

/* Welcome screen. Same overlay and card as the help popup; it had none of its
   own, so it used to render as loose text in the page flow under the panel. */
.welcome-overlay {
	position: fixed;
	inset: 0;
	display: grid;
	place-items: center;
	/* See .export-popup-overlay: below the sticky header, not behind it. */
	padding: calc(var(--eise-topbar-h, 60px) + 12px) 16px 52px;
	box-sizing: border-box;
	background: rgba(3, 16, 22, 0.6);
	backdrop-filter: blur(3px);
	z-index: 1000;
}
.welcome-popup {
	width: 100%;
	max-width: 520px;
	max-height: 100%;
	overflow-y: auto;
	box-sizing: border-box;
	background: var(--eise-panel);
	border: 1px solid var(--eise-panel-border);
	border-radius: 14px;
	box-shadow: 0 24px 70px rgba(0, 0, 0, 0.5);
	color: var(--eise-body);
	padding-bottom: 20px;
}
.welcome-popup h3 {
	margin: 0 0 6px;
	font-size: 18px;
	font-weight: 600;
	letter-spacing: -0.01em;
	color: var(--eise-bright);
}
.welcome-actions {
	display: flex;
	flex-wrap: wrap;
	justify-content: flex-end;
	gap: 10px;
	padding: 20px 24px 0;
}
.welcome-dont-show {
	display: flex;
	align-items: center;
	gap: 8px;
	padding: 16px 24px 0;
	font-size: 13px;
	color: var(--eise-muted-2);
	cursor: pointer;
}
.welcome-dont-show input[type="checkbox"] {
	width: 15px;
	height: 15px;
	accent-color: var(--eise-gilt);
	cursor: pointer;
}

/* Feature list styling - muted descriptions with bold titles */
.content ul li {
	color: #9ab0c0;
}
.content ul li strong {
	color: var(--eise-on-dark);
}
</style>

