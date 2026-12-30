<template>
	<div class="page-layout page-layout-wide docs-layout">
		<aside class="toc-rail" aria-label="On this page">
			<p class="eyebrow">On this page</p>
			<nav>
				<a v-for="item in toc" :key="item.id" :href="`#${item.id}`"
					:class="{ active: activeSection === item.id }">{{ item.label }}</a>
			</nav>
			<div class="inset-card gilt rail-note">
				<p>No footage of your own?</p>
				<NuxtLink to="/?sample=1">Try a sample Jupiter clip &rarr;</NuxtLink>
			</div>
			<div class="inset-card rail-note">
				<p>Want to use Eise offline?</p>
				<NuxtLink to="/download/">Download for desktop&nbsp;&rarr;</NuxtLink>
			</div>
		</aside>

		<div class="content content-panel">
			<p class="eyebrow">Guide</p>
			<h2>How to Use Eise.app</h2>
			<p class="page-subtitle">Planetary image stacking guide</p>

			<p class="lead">Eise.app is meant to be super easy. The five steps below are all you need for your first stack. The rest of this page is for getting a better result and fixing things that look wrong.</p>

			<section id="first-stack" class="page-section">
				<p class="eyebrow">Getting started</p>
				<h3>Your first stack</h3>
				<p>I am aware that "Capture your video" sounds super easy, but this is a step you can make as difficult as you want. I recommend you to find some other resources on that :-).</p>
				<ol class="steps">
					<li>
						<h4>1. Capture your video</h4>
						<p>Use your telescope and camera to record a video of a planet, the Moon, or the Sun. The professional nerds store videos as SER or raw AVI's so that's recommended for Eise too, but other video formats also work. If you have a Seestar, dropping the <NuxtLink to="/seestar-planetary-stacking"> Seestar MP4 in Eise</NuxtLink> also works.</p>
					</li>
					<li>
						<h4>2. Drop the file on the Eise.app homepage</h4>
						<p>Drag and drop your video file in the drop zone. If you select multiple SER files, they can be combined into one stack, or you can turn the different stacks in a <NuxtLink to="/about/help/#batch">rotation timelapse video</NuxtLink>. Click "Stack" to run the pipeline.</p>
						<figure class="help-figure">
							<img src="/stack-drop-zone.png" width="373" height="237" />
						</figure>
					</li>
					<li>
						<h4>3. Wait for analysis</h4>
						<p>Eise.app analyzes each frame for sharpness and automatically crops and centers your target.</p>
						<figure class="help-figure">
							<img src="/analyze-phase.png" width="365" height="" />
						</figure>
					</li>
					<li>
						<h4>4. Select quality threshold (optional)</h4>
						<p>Per default Eise just stacks 30% of the best frames, but you can also configure this percentage. Next there is also a screen where you can browse through all frames and decide on a percentage there. And also give Continuous stacking a try. It stacks everything in batches of 5%, 10%, up to 90%. Then in the post processor you can pick the best version.</p>
						<figure class="help-figure">
							<img src="/frame-selection.png" width="373" height="185" />
						</figure>
					</li>
					<li>
						<h4>5. Post Processing</h4>
						<p>After the stacking, the post processor will open. Here you can do wavelet sharpening, color correction and more. If you chose "continuous stacking", this is also where you can find all different stacks, with the same post processing applied.</p>

						<figure class="help-figure">
							<img src="/multilayer-wavelets.png" width="333" height="" />
						</figure>

					</li>
				</ol>
			</section>

			<section id="pipeline" class="page-section">
				<p class="eyebrow">Under the hood</p>
				<h3>The Stacking Pipeline</h3>
				<p>Understanding what happens under the hood helps you get better results:</p>
				<dl class="def-grid">
					<dt>File support</dt>
					<dd>SER files (recommended for planetary imaging), AVI (uncompressed), any video format via FFmpeg.js, or a sequence of camera RAW photos (CR2, CR3, NEF, ARW, RAF, DNG and more) straight off a DSLR or mirrorless body.</dd>

					<dt>Frame ranking</dt>
					<dd>A Tenengrad (Sobel gradient) score measures sharpness for each frame. You manually select the quality threshold using a histogram graph.</dd>

					<dt>Auto-crop</dt>
					<dd>Detects and centers the target in each frame. For planets, frames where the disk is cut off are automatically rejected.</dd>

					<dt>Surface mode</dt>
					<dd>For Moon and Sun closeups, enables drift tracking to handle larger frame-to-frame motion.</dd>

					<dt>Local alignment</dt>
					<dd>Alignment Points (APs) are distributed across the frame and track local motion using template matching.</dd>

					<dt>De-warping</dt>
					<dd>Displacement maps correct atmospheric wobble using inverse distance weighted interpolation.</dd>

					<dt>Drizzle</dt>
					<dd>Creates 1.5x output resolution by using sub-pixel frame offsets.</dd>

					<dt>Stacking</dt>
					<dd>Quality-weighted averaging combines frames, with brightness normalization to handle exposure variations.</dd>
				</dl>
			</section>

			<section id="frame-selection" class="page-section">
				<p class="eyebrow">Frame selection</p>
				<h3>Three ways to pick frames</h3>
				<p>After analysis, Eise.app needs to decide which frames to stack.</p>
				<div class="plain-list">
					<div>
						<h4>Manual Selection</h4>
						<p>You see a quality histogram and drag a slider to set the threshold. Best for fine-tuning.</p>
					</div>
					<div>
						<h4>Fixed Percentage</h4>
						<p>Automatically stacks the best N% of frames. Quick and simple.</p>
					</div>
					<div>
						<h4>Continuous stacking</h4>
						<p>Stacks the same file multiple times using increasing percentages (5%, 10%, 15%, ... up to 90%). Compare results and find the sweet spot between detail and noise without trial and error.</p>
					</div>
				</div>

				<figure class="help-figure">
					<img src="/continuous-stacking.png" width="585" alt="Eise.app continuous stacking output: the same planetary video stacked at multiple frame percentages, shown together for comparison" loading="lazy" />
					<figcaption>Continuous stacking: one video, stacked at 5%, 10%, up through 90%. Compare all versions side-by-side and pick the one where detail wins over noise, without re-running the pipeline for each try.</figcaption>
				</figure>
			</section>

			<section id="batch" class="page-section">
				<p class="eyebrow">Many files at once</p>
				<h3>Batch Processing &amp; Timelapse</h3>
				<p>Batch processing is a separate feature for handling <strong>multiple files</strong>. When you select two or more SER or AVI files, Eise.app asks whether to process them separately (batch) or combine them into one stack. In batch mode, each file is stacked independently with the same settings.</p>
				<p>Batch processing and continuous stacking are independent features: batch processes multiple files, continuous explores different frame percentages on a single file.</p>
				<p>After batch stacking completes, all stacked results are loaded into the Post Processor together. Any processing you apply (wavelet sharpening, color correction, RGB alignment) is applied to all stacks at once, so your entire sequence gets consistent processing.</p>
				<div class="plain-list">
					<div>
						<h4>Align Stacks</h4>
						<p>In the Post Processor, use the "Align Stacks" button to align all stacked results so they match in size and position. This removes wobble and size differences between individual stacks, producing a smooth sequence ready for animation.</p>
					</div>
					<div>
						<h4>MP4 Export</h4>
						<p>Once your stacks are aligned, you can export them as an MP4 animation. This creates a timelapse video showing planetary rotation or surface changes across your imaging session.</p>
					</div>
				</div>
				<figure class="help-figure">
					<AnimationPipeline />
					<figcaption>Nine clips of Jupiter from one evening: each stacked on its own, all nine processed together with the same adjustments, then exported as an MP4 of the planet turning. The first pile is what a stack looks like before the post processor, which is why it is so dim.</figcaption>
				</figure>
			</section>

			<section id="post-processing" class="page-section">
				<p class="eyebrow">Finishing</p>
				<h3>Post-Processing Tips</h3>
				<p>A fresh stack looks flat and dark. This is normal, the detail is in there. You can also open the <NuxtLink to="/post-processor/" :prefetch="false">post-processor</NuxtLink> on its own and drop in a PNG or TIFF, without stacking. This is the order I use:</p>
				<ol class="steps">
					<li>
						<h4>Auto levels first</h4>
						<p>"Auto levels (stretch)" spreads the histogram over the full range. Every slider after it works better on a stretched image. If it gets too bright, lower the percentage next to the checkbox.</p>
					</li>
					<li>
						<h4>Multiple sharpening options</h4>
						<p>Eise has multiple sharpening options. There is a single Wavelet option, Unsharp Mask or Deconolution. You can also open Advanced multi-layer wavelets. This allows for 5 layers of wavelets, and noise reduction.</p>	
					</li>
					<li>
						<h4>Try "Luminance only".</h4>
						<p>Luminance only sharpens brightness and leaves color alone, so you get less color speckle. It does wash the colors out a bit, so add some saturation back.</p>
					</li>
					<li>
						<h4>Apply RGB alignment if you see red and blue edges</h4>
						<p>A red edge on one side of the planet and a blue edge on the other is atmospheric dispersion. It gets worse the lower the planet was in the sky. Turn on "Auto RGB alignment", or use the manual link next to it.</p>
					</li>
					<li>
						<h4>Build up saturation in passes</h4>
						<p>One big saturation push clips the brightest zones. Set a modest Saturation and raise "Saturation repeats" to apply it a few times. Vibrance is gentler if only the washed-out areas need help.</p>
					</li>
					<li>
						<h4>Gamma lifts the dark parts</h4>
						<p>Gamma brings out faint detail near the limb while the bright middle stays intact. Gain scales the whole image, so use it when everything is too dim or too bright.</p>
					</li>
					<li>
						<h4>Crop and mask the edges last</h4>
						<p>The outer pixels collect alignment artefacts, and sharpening makes them visible. "Select crop area" trims them. "Add edge mask" softens the border, handy for a full-disk shot.</p>
					</li>
					<li>
						<h4>Rotate in Eise</h4>
						<p>Use the Rotation slider to turn the planet north-up. Do it here before you export, that keeps the quality.</p>
					</li>
					<li>
						<h4>Pick the right export</h4>
						<p>16-bit PNG keeps your adjustments at full precision, 8-bit PNG is for sharing. "PNG 16-bit unprocessed" is the plain stack, for post processing in other software or later. "Optimize size for sharpness" suggests an output size based on the limb width.</p>
					</li>
				</ol>
			</section>

			<section id="requirements" class="page-section">
				<p class="eyebrow">Compatibility</p>
				<h3>Technology</h3>
				<p>Eise.app is built with Nuxt/Vue, WebGPU, WebWorkers and other modern webtechnologies. For video processing customer software is written, but also mediabunny is used for native decoding, and if all does not work, Eise falls back to ffmpeg. All processing happens in your browser - works on any operating system without installation. For some file types, the GPU could fallback to CPU mode. This is slower, but works, and gives good demo still.</p>

				<h4>Browser Requirements</h4>
				<p>Eise.app uses WebGPU for fast GPU-accelerated stacking and image processing. Here are the minimum browser versions:</p>
				<div class="table-wrapper">
					<table>
						<thead><tr><th>Platform</th><th>Minimum Version</th></tr></thead>
						<tbody>
							<tr><td class="cell-strong">Chrome</td><td class="cell-mono">113+ (Android: 121+)</td></tr>
							<tr><td class="cell-strong">Edge</td><td class="cell-mono">113+</td></tr>
							<tr><td class="cell-strong">Safari</td><td class="cell-mono">18+ (macOS Sequoia / iOS 18)</td></tr>
							<tr><td class="cell-strong">Firefox</td><td class="cell-mono">141+ (Windows only for now)</td></tr>
							<tr><td class="cell-strong">Android</td><td class="cell-mono">Chrome 121+ with Android 12+</td></tr>
							<tr><td class="cell-strong">iOS</td><td class="cell-mono">Safari 18+ (iOS 18+)</td></tr>
						</tbody>
					</table>
				</div>
				<ClientOnly>
					<div class="callout" :class="{ ok: webGPUSupported === true }">
						<div>
							<strong>Your browser: {{ detectedBrowser }}</strong>
							<p v-if="webGPUSupported === null">Checking WebGPU support...</p>
							<p v-else-if="webGPUSupported">WebGPU is supported - you're good to go!</p>
							<p v-else>WebGPU not available - processing will be slower. Try updating your browser or using Chrome/Edge/Safari.</p>
						</div>
					</div>
				</ClientOnly>
				<p>Is WebGPU not working your browser? The <NuxtLink to="/download/">desktop app</NuxtLink> uses WebGPU too, and it ships with it already configured in the best way possible.</p>
			</section>

			<section id="troubleshooting" class="page-section">
				<p class="eyebrow">Troubleshooting</p>
				<h3>When something looks wrong</h3>
				<div class="plain-list">
					<div>
						<h4>Stacking is slow</h4>
						<p>Make sure you're using a browser with WebGPU support. Chrome and Edge work best. Safari 18+ also supports WebGPU. The <NuxtLink to="/download/">desktop app</NuxtLink> is another option: WebGPU is set up for you, and it does not get throttled when it runs in the background.</p>
					</div>

					<div>
						<h4>My planet looks blurry after stacking</h4>
						<p>Try selecting fewer frames (lower quality threshold). Sometimes fewer sharp frames produce better results than many mediocre frames.</p>
					</div>

					<div>
						<h4>The edges have artifacts</h4>
						<p>This is normal - use the Crop tool in the Post Processor to trim the edges.</p>
					</div>

					<div>
						<h4>Polygon artefacts in stacked image</h4>
						<p>If you see polygon or grid-like artefacts like in the image below, try increasing the <strong>AP size</strong> setting (e.g., from 30 to 50). This makes alignment patches larger and more robust for low-contrast or noisy data.</p>
						<img src="/screenshot-artefact.png" alt="Example of polygon artefacts" class="troubleshooting-image" />
						<p>Alternatively, increase the <strong>AP quality threshold</strong> (e.g., from 0.3 to 0.5) to reject uncertain alignment matches.</p>
					</div>

					<div>
						<h4>Colors look wrong</h4>
						<p>Enable "Auto color balance" in the Post Processor, or manually adjust saturation and RGB alignment.</p>
					</div>

					<div>
						<h4>Seestar logo watermark on my captures</h4>
						<p>You can turn off the logo watermark directly inside the Seestar app so future captures and saves no longer include it:</p>
						<img src="/seestar-logo-disable.jpg" alt="Seestar app screenshot showing the corner logo watermark on a planet capture" class="troubleshooting-image" />
						<ol>
							<li>Open the Seestar app.</li>
							<li>Tap <strong>Me</strong> in the bottom right corner.</li>
							<li>Tap <strong>Device Management</strong>.</li>
							<li>Locate <strong>Image Watermark</strong> and toggle it <strong>Off</strong>.</li>
						</ol>
						<p>Once toggled off, any images or MP4 videos saved or processed through the app will no longer include the corner logo or bottom watermark banner.</p>
						<p><em>Note:</em> for files you have already saved to your photo library with the logo baked in, you will need to crop or edit them manually.</p>
						<p><em>See also:</em> <NuxtLink to="/seestar-planetary-stacking/">how to stack Seestar Moon and planet MP4 videos in Eise.app</NuxtLink>.</p>
					</div>

					<div>
						<h4>Batch export "Select folder" doesn't work</h4>
						<p>The folder selection feature uses the File System Access API to save multiple files without prompting for each one.</p>
						<ClientOnly>
							<p v-if="isBrave" class="brave-tip">
								<strong>Brave users:</strong> This API is disabled by default. Enable it at
								<a href="brave://flags/#file-system-access-api" @click.prevent="copyBraveFlag">brave://flags/#file-system-access-api</a>
								(click to copy, then paste in address bar).
							</p>
						</ClientOnly>
						<p>If folder selection isn't available, exports will download normally with a prompt for each file.</p>
					</div>
				</div>
			</section>

			<section id="more-help" class="page-section">
				<div class="inset-card help-cta">
					<div>
						<h4>Need more help?</h4>
						<p>Head over to <a href="https://github.com/timing/eise.app" target="_blank">Eise.app on GitHub</a> to ask questions or report issues. Want to understand how Eise.app works under the hood? Check out the <NuxtLink to="/about/architecture/">technical architecture</NuxtLink> page with detailed pipeline diagrams and algorithm explanations.</p>
					</div>
					<div class="help-cta-actions">
						<NuxtLink to="/download/" class="cta-secondary">Download for desktop</NuxtLink>
						<NuxtLink to="/about/architecture/" class="cta-secondary">Technical architecture</NuxtLink>
						<a href="https://github.com/timing/eise.app/issues" target="_blank" rel="noopener" data-no-track @click="onLetMeKnowClick" class="cta-secondary">Send feedback</a>
					</div>
				</div>
			</section>
		</div>
	</div>
</template>

<script setup>
import { ref, onMounted, onBeforeUnmount } from 'vue';
import AnimationPipeline from '@/components/AnimationPipeline.vue';
import { useFeedback } from '@/composables/useFeedback';

const webGPUSupported = inject('webGPUSupported');
const detectedBrowser = inject('detectedBrowser');
const { openFeedback } = useFeedback();

async function onLetMeKnowClick(event) {
	// Open Sentry feedback if available; otherwise the href fallback opens
	// GitHub issues. Manually record click_ext only when we actually navigate.
	const opened = await openFeedback();
	if (opened) {
		event.preventDefault();
	} else if (typeof window !== 'undefined' && window.eise?.track) {
		window.eise.track('click_ext', { url: event.currentTarget.href });
	}
}

// Detect Brave browser
const isBrave = ref(false);
onMounted(async () => {
	// Brave exposes navigator.brave.isBrave()
	if (navigator.brave && typeof navigator.brave.isBrave === 'function') {
		isBrave.value = await navigator.brave.isBrave();
	}
});

// Table of contents. The ids match the <section> ids in the template; keeping
// the list here rather than scraping the DOM means the rail renders server-side
// too, so it is in the prerendered HTML and in the Markdown twin.
const toc = [
	{ id: 'first-stack', label: 'Your first stack' },
	{ id: 'pipeline', label: 'The stacking pipeline' },
	{ id: 'frame-selection', label: 'Frame selection modes' },
	{ id: 'batch', label: 'Batch & timelapse' },
	{ id: 'post-processing', label: 'Post-processing tips' },
	{ id: 'requirements', label: 'Browser requirements' },
	{ id: 'troubleshooting', label: 'Troubleshooting' },
	{ id: 'more-help', label: 'Need more help?' },
];
const activeSection = ref(toc[0].id);
let sectionObserver = null;

onMounted(() => {
	if (typeof IntersectionObserver === 'undefined') return;
	// Highlight whichever section owns the top third of the viewport. The
	// bottom margin keeps a short last section from flickering the rail.
	sectionObserver = new IntersectionObserver((entries) => {
		for (const entry of entries) {
			if (entry.isIntersecting) activeSection.value = entry.target.id;
		}
	}, { rootMargin: '-80px 0px -66% 0px', threshold: 0 });
	for (const item of toc) {
		const el = document.getElementById(item.id);
		if (el) sectionObserver.observe(el);
	}
});

onBeforeUnmount(() => {
	if (sectionObserver) sectionObserver.disconnect();
});

function copyBraveFlag() {
	navigator.clipboard.writeText('brave://flags/#file-system-access-api');
	alert('Copied! Paste this in your address bar: brave://flags/#file-system-access-api');
}

useHead({
	title: 'Help & How it Works - Eise.app Planetary Image Stacking Guide',
	meta: [
		{ name: 'description', content: 'Learn how to use Eise.app for planetary astrophotography. Step-by-step guide to stacking videos of planets, Moon, and Sun in your browser.' },
	],
});

useBreadcrumbSchema([
	{ name: 'Home', url: 'https://eise.app/' },
	{ name: 'About', url: 'https://eise.app/about/' },
	{ name: 'Help & How it Works', url: 'https://eise.app/about/help/' },
]);
</script>

<style scoped>
.rail-note {
	margin-top: 12px;
	padding: 14px;
}
.rail-note:first-of-type { margin-top: 20px; }
.rail-note p {
	margin: 0 0 8px;
	font-size: 13px;
	line-height: 1.5;
	color: var(--eise-bright);
}
.rail-note a {
	font-size: 13px;
	color: var(--eise-gilt-lt);
	text-decoration: none;
	border-bottom: 1px solid rgba(238, 195, 108, 0.4);
}
/* The second note is a plain aside, so it stays untinted next to the gilt one. */
.rail-note:not(.gilt) a {
	color: var(--eise-link);
	border-bottom-color: rgba(143, 207, 224, 0.32);
}

/* Numbered steps. The number is part of the heading text, so the list needs
   no marker column - just the rule between steps to keep them apart. */
/* The shared indent for lists is set by `.page-layout .content.content-panel ol`
   in app.vue, so beating it needs that same path plus the class. These rows
   carry their number in the heading and line up with the prose instead. */
.page-layout .content.content-panel ol.steps {
	list-style: none;
	margin: 18px 0 0;
	padding-left: 0;
	max-width: none;
}
.content-panel .steps li {
	padding: 16px 0;
	margin: 0;
	border-bottom: 1px solid var(--eise-panel-line);
}
.content-panel .steps li:last-child { border-bottom: none; padding-bottom: 0; }
.content-panel .steps h4 { margin: 0 0 6px; }
.content-panel .steps p { margin: 0; font-size: 15px; max-width: none; }
.content-panel .steps p + p { margin-top: 8px; }

/* Term/definition grid for the pipeline stages. */
.def-grid {
	margin: 18px 0 0;
	display: grid;
	grid-template-columns: 180px minmax(0, 1fr);
}
.def-grid dt {
	padding: 12px 0;
	border-top: 1px solid var(--eise-panel-line);
	font-family: var(--eise-mono);
	font-size: 12px;
	color: var(--eise-gilt-lt);
}
.def-grid dd {
	margin: 0;
	padding: 12px 0 12px 20px;
	border-top: 1px solid var(--eise-panel-line);
	font-size: 15px;
	line-height: 1.6;
}
.def-grid dt:last-of-type,
.def-grid dd:last-of-type { border-bottom: 1px solid var(--eise-panel-line); }
@media (max-width: 640px) {
	.def-grid { grid-template-columns: 1fr; }
	.def-grid dd { padding-left: 0; border-top: none; padding-top: 0; }
	.def-grid dt:last-of-type { border-bottom: none; }
}

/* Plain entries separated by a rule, same rhythm as the numbered steps. */
.plain-list > div {
	padding: 16px 0;
	border-bottom: 1px solid var(--eise-panel-line);
}
.plain-list > div:first-child { padding-top: 0; }
.plain-list > div:last-child { border-bottom: none; padding-bottom: 0; }
.page-layout .content.content-panel .plain-list h4 { margin: 0 0 6px; }
.page-layout .content.content-panel .plain-list p { margin: 0 0 10px; font-size: 15px; }
.page-layout .content.content-panel .plain-list > div > :last-child { margin-bottom: 0; }
.plain-list ol { font-size: 15px; margin-bottom: 10px; }

.help-cta {
	display: flex;
	align-items: center;
	justify-content: space-between;
	gap: 20px;
	flex-wrap: wrap;
	padding: 22px 24px;
}
.help-cta h4 { margin: 0 0 6px; }
.help-cta p { margin: 0; font-size: 14px; }
.help-cta-actions {
	display: flex;
	gap: 8px;
	flex-wrap: wrap;
}

.cta-secondary {
	display: inline-block;
	background: transparent;
	color: var(--eise-bright) !important;
	border: 1px solid var(--eise-panel-border);
	padding: 8px 16px;
	border-radius: 7px;
	font-size: 14px;
	text-decoration: none !important;
	font-weight: 500;
	white-space: nowrap;
}
.cta-secondary:hover {
	background: rgba(255, 255, 255, 0.07);
}
.cell-strong { color: var(--eise-bright) !important; }
.cell-mono { font-family: var(--eise-mono); font-size: 13px; }
.troubleshooting-image {
	max-width: 100%;
	max-height: 200px;
	display: block;
	margin: 0.5rem 0;
	border-radius: 6px;
	border: 1px solid rgba(255, 255, 255, 0.12);
}
.brave-tip {
	background: rgba(217, 169, 74, 0.1);
	border: 1px solid rgba(217, 169, 74, 0.32);
	border-radius: 6px;
	padding: 10px;
	color: var(--eise-body);
}
.brave-tip a {
	color: var(--eise-gilt-lt);
	font-family: var(--eise-mono);
}
.help-video {
	max-width: 100%;
	max-height: 400px;
	display: block;
	margin: 0.75rem 0;
	border-radius: 8px;
	border: 1px solid rgba(255, 255, 255, 0.12);
}
.help-figure {
	margin: 20px 0 0;
}
.help-figure img {
	max-width: 100%;
	max-height: 480px;
	display: block;
	border-radius: 8px;
	border: 1px solid rgba(255, 255, 255, 0.12);
	box-shadow: 0 8px 28px rgba(3, 11, 20, 0.32);
}
.help-figure figcaption {
	font-size: 13px;
	color: var(--eise-muted-2);
	margin-top: 0.6rem;
	line-height: 1.55;
	max-width: 68ch;
}
</style>
