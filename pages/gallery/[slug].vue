<template>
	<div class="page-layout image-page">
		<div v-if="pending && !item" class="gallery-msg">Loading…</div>

		<!-- Not an error state: a link that no longer resolves is an ordinary
		     thing, and painting it red overstates it. The job here is to say
		     plainly what happened and hand back a way onward. -->
		<div v-else-if="!pending && !item" class="not-found">
			<svg class="not-found-glyph" viewBox="0 0 120 120" aria-hidden="true" focusable="false">
				<g fill="none" stroke="currentColor">
					<circle cx="60" cy="60" r="52" stroke-width="1" stroke-opacity="0.35" />
					<circle cx="60" cy="60" r="38" stroke-width="5" stroke-opacity="0.12" stroke-dasharray="3 9" />
					<circle cx="60" cy="60" r="24" stroke-width="1" stroke-opacity="0.35" />
				</g>
				<circle cx="60" cy="8" r="3.5" fill="#d9a94a" />
			</svg>
			<h1>That image isn't in the gallery</h1>
			<p>
				It may have been removed, or the address may be mistyped. Everything
				published is still one click away.
			</p>
			<div class="not-found-actions">
				<NuxtLink to="/gallery/" class="btn-primary">Browse the gallery</NuxtLink>
				<NuxtLink to="/" class="action-secondary">Stack an image</NuxtLink>
			</div>
		</div>

		<div v-else class="image-content" :class="{ 'is-loading': pending }">
			<div class="image-topbar">
				<NuxtLink to="/gallery/" class="back-link">
					<svg width="15" height="15" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M15 5l-7 7 7 7" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" /></svg>
					Gallery
				</NuxtLink>
				<span v-if="prev || next" class="browse-hint">← → to browse</span>
			</div>

			<div class="image-split">
				<div class="image-column">
					<!-- Above the photo, not on it: overlay arrows sat right on the
					     planet on a tight planetary crop. Named rather than bare
					     arrows, so you can see where each one goes, and they double
					     as the links that let a crawler walk the gallery image by
					     image instead of meeting 124 orphan pages. -->
					<div v-if="prev || next" class="neighbours">
						<NuxtLink v-if="prev" :to="`/gallery/${prev.slug || prev.id}/`" class="neighbour">
							<svg width="15" height="15" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M15 5l-7 7 7 7" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" /></svg>
							<img :src="prev.thumb_url" alt="" width="42" height="42" loading="lazy" />
							<span class="neighbour-text">
								<span class="neighbour-dir">Newer</span>
								<span class="neighbour-title">{{ prev.title || 'Untitled' }}</span>
							</span>
						</NuxtLink>
						<span v-else class="neighbour-spacer" />
						<NuxtLink v-if="next" :to="`/gallery/${next.slug || next.id}/`" class="neighbour neighbour-right">
							<svg width="15" height="15" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M9 5l7 7-7 7" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" /></svg>
							<img :src="next.thumb_url" alt="" width="42" height="42" loading="lazy" />
							<span class="neighbour-text">
								<span class="neighbour-dir">Older</span>
								<span class="neighbour-title">{{ next.title || 'Untitled' }}</span>
							</span>
						</NuxtLink>
					</div>
					<div class="image-frame" :style="frameStyle">
						<img
							ref="imgEl"
							:src="item.image_url"
							:alt="imageAlt"
							:width="item.width || null"
							:height="item.height || null"
							:class="{ loaded: imageLoaded }"
							decoding="async"
							@load="onImageLoad"
							@error="imageLoading = false" />

						<!-- Only ever shown by the client: the server cannot know
						     whether the file has arrived, and a spinner baked into
						     the prerendered HTML would sit there forever for anyone
						     not running JS. -->
						<div v-if="imageLoading" class="image-spinner"><span class="spinner" /></div>
					</div>
				</div>

				<div class="meta-column">
					<div>
						<h1>{{ item.title || 'Untitled' }}</h1>
						<p class="byline">
							by {{ item.name }}
							<span v-if="item.captured_at" class="captured"> · captured {{ formatCapture(item.captured_at) }}</span>
						</p>
						<span v-if="pipelineLabel" class="opt-badge" :class="{ gilt: pipelineStrong }" :title="pipelineHint">{{ pipelineLabel }}</span>
					</div>

					<p v-if="item.description" class="description">{{ item.description }}</p>

					<div class="actions">
						<a :href="item.image_url" target="_blank" rel="noopener" class="action-primary">
							<svg width="15" height="15" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M12 4v11m0 0l-4-4m4 4l4-4M5 19h14" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" /></svg>
							Full resolution
							<span v-if="item.width && item.height" class="dims">{{ item.width }} × {{ item.height }}</span>
						</a>
						<a v-if="item.astrobin_url" :href="item.astrobin_url" target="_blank" rel="noopener" class="action-secondary">Astrobin profile</a>
					</div>

					<!-- The reason this is a page and not a popup: the lightbox had
					     to fold a 13-row stack record behind a disclosure triangle.
					     Here there is room to simply show it. -->
					<div v-if="settingsGroups.length" class="spec-groups">
						<section v-for="group in settingsGroups" :key="group.title" class="spec-group">
							<h2>{{ group.title }}</h2>
							<dl>
								<div v-for="row in group.rows" :key="row.label" class="spec">
									<dt>{{ row.label }}</dt>
									<dd>{{ row.value }}</dd>
								</div>
							</dl>
						</section>
					</div>

					<p class="published">Published {{ formatPublished(item.approved_at || item.created_at) }}.</p>
				</div>
			</div>

			<div class="gallery-cta">
				<h3>Show off your work</h3>
				<p>Publish a stack straight from Eise, or upload an Eise stack you've already saved.</p>
				<div class="gallery-cta-actions">
					<NuxtLink to="/" class="btn-primary">Stack an image</NuxtLink>
					<NuxtLink to="/gallery/" class="btn-primary">Browse the gallery</NuxtLink>
				</div>
			</div>
		</div>
	</div>
</template>

<script setup>
import { computed, nextTick, ref, watch, onMounted, onBeforeUnmount } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { PIPELINE, PIPELINE_LABEL, formatSettings } from '@/utils/eiseMetadata.js';

const API_BASE = 'https://gallery.eise.app';
const SITE = 'https://eise.app';

const route = useRoute();
const router = useRouter();

// Fetched during `nuxt generate` for every approved image, so each page ships
// real HTML with its own title, description and JSON-LD. The same call runs on
// the client for an image approved since the last deploy, which has no
// prerendered page and arrives through the /gallery/* fallback rewrite.
// Keyed by slug and kept for the life of the tab, so walking back and forth
// with the arrows hits the network once per image rather than once per press.
// The gallery is ~124 rows of small JSON, so this cannot grow worryingly.
const responses = new Map();

async function loadImage(slug) {
	if (responses.has(slug)) return responses.get(slug);
	try {
		// The site is fully static, so the only server-side run of this page is
		// `nuxt generate`. A lookup that fails there does not merely show a
		// visitor the not-found panel: it bakes that panel, and the `noindex`
		// below it, into a 200 page that sits live until the next deploy. Nine
		// image pages went into Search Console as "Excluded by 'noindex' tag"
		// that way. So the build gets real retries and a long timeout, where a
		// browser gets one quick try and a graceful miss.
		//
		// $fetch retries network errors and 5xx/429 but not a 404, which is what
		// a genuinely unapproved slug returns, so a deleted image still fails
		// fast rather than stalling the build for four attempts.
		const res = await $fetch(`${API_BASE}/submissions/${encodeURIComponent(slug)}`,
			import.meta.server ? { retry: 3, retryDelay: 1000, timeout: 20000 } : {});
		responses.set(slug, res);
		return res;
	} catch (err) {
		// Build time: say so and stop. Nitro records the route as failed and
		// writes no HTML, which reconcile-sitemap.mjs then drops from the
		// sitemap. A missing page is a 404 that the next build repairs; a
		// shipped noindex page is a page Google is told to forget.
		if (import.meta.server) throw new Error(`gallery lookup failed for "${slug}": ${err}`);
		return null;
	}
}

// One key, not one per slug: vue-router reuses this component across image
// pages, so setup runs once and the `watch` below is what refetches.
let lastLoaded = null;
const { data, pending } = await useAsyncData(
	'gallery-image',
	async () => {
		const slug = route.params.slug;
		// Navigating away updates route.params before this component unmounts,
		// so the watcher fires once with no slug at all. Without this guard that
		// became a real GET /submissions/undefined on every exit: a wasted round
		// trip against an API that cold-starts at over a second, and a 404 in the
		// console of a page that did nothing wrong. Hold the last response rather
		// than returning null, which would flash the not-found panel on the way
		// out.
		if (!slug) return lastLoaded;
		const res = await loadImage(slug);
		if (res) lastLoaded = res;
		return res;
	},
	{ watch: [() => route.params.slug] },
);

const item = computed(() => data.value?.item || null);
const prev = computed(() => data.value?.prev || null);
const next = computed(() => data.value?.next || null);

const imgEl = ref(null);
// Separate from imageLoaded on purpose. imageLoaded starts true so the
// server-rendered photo is visible; this starts false so no spinner is baked
// into that same HTML. onMounted reconciles the two against the real element.
const imageLoading = ref(false);
// Starts true, which is what the server renders. Two things break if it starts
// false: the prerendered HTML ships the photo at opacity 0, invisible to
// anything that does not run JS; and on a direct visit the browser routinely
// finishes fetching the image before Vue hydrates and attaches @load, so the
// event never arrives and the image stays faded out for good. The fade is
// re-armed below only for a client-side move to a different image, where the
// element and its listener exist before the new src is set.
const imageLoaded = ref(true);

// Hold the image's box open at its real aspect ratio before the file arrives,
// so the layout does not collapse and then jolt. Rows with no recorded
// dimensions get no reservation, which is the old behaviour.
const frameStyle = computed(() => {
	if (!item.value?.width || !item.value?.height) return null;
	return { aspectRatio: `${item.value.width} / ${item.value.height}` };
});

// A new image is a new load; without this the fade-in would be skipped for
// every image after the first, since the component instance is reused. A
// neighbour already in the browser cache reports `complete` straight away and
// skips the fade rather than flickering through it.
function onImageLoad() {
	imageLoaded.value = true;
	imageLoading.value = false;
}

// Settle the first paint against reality. On a direct visit the markup says
// "visible" because that is the right default without JS, but the file is
// usually still downloading, which is exactly when a spinner earns its place.
onMounted(() => {
	if (imgEl.value && !imgEl.value.complete) {
		imageLoaded.value = false;
		imageLoading.value = true;
	}
});

watch(() => item.value?.id, () => {
	imageLoaded.value = false;
	imageLoading.value = true;
	nextTick(() => { if (imgEl.value?.complete) onImageLoad(); });
});

// The neighbours' own payloads, warmed while the visitor is still looking at
// this one. The edge script cold-starts at ~1.3s against ~150ms warm, so a
// press that lands on a cached response is the difference between instant and
// a second of nothing. Idle, client-only, and failures are ignored.
function warmNeighbours() {
	if (!import.meta.client) return;
	const run = () => {
		for (const n of [prev.value, next.value]) {
			if (n?.slug && !responses.has(n.slug)) loadImage(n.slug);
		}
	};
	if (typeof requestIdleCallback === 'function') requestIdleCallback(run, { timeout: 2000 });
	else setTimeout(run, 300);
}
onMounted(warmNeighbours);
watch(() => item.value?.id, warmNeighbours);

// The API resolves a slug whose words are stale but whose id tail is intact, so
// an old link keeps working. Correct the address bar once on the client, with
// replace() so it does not add a history entry the back button has to escape.
onMounted(() => {
	if (data.value?.canonical && item.value?.slug) {
		router.replace(`/gallery/${item.value.slug}/`);
	}
});

// Arrow keys walk the gallery, matching the on-image buttons. Ignored while a
// field has focus so typing in a form never navigates away.
function onKeydown(e) {
	if (e.metaKey || e.ctrlKey || e.altKey) return;
	const tag = document.activeElement?.tagName;
	if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
	// While a page is still loading, prev/next still describe the image being
	// replaced. Acting on them skips one: press Left then Right quickly and you
	// land two images along instead of back where you started. Escape is still
	// allowed, since leaving does not depend on which image is current.
	if (pending.value && e.key !== 'Escape') return;
	if (e.key === 'ArrowLeft' && prev.value) router.push(`/gallery/${prev.value.slug || prev.value.id}/`);
	if (e.key === 'ArrowRight' && next.value) router.push(`/gallery/${next.value.slug || next.value.id}/`);
	if (e.key === 'Escape') router.push('/gallery/');
}
onMounted(() => window.addEventListener('keydown', onKeydown));
onBeforeUnmount(() => window.removeEventListener('keydown', onKeydown));

const pipelineLabel = computed(() => {
	const p = item.value?.pipeline;
	if (!p || p === PIPELINE.UNKNOWN || p === PIPELINE.IMPORTED) return '';
	return PIPELINE_LABEL[p] || '';
});
// Gilt for the claims worth making loudly: this image was stacked here.
const pipelineStrong = computed(() =>
	item.value?.pipeline === PIPELINE.STACKED_POST || item.value?.pipeline === PIPELINE.STACKED);
const pipelineHint = computed(() => item.value?.provenance_source === 'analytics_backfill'
	? 'Reconstructed from site activity, not reported by the browser that published it'
	: '');

const settingsGroups = computed(() => {
	const groups = [];
	const stack = formatSettings(item.value?.stack_settings);
	if (stack.length) groups.push({ title: 'Stacking', rows: stack });
	const post = formatSettings(item.value?.post_settings);
	if (post.length) groups.push({ title: 'Post-processing', rows: post });
	return groups;
});

// Same rule as the grid's cards: describe the picture, and only claim Eise did
// the work when the record says it did.
const imageAlt = computed(() => {
	if (!item.value) return '';
	const subject = `${item.value.title || 'Planetary stack'} by ${item.value.name}`;
	if (item.value.pipeline === PIPELINE.STACKED_POST) return `${subject}, stacked and post-processed with Eise.app`;
	if (item.value.pipeline === PIPELINE.STACKED) return `${subject}, stacked with Eise.app`;
	if (item.value.pipeline === PIPELINE.POST) return `${subject}, post-processed with Eise.app`;
	return subject;
});

function formatCapture(iso) {
	const d = new Date(iso + 'T00:00:00Z');
	if (isNaN(d.getTime())) return iso;
	return d.toLocaleDateString(undefined, { year: 'numeric', month: 'long', day: 'numeric' });
}

function formatPublished(ts) {
	if (!ts) return 'to the gallery';
	const d = new Date(Number(ts));
	if (isNaN(d.getTime())) return 'to the gallery';
	return d.toLocaleDateString(undefined, { year: 'numeric', month: 'long', day: 'numeric' });
}

const metaDescription = computed(() => {
	if (!item.value) return '';
	const who = `${item.value.title || 'Planetary stack'} by ${item.value.name}`;
	const how = pipelineLabel.value ? `. ${pipelineLabel.value}` : '';
	const said = item.value.description ? `. ${item.value.description}` : '';
	return `${who}${how}${said}`.slice(0, 300);
});

useHead(() => {
	if (!item.value) {
		return { title: 'Image not found — Eise Gallery', meta: [{ name: 'robots', content: 'noindex' }] };
	}
	const url = `${SITE}/gallery/${item.value.slug || item.value.id}/`;
	const title = `${item.value.title || 'Planetary stack'} by ${item.value.name} — Eise Gallery`;
	return {
		title,
		// Canonical always points at the stored slug, so a stale-worded link and
		// a bare-id permalink both consolidate onto one URL.
		link: [
			{ rel: 'canonical', href: url },
			...(prev.value?.slug ? [{ rel: 'prev', href: `${SITE}/gallery/${prev.value.slug}/` }] : []),
			...(next.value?.slug ? [{ rel: 'next', href: `${SITE}/gallery/${next.value.slug}/` }] : []),
		],
		meta: [
			{ name: 'description', content: metaDescription.value },
			{ property: 'og:title', content: title },
			{ property: 'og:description', content: metaDescription.value },
			{ property: 'og:url', content: url },
			{ property: 'og:image', content: item.value.image_url },
			...(item.value.width ? [{ property: 'og:image:width', content: String(item.value.width) }] : []),
			...(item.value.height ? [{ property: 'og:image:height', content: String(item.value.height) }] : []),
			{ property: 'og:image:alt', content: imageAlt.value },
			{ name: 'twitter:image', content: item.value.image_url },
		],
		script: [{
			type: 'application/ld+json',
			// Two graphs, because they answer different questions. The ImageObject
			// is the photo itself, which is what Google Images indexes and what the
			// sitemap's <image:image> entry points at. The BreadcrumbList is the
			// page's place in the site, which is what renders the Home > Gallery >
			// title trail in a result instead of a bare URL.
			innerHTML: JSON.stringify({
				'@context': 'https://schema.org',
				'@graph': [
					{
						'@type': 'ImageObject',
						'@id': `${url}#image`,
						name: item.value.title || `Planetary stack by ${item.value.name}`,
						...(item.value.description ? { description: item.value.description } : {}),
						contentUrl: item.value.image_url,
						thumbnailUrl: item.value.thumb_url,
						...(item.value.width && item.value.height
							? { width: item.value.width, height: item.value.height } : {}),
						creditText: item.value.name,
						creator: { '@type': 'Person', name: item.value.name },
						// dateCreated is when the sky was photographed; uploadDate is
						// when it reached the gallery. Only the first is the person's
						// own claim, and it is optional on the publish form.
						...(item.value.captured_at ? { dateCreated: item.value.captured_at } : {}),
						...(item.value.approved_at
							? { uploadDate: new Date(Number(item.value.approved_at)).toISOString() } : {}),
						// This page exists to show this one photo.
						representativeOfPage: true,
						isPartOf: { '@type': 'ImageGallery', name: 'Eise Gallery', url: `${SITE}/gallery/` },
					},
					{
						'@type': 'BreadcrumbList',
						itemListElement: [
							{ '@type': 'ListItem', position: 1, name: 'Eise.app', item: `${SITE}/` },
							{ '@type': 'ListItem', position: 2, name: 'Gallery', item: `${SITE}/gallery/` },
							{
								'@type': 'ListItem',
								position: 3,
								name: item.value.title || `Planetary stack by ${item.value.name}`,
							},
						],
					},
				],
			}),
		}],
	};
});
</script>

<style scoped>
.image-page {
	max-width: 1400px;
	margin: 0 auto;
	padding: 28px 28px 96px;
	box-sizing: border-box;
}
.image-content {
	flex: 1;
	width: 100%;
	min-width: 0;
	line-height: 1.65;
}
.gallery-msg {
	text-align: center;
	padding: 3rem 1rem;
	color: var(--eise-muted);
}
.gallery-msg a { color: var(--eise-link); }

.not-found {
	max-width: 440px;
	margin: 6vh auto 0;
	padding: 36px 32px 34px;
	border-radius: 14px;
	background: rgba(17, 50, 63, 0.55);
	border: 1px solid var(--eise-panel-line);
	text-align: center;
}
.not-found-glyph {
	width: 92px;
	height: 92px;
	margin-bottom: 18px;
	color: var(--eise-muted);
}
.not-found h1 {
	margin: 0 0 10px;
	font-size: 21px;
	line-height: 1.25;
	font-weight: 600;
	letter-spacing: -0.015em;
	color: var(--eise-bright);
	text-wrap: balance;
}
.not-found p {
	margin: 0 0 22px;
	font-size: 14.5px;
	line-height: 1.65;
	color: var(--eise-muted-2);
	text-wrap: pretty;
}
.not-found-actions {
	display: flex;
	gap: 10px;
	justify-content: center;
	flex-wrap: wrap;
}

.image-topbar {
	display: flex;
	align-items: center;
	justify-content: space-between;
	gap: 20px;
	flex-wrap: wrap;
	margin-bottom: 20px;
}
.back-link {
	display: inline-flex;
	align-items: center;
	gap: 8px;
	font-size: 13.5px;
	color: var(--eise-link);
	text-decoration: none;
}
.back-link:hover { color: #b7e4f2; }
.browse-hint {
	font-family: var(--eise-mono);
	font-size: 11.5px;
	letter-spacing: 0.04em;
	color: var(--eise-label);
}

.image-split {
	display: grid;
	grid-template-columns: minmax(0, 1.55fr) minmax(320px, 0.95fr);
	gap: 32px;
	align-items: start;
}
.image-column { position: relative; min-width: 0; }
.image-frame {
	position: relative;
	border-radius: 12px;
	overflow: hidden;
	background: #030d13;
	border: 1px solid rgba(255, 255, 255, 0.1);
}
/* Same construction as the design-system spinner, sized for a large frame and
   in a tone that reads against the near-black backdrop. */
.image-spinner {
	position: absolute;
	inset: 0;
	display: grid;
	place-items: center;
	pointer-events: none;
}
.spinner {
	width: 32px;
	height: 32px;
	border: 2px solid var(--eise-muted);
	border-top-color: transparent;
	border-radius: 50%;
	animation: spin 0.8s linear infinite;
}
@keyframes spin {
	to { transform: rotate(360deg); }
}

/* Dim, do not blank. A cold edge response takes ~1.3s, and replacing the whole
   page with "Loading…" for that long reads as slower than it is. */
.image-content.is-loading {
	opacity: 0.55;
	transition: opacity 0.12s ease-out;
}
.image-frame img {
	display: block;
	width: 100%;
	height: auto;
	opacity: 0;
	transition: opacity 0.2s ease-out;
	/* Tall images must not push the meta column off the first screen. */
	max-height: 78vh;
	object-fit: contain;
}
.image-frame img.loaded { opacity: 1; }

.neighbours {
	display: grid;
	grid-template-columns: 1fr 1fr;
	gap: 14px;
	margin-bottom: 14px;
}
.neighbour {
	display: flex;
	align-items: center;
	gap: 11px;
	padding: 9px;
	border-radius: 9px;
	border: 1px solid var(--eise-panel-line);
	background: rgba(255, 255, 255, 0.03);
	min-width: 0;
	text-decoration: none;
	color: inherit;
	transition: border-color 0.15s, background 0.15s;
}
.neighbour:hover {
	border-color: rgba(217, 169, 74, 0.35);
	background: rgba(255, 255, 255, 0.05);
}
.neighbour-right {
	flex-direction: row-reverse;
	text-align: right;
}
.neighbour svg { flex: 0 0 auto; color: var(--eise-label); }
.neighbour img {
	width: 42px;
	height: 42px;
	flex: 0 0 auto;
	border-radius: 6px;
	object-fit: cover;
	background: #030d13;
}
.neighbour-text { min-width: 0; }
.neighbour-dir {
	display: block;
	font-size: 10px;
	letter-spacing: 0.06em;
	text-transform: uppercase;
	color: var(--eise-label);
}
.neighbour-title {
	display: block;
	font-size: 13px;
	color: var(--eise-body);
	overflow: hidden;
	text-overflow: ellipsis;
	white-space: nowrap;
}
.neighbour-spacer { display: block; }

.meta-column {
	min-width: 0;
	display: flex;
	flex-direction: column;
	gap: 22px;
}
.meta-column h1 {
	margin: 0 0 8px;
	font-size: 28px;
	line-height: 1.2;
	font-weight: 600;
	letter-spacing: -0.02em;
	color: #ffffff;
	text-wrap: balance;
}
.byline {
	margin: 0 0 12px;
	font-size: 14.5px;
	color: var(--eise-muted-2);
}
.captured { color: var(--eise-label); }
.meta-column .opt-badge { margin-left: 0; }
.description {
	margin: 0;
	font-size: 14.5px;
	line-height: 1.7;
	color: var(--eise-body);
	white-space: pre-wrap;
	text-wrap: pretty;
}

.actions {
	display: flex;
	flex-wrap: wrap;
	gap: 10px;
}
.action-primary,
.action-secondary {
	display: inline-flex;
	align-items: center;
	gap: 8px;
	padding: 9px 16px;
	border-radius: 6px;
	font-size: 13.5px;
	text-decoration: none;
}
.action-primary {
	background: var(--eise-gilt);
	color: var(--eise-ink);
	font-weight: 500;
}
.action-primary:hover { background: var(--eise-gilt-lt); }
.action-primary .dims {
	font-family: var(--eise-mono);
	font-size: 11px;
	opacity: 0.72;
}
.action-secondary {
	border: 1px solid var(--eise-panel-border);
	color: var(--eise-on-dark);
}
.action-secondary:hover { background: rgba(255, 255, 255, 0.06); }

.spec-groups {
	display: grid;
	grid-template-columns: 1fr 1fr;
	gap: 22px;
}
.spec-group {
	min-width: 0;
	padding: 16px 18px;
	border-radius: 11px;
	background: rgba(17, 50, 63, 0.6);
	border: 1px solid var(--eise-panel-line);
}
.spec-group h2 {
	margin: 0 0 10px;
	font-size: 11px;
	font-weight: 500;
	letter-spacing: 0.08em;
	text-transform: uppercase;
	color: var(--eise-gilt);
}
.spec-group dl { margin: 0; }
.spec {
	display: flex;
	align-items: baseline;
	justify-content: space-between;
	gap: 14px;
	padding: 7px 0;
	border-bottom: 1px solid rgba(255, 255, 255, 0.06);
}
.spec:last-child { border-bottom: none; }
.spec dt {
	font-size: 12.5px;
	color: var(--eise-muted);
}
.spec dd {
	margin: 0;
	font-family: var(--eise-mono);
	font-size: 12.5px;
	color: var(--eise-bright);
	text-align: right;
}
.published {
	margin: 0;
	font-size: 12.5px;
	line-height: 1.6;
	color: var(--eise-label);
}

.gallery-cta {
	margin-top: 56px;
	padding-top: 26px;
	border-top: 1px solid rgba(255, 255, 255, 0.1);
	text-align: center;
}
.gallery-cta h3 {
	margin: 0 0 6px;
	font-size: 17px;
	font-weight: 600;
	color: #ffffff;
}
.gallery-cta p {
	margin: 0 0 16px;
	font-size: 14px;
	color: var(--eise-muted-2);
}
.gallery-cta-actions {
	display: flex;
	gap: 0.75rem;
	justify-content: center;
	flex-wrap: wrap;
}
.gallery-cta-actions .btn-primary { font-size: 15px; }

@media (max-width: 900px) {
	.image-split { grid-template-columns: 1fr; }
	.spec-groups { grid-template-columns: 1fr; }
}
@media (max-width: 560px) {
	.image-page { padding: 20px 16px 72px; }
	.neighbours { grid-template-columns: 1fr; }
	.meta-column h1 { font-size: 24px; }
}
</style>
