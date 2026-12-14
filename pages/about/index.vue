<template>
	<div class="page-layout page-layout-wide">
		<div class="content content-panel">
			<p class="eyebrow">About</p>
			<h2>About Eise.app</h2>
			<p class="page-subtitle">Image stacker for planets, the Moon &amp; the Sun</p>

			<p class="lead">
				Eise.app is a (the first!) browser-based planetary image stacking tool for astrophotography,
				using lucky imaging. All algorithms run in your browser, and nothing is uploaded.
			</p>

			<!-- Who is behind this. Above the fold on purpose: the origin story is the
			     one thing on this page nobody else could have written. -->
			<div class="inset-card maker-card">
				<p class="maker-name">Built by Tijmen (<a href="https://github.com/timing" target="_blank" rel="noopener">@timing</a>)</p>
				<p>
					I started Eise.app in 2023 because I couldn't get any stacking software to run on an ARM Mac.
					AutoStakkert4! didn't work in Wine, PSS had dependency issues, and Lynkeos crashed
					continuously. So I wrote a planetary image stacker that runs in the browser instead.
				</p>
				<p class="maker-links">
					<a href="https://github.com/timing/eise.app" target="_blank" rel="noopener">GitHub</a>
					<a href="https://github.com/timing/eise.app/issues" target="_blank" rel="noopener">Report a bug</a>
					<a href="https://buymeacoffee.com/timing" target="_blank" rel="noopener">Buy me a coffee</a>
				</p>
			</div>

			<section class="page-section">
				<p class="eyebrow">The name</p>
				<h3>An ode to a Frisian planetarium builder</h3>
				<p>
					The name is an ode to <a href="https://en.wikipedia.org/wiki/Eise_Eisinga" target="_blank">Eise Eisinga</a>, a Frisian (NL) amateur astronomer who built a planetarium in his living room.
				</p>
				<p>
					The stacking pipeline includes automatic frame ranking, per-frame cropping and centering, local alignment with de-warping,
					drizzle upscaling, and quality-weighted frame accumulation.
					Another cool feature is Continuous Stacking and with the a built-in post processor it has become more easy to find the best optimal stack percentage.
					<NuxtLink to="/about/help/">Tips on using Eise.app</NuxtLink>,
					<NuxtLink to="/about/planetary-stacking-software-comparison/">compare it to other stacking software</NuxtLink>.
				</p>
				<p>You can also use the <NuxtLink to="/post-processor/" :prefetch="false">post-processor</NuxtLink> directly on any image.</p>
				<p>Curious what people are making with Eise? Browse the <NuxtLink to="/gallery/">community gallery</NuxtLink>. I would love to see yourt stacks, so please show them!</p>
			</section>

			<section id="testimonials" class="page-section" aria-label="What users say">
				<p class="eyebrow">What users say</p>
				<h3>From the feedback form</h3>
				<div class="card-grid testimonial-grid" style="--card-min: 230px;">
					<figure class="inset-card">
						<blockquote>“Very good app — it helped me massively improve my image of the Moon.”</blockquote>
						<figcaption>Santhiago · Costa Rica</figcaption>
					</figure>
					<figure class="inset-card">
						<blockquote>“Very satisfied with the result.”</blockquote>
						<figcaption>Alexis · France</figcaption>
					</figure>
					<figure class="inset-card">
						<blockquote>“Happy this is easy to use.”</blockquote>
						<figcaption>Astroyouda · Indonesia</figcaption>
					</figure>
				</div>
				<p class="testimonials-note">Quotes translated to English, collected via the feedback form.</p>
			</section>

			<section class="page-section">
				<p class="eyebrow">Screens</p>
				<h3>The whole flow, start to finish</h3>

				<!-- Screenshot carousel -->
				<div class="screenshot-carousel">
					<button class="carousel-btn prev" @click="prevScreenshot">&lsaquo;</button>
					<div class="carousel-container" @click="showLightbox = true">
						<img :src="screenshots[currentScreenshot].src" :alt="screenshots[currentScreenshot].alt" loading="lazy" />
					</div>
					<button class="carousel-btn next" @click="nextScreenshot">&rsaquo;</button>
					<div class="carousel-dots">
						<span
							v-for="(_, idx) in screenshots"
							:key="idx"
							class="dot"
							:class="{ active: idx === currentScreenshot }"
							@click="currentScreenshot = idx"
						></span>
					</div>
				</div>
				<p class="carousel-caption">{{ screenshots[currentScreenshot].caption }}</p>

				<!-- Lightbox popup -->
				<div v-if="showLightbox" class="lightbox-overlay" @click="showLightbox = false">
					<button class="lightbox-btn prev" @click.stop="prevScreenshot">&lsaquo;</button>
					<img :src="screenshots[currentScreenshot].src" :alt="screenshots[currentScreenshot].alt" @click.stop />
					<button class="lightbox-btn next" @click.stop="nextScreenshot">&rsaquo;</button>
					<button class="lightbox-close" @click="showLightbox = false">&times;</button>
				</div>
			</section>

			<section class="page-section">
				<p class="eyebrow">Under the hood</p>
				<h3>Technology</h3>
				<p>Built with Nuxt/Vue, using MediaBunny, ffmpeg.js and webGPU.</p>

				<h4>Browser requirements</h4>
				<p>Eise.app uses WebGPU for fast GPU-accelerated processing. See <NuxtLink to="/about/help/">browser requirements</NuxtLink> for minimum versions.</p>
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
			</section>

			<section class="page-section">
				<p class="eyebrow">Alternatives</p>
				<h3>Alternative software</h3>
				<p>
					Eise.app works well for quick astrophotography results without installing anything.
					For a detailed comparison with AutoStakkert!, Planetary System Stacker, Registax, and other tools,
					see the comparisons below.
				</p>
				<ul>
					<li><NuxtLink to="/about/planetary-stacking-software-comparison/">Stacking software comparison</NuxtLink> - all the tools side by side</li>
					<li><NuxtLink to="/about/autostakkert-vs-eise/">AutoStakkert! vs Eise.app</NuxtLink></li>
					<li><NuxtLink to="/about/registax-vs-eise/">Registax 6 vs Eise.app</NuxtLink></li>
					<li><NuxtLink to="/about/planetary-system-stacker-vs-eise/">PSS vs Eise.app</NuxtLink></li>
				</ul>
			</section>

			<section id="community" class="page-section">
				<p class="eyebrow">Community &amp; feedback</p>
				<h3>Show me what you stacked</h3>
				<div class="card-grid" style="--card-min: 320px;">
					<div class="inset-card community-card">
						<h4>Eise's gallery</h4>
						<p>
							Eise has a <NuxtLink to="/gallery/">gallery with stacks from other astrophotographers</NuxtLink>.
							You can publish your stacks from the post processor after stacking and post processing,
							or you can upload an Eise stack you've already saved on the gallery page itself.
						</p>
						<div class="community-cta-row">
							<NuxtLink to="/gallery/" class="cta-secondary">Open the gallery</NuxtLink>
						</div>
					</div>

					<div class="inset-card community-card">
						<h4>Sharing outside Eise.app</h4>
						<p>If you're happy with your stack, you can also tell the world! For example:</p>
						<ul>
							<li>Post on <a href="https://www.reddit.com/r/astrophotography/" target="_blank" rel="noopener">r/astrophotography</a> and mention Eise.app :-)</li>
							<li>Post to Instagram or X with <strong>#eiseapp</strong>.</li>
						</ul>
					</div>

					<div class="inset-card community-card">
						<h4>Bugs and feature requests</h4>
						<p>For any bug or feature request, let me know! It could be I need your data, but we'll figure that out.</p>
						<div class="community-cta-row">
							<a href="https://github.com/timing/eise.app/issues" target="_blank" rel="noopener" data-no-track @click="onLetMeKnowClick" class="cta-secondary">Send feedback</a>
							<a href="https://github.com/timing/eise.app/issues/new" target="_blank" rel="noopener" class="cta-secondary">Report on GitHub</a>
							<a href="https://github.com/timing/eise.app/discussions" target="_blank" rel="noopener" class="cta-secondary">Share on Discussions</a>
						</div>
					</div>

					<div class="inset-card gilt community-card">
						<h4>Support the project</h4>
						<p>Eise.app is free, open source, and I build it in my spare time. If you like Eise, then feel free to buy me a coffee!</p>
						<div class="community-cta-row">
							<a href="https://buymeacoffee.com/timing" target="_blank" rel="noopener" class="bmc-btn">
								<span class="bmc-btn-emoji">☕</span>
								<span class="bmc-btn-text">Buy me a coffee</span>
							</a>
						</div>
					</div>
				</div>
			</section>

			<section id="newsletter" class="page-section" aria-label="Newsletter signup">
				<div class="inset-card newsletter-section">
					<h4>Stay in the loop</h4>
					<p>Get an occasional email when Eise has updates. No spam, unsubscribe any time.</p>
					<MailingListForm
						submit-label="Subscribe"
						usecase-label="What are you into? (optional)"
						usecase-placeholder="e.g., Jupiter with a C8, lunar mosaics, solar Hα..."
						track-source="about-newsletter"
					/>
				</div>
			</section>

			<p class="acknowledgment">
				This project draws inspiration from <a target="_blank" href="https://github.com/Rolf-Hempel/PlanetarySystemStacker">Planetary System Stacker</a> by Rolf Hempel.
				Thank you Rolf for making PSS open source and documenting the algorithms.
			</p>
		</div>
	</div>
</template>

<script setup>
import { useFeedback } from '@/composables/useFeedback';
import MailingListForm from '@/components/MailingListForm.vue';

const { openFeedback } = useFeedback();
const webGPUSupported = inject('webGPUSupported');
const detectedBrowser = inject('detectedBrowser');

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

useHead({
	link: [
		{ rel: 'preconnect', href: 'https://fonts.googleapis.com' },
		{ rel: 'preconnect', href: 'https://fonts.gstatic.com', crossorigin: '' },
		{ rel: 'stylesheet', href: 'https://fonts.googleapis.com/css2?family=Cookie&display=swap' }
	]
});

// Screenshot carousel. One slide per step of the flow, in the order you meet
// them, so the strip reads as the pipeline rather than as five loose shots.
const screenshots = [
	{
		src: '/screenshot-upload.webp',
		alt: 'The Eise.app stack page: file picker on the left, target and frame selection settings below it',
		caption: 'Drop in a SER, AVI, MP4 or RAW sequence and choose how the stack should run.',
	},
	{
		src: '/screenshot-analyzing.webp',
		alt: 'Eise.app analyzing frames, with a progress readout and the sharpest frame found so far',
		caption: 'Every frame is cropped, centered on the planet and scored for sharpness.',
	},
	{
		src: '/screenshot-select-frames.webp',
		alt: 'The quality threshold screen: a sharpness curve, a slider and a preview of the selected frame',
		caption: 'Pick how many of the best frames go into the stack.',
	},
	{
		src: '/screenshot-stacking.webp',
		alt: 'Eise.app aligning and stacking, showing the reference frame and its grid of alignment points',
		caption: 'Alignment points track the detail and de-warp each frame before it is added.',
	},
	{
		src: '/screenshot-postprocessor.webp',
		alt: 'The post processor holding the freshly stacked Jupiter, before any sharpening',
		caption: 'The finished stack opens in the post processor, untouched.',
	},
	{
		src: '/screenshot-result.webp',
		alt: 'The same Jupiter stack after wavelet sharpening and color correction',
		caption: 'Wavelet sharpening and color correction bring out the detail.',
	},
];
const currentScreenshot = ref(0);
const showLightbox = ref(false);

function nextScreenshot() {
	currentScreenshot.value = (currentScreenshot.value + 1) % screenshots.length;
}

function prevScreenshot() {
	currentScreenshot.value = (currentScreenshot.value - 1 + screenshots.length) % screenshots.length;
}

useHead({
	title: 'About Eise.app - Browser-Based Planetary Image Stacking',
	meta: [
		{ name: 'description', content: 'Eise.app is the first fully browser-based planetary image stacking tool for astrophotography. Process planets, the Moon, and Sun images without installation - works on Mac, Windows, and Linux.' },
		{ name: 'keywords', content: 'planetary image stacking, astrophotography software, browser-based stacking, lucky imaging, planetary photography' },
	],
});
</script>

<style scoped>
/* Cards on the dark panel carry their own surface, so these rules only cover
   what .inset-card does not: the buttons, the quote type, and the form. */
.community-card { display: flex; flex-direction: column; }
.community-card ul { margin-bottom: 0; }
.community-cta-row {
	display: flex;
	flex-wrap: wrap;
	gap: 10px;
	margin: auto 0 0;
	padding-top: 14px;
}
.bmc-btn {
	display: inline-flex;
	align-items: center;
	gap: 8px;
	background: #FFDD00;
	color: #000000 !important;
	border: 1px solid #000000;
	border-radius: 6px;
	padding: 8px 18px;
	font-family: 'Cookie', cursive;
	font-size: 22px;
	line-height: 1;
	text-decoration: none !important;
	box-shadow: 0 1px 2px rgba(0, 0, 0, 0.15);
	transition: opacity 0.2s;
}
.bmc-btn:hover {
	opacity: 0.85;
}
.bmc-btn-emoji {
	font-size: 20px;
	font-family: system-ui, sans-serif;
}
.bmc-btn-text {
	position: relative;
	top: 2px;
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
}
.cta-secondary:hover {
	background: rgba(255, 255, 255, 0.07);
}
.newsletter-section :deep(input) {
	background: rgba(0, 0, 0, 0.28);
	border: 1px solid var(--eise-panel-border);
	color: var(--eise-bright);
}
.newsletter-section :deep(label) {
	color: var(--eise-muted-2);
}
.testimonial-grid figure {
	margin: 0;
	display: flex;
	flex-direction: column;
	gap: 14px;
}
.testimonial-grid blockquote {
	margin: 0;
	font-size: 15px;
	line-height: 1.6;
	color: var(--eise-bright);
}
.testimonial-grid figcaption {
	margin-top: auto;
	font-family: var(--eise-mono);
	font-size: 11px;
	letter-spacing: 0.04em;
	color: var(--eise-muted);
}
.testimonials-note {
	margin-top: 0.75rem;
	font-size: 12px;
	color: var(--eise-muted);
}
.acknowledgment {
	margin: 40px 0 0;
	padding-top: 24px;
	border-top: 1px solid var(--eise-panel-line);
	font-size: 13px;
	color: var(--eise-muted);
}

.screenshot-carousel {
	position: relative;
	margin: 2rem 0;
	display: flex;
	align-items: center;
	gap: 0.5rem;
}

.carousel-container {
	flex: 1;
	overflow: hidden;
	border-radius: 8px;
	box-shadow: 0 4px 12px rgba(0, 0, 0, 0.3);
	aspect-ratio: 1600 / 1117;
	/* All slides are normalised to one size by scripts/normalize-screenshots.mjs,
	   so the frame fits them exactly and nothing shifts between slides. */
	background: #0e3a49;
	cursor: pointer;
}

.carousel-container img {
	width: 100%;
	height: 100%;
	object-fit: contain;
	display: block;
}

.carousel-caption {
	margin: 0.75rem 0 0;
	text-align: center;
	font-size: 13px;
	color: var(--eise-muted-2);
}

.carousel-btn {
	background: rgba(255, 255, 255, 0.045);
	border: 1px solid var(--eise-panel-border);
	color: var(--eise-bright);
	font-size: 2rem;
	width: 40px;
	height: 40px;
	border-radius: 50%;
	cursor: pointer;
	display: flex;
	align-items: center;
	justify-content: center;
	transition: background 0.2s, border-color 0.2s;
	flex-shrink: 0;
	line-height: 1;
	padding: 0;
}

.carousel-btn:hover {
	background: rgba(255, 255, 255, 0.1);
	border-color: rgba(255, 255, 255, 0.24);
}

.carousel-dots {
	position: absolute;
	bottom: -1.5rem;
	left: 50%;
	transform: translateX(-50%);
	display: flex;
	gap: 0.5rem;
}

.dot {
	width: 8px;
	height: 8px;
	border-radius: 50%;
	background: rgba(255, 255, 255, 0.22);
	cursor: pointer;
	transition: background 0.2s;
}

.dot.active {
	background: var(--eise-gilt);
}

.dot:hover {
	background: rgba(255, 255, 255, 0.45);
}

/* Lightbox popup */
.lightbox-overlay {
	position: fixed;
	top: 0;
	left: 0;
	right: 0;
	bottom: 0;
	background: rgba(0, 0, 0, 0.9);
	display: flex;
	align-items: center;
	justify-content: center;
	z-index: 1000;
	padding: 2rem;
}

.lightbox-overlay > img {
	max-width: 90vw;
	max-height: 90vh;
	object-fit: contain;
	border-radius: 4px;
}

.lightbox-btn {
	position: absolute;
	top: 50%;
	transform: translateY(-50%);
	background: rgba(255, 255, 255, 0.1);
	border: 1px solid rgba(255, 255, 255, 0.3);
	color: white;
	font-size: 3rem;
	width: 60px;
	height: 60px;
	border-radius: 50%;
	cursor: pointer;
	display: flex;
	align-items: center;
	justify-content: center;
	transition: background 0.2s;
}

.lightbox-btn:hover {
	background: rgba(255, 255, 255, 0.2);
}

.lightbox-btn.prev {
	left: 1rem;
}

.lightbox-btn.next {
	right: 1rem;
}

.lightbox-close {
	position: absolute;
	top: 1rem;
	right: 1rem;
	background: none;
	border: none;
	color: white;
	font-size: 2.5rem;
	cursor: pointer;
	opacity: 0.7;
	transition: opacity 0.2s;
}

.lightbox-close:hover {
	opacity: 1;
}

/* Maker card: who built this, directly under the lead. */
.maker-card {
	margin-top: 26px;
}
.maker-name {
	margin: 0 0 10px;
	color: var(--eise-bright);
	font-weight: 600;
}
.maker-links {
	display: flex;
	flex-wrap: wrap;
	gap: 18px;
	margin: 14px 0 0;
	font-size: 14px;
}
</style>
