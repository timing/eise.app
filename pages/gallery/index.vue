<template>
	<div class="page-layout gallery-page">
		<div class="gallery-content">
			<div class="gallery-head">
				<h1>Eise Gallery</h1>
				<p class="gallery-lede">Stacks published by the community, made with Eise.app. Want yours here? <NuxtLink to="/">Stack an image</NuxtLink> and hit Publish, or <button type="button" class="link-btn" @click="triggerUpload">upload an Eise stack</button> you've already saved.</p>
			</div>

			<input ref="uploadInput" type="file" accept="image/png,image/jpeg,image/webp" hidden @change="handleFileSelect" />

			<div v-if="uploadError" class="gallery-msg error">{{ uploadError }}</div>

			<div v-if="loading" class="gallery-msg">Loading gallery…</div>
			<div v-else-if="error" class="gallery-msg error">{{ error }}</div>
			<!-- An empty page two is a different situation from an empty gallery,
			     and saying "be the first" to someone looking at page 4 of 3 is
			     nonsense. -->
			<div v-else-if="items.length === 0 && page > 1" class="gallery-msg">
				<p>Nothing on page {{ page }}.</p>
				<p><NuxtLink :to="pageHref(1)">Back to the first page</NuxtLink></p>
			</div>
			<div v-else-if="items.length === 0" class="gallery-msg">
				No published stacks yet — the gallery just launched on 16 August 2026. Be the first.
			</div>

			<div v-else class="gallery-grid">
				<NuxtLink v-for="item in items" :key="item.id" class="gallery-card" :to="imageHref(item)" :title="cardTitle(item)">
					<div class="gallery-card-frame">
						<img
						:src="item.thumb_url"
						:srcset="cardSrcset(item)"
						sizes="(max-width: 600px) calc(100vw - 32px), 260px"
						:width="item.width || null"
						:height="item.height || null"
						:alt="cardAlt(item)"
						loading="lazy" decoding="async" />
					</div>
					<!-- A real heading per card: the grid is a list of 124 images and
					     each one now has a page, so an outline of h1 + one h2 per
					     image is what a crawler should see. Also makes the grid
					     navigable by heading in a screen reader. Spans cannot carry
					     a heading anyway: they are phrasing content. -->
					<div class="gallery-card-caption">
						<h2 class="card-title">{{ item.title || 'Untitled' }}</h2>
						<span class="card-by">{{ item.name }}</span>
						<span v-if="pipelineBadge(item)" class="card-provenance">
							<span class="opt-badge" :class="{ gilt: pipelineBadge(item).strong }">{{ pipelineBadge(item).label }}</span>
						</span>
					</div>
				</NuxtLink>
			</div>

			<!-- Real links, not buttons: each page is a URL that can be shared,
			     bookmarked and crawled. ?page=1 is never linked, so page one keeps
			     a single address. -->
			<nav v-if="items.length && (page > 1 || hasMore)" class="pager" aria-label="Gallery pages">
				<NuxtLink v-if="page > 1" :to="pageHref(page - 1)" class="pager-link" rel="prev">
					<svg width="15" height="15" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M15 5l-7 7 7 7" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" /></svg>
					Newer
				</NuxtLink>
				<span v-else class="pager-spacer" />
				<span class="pager-position">Page {{ page }}</span>
				<NuxtLink v-if="hasMore" :to="pageHref(page + 1)" class="pager-link" rel="next">
					Older
					<svg width="15" height="15" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M9 5l7 7-7 7" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" /></svg>
				</NuxtLink>
				<span v-else class="pager-spacer" />
			</nav>

			<div class="gallery-cta">
				<h3>Show off your work</h3>
				<p>Publish a stack straight from Eise, or upload an Eise stack you've already saved.</p>
				<div class="gallery-cta-actions">
					<NuxtLink to="/" class="btn-primary">Stack an image</NuxtLink>
					<button type="button" class="btn-primary" @click="triggerUpload">Upload an Eise stack</button>
				</div>
			</div>
		</div>

		<PublishModal
			v-if="uploadCanvas"
			:canvas="uploadCanvas"
			:metadata="uploadMetadata"
			@close="closeUploadModal"
			@published="onPublished"
		/>

	</div>
</template>

<script setup>
import { computed, ref, watch, onMounted } from 'vue';
import { useRoute } from 'vue-router';
import PublishModal from '@/components/PublishModal.vue';
import { readImageMetadata } from '@/utils/pngMetadata.js';
import { PIPELINE } from '@/utils/eiseMetadata.js';

const API_BASE = 'https://gallery.eise.app';

// Fetched during `nuxt generate` so the static HTML ships real cards (titles,
// names, thumbnails) instead of a "Loading…" placeholder. Crawlers that do not
// execute JS still see the gallery. Wrapped in try/catch: a gallery-api hiccup
// must never fail the whole site build, it just falls back to the client fetch.
// One page of cards. 124 approved images is already more than anyone scrolls
// through, and every thumbnail is a request.
const PAGE_SIZE = 60;

const route = useRoute();
// ?page=1 is the same list as ?page= absent, so it is normalised away rather
// than becoming a second URL for one page of results.
const page = computed(() => Math.max(1, Math.floor(Number(route.query.page)) || 1));

// One past the page is fetched and never rendered: it is how the pager knows
// whether an Older button belongs on screen, without the API having to count
// the whole table on an endpoint that already cold-starts at over a second.
async function fetchPage(n) {
	const offset = (n - 1) * PAGE_SIZE;
	const body = await $fetch(`${API_BASE}/submissions?limit=${PAGE_SIZE + 1}&offset=${offset}`);
	const rows = body?.items || [];
	return { items: rows.slice(0, PAGE_SIZE), hasMore: rows.length > PAGE_SIZE };
}

const { data: prerendered } = await useAsyncData('gallery-submissions', async () => {
	try {
		return await fetchPage(page.value);
	} catch {
		// null, not an empty page: the difference decides whether the client
		// shows "Loading…" and retries, or accepts that this page has no cards.
		return null;
	}
}, { watch: [page] });

const items = ref(prerendered.value?.items || []);
const hasMore = ref(!!prerendered.value?.hasMore);
// Only when the build-time fetch failed outright. An empty page 4 of 3 is a
// finished answer, not a page still loading.
const loading = ref(prerendered.value === null);
const error = ref('');

// Only this page's slice ever lives in `items`, so a page change replaces it
// wholesale rather than merging. The merge below is for the refresh of a page
// already on screen, where preserving card order matters.
watch(prerendered, fresh => {
	items.value = fresh?.items || [];
	hasMore.value = !!fresh?.hasMore;
	loading.value = fresh === null;
});

const uploadInput = ref(null);
const uploadCanvas = ref(null);
const uploadMetadata = ref(null);
const uploadError = ref('');

function triggerUpload() {
	uploadError.value = '';
	uploadInput.value?.click();
}

async function handleFileSelect(event) {
	const file = event.target.files?.[0];
	event.target.value = '';
	if (!file) return;
	uploadError.value = '';
	try {
		// Read before drawing: fileToCanvas rasterises through a 2D context,
		// which keeps the pixels and discards every text and EXIF chunk. An
		// Eise export uploaded this way used to arrive indistinguishable from
		// a screenshot; now its own provenance rides along to the gallery row.
		uploadMetadata.value = await readImageMetadata(new Uint8Array(await file.arrayBuffer()));
		uploadCanvas.value = await fileToCanvas(file);
	} catch (e) {
		uploadError.value = e.message || 'Could not read that image.';
	}
}

async function fileToCanvas(file) {
	const url = URL.createObjectURL(file);
	try {
		const img = new Image();
		img.src = url;
		await img.decode();
		const w = img.naturalWidth;
		const h = img.naturalHeight;
		if (!w || !h) throw new Error('Image has zero dimensions.');
		const canvas = document.createElement('canvas');
		canvas.width = w;
		canvas.height = h;
		canvas.getContext('2d').drawImage(img, 0, 0);
		return canvas;
	} finally {
		URL.revokeObjectURL(url);
	}
}

// Rows published before the client reported provenance were backfilled from
// analytics event timing, which can only ever reach 'stacked' or
// 'postprocessed' and never knows whether sliders were touched. 'unknown' is
// most of the picker uploads, where there is nothing to show at all.
// Short form for the grid, where there is room for two words at most. Only the
// claims worth making: 'imported' and 'unknown' say the image was not made
// here, which is not a label to hang on someone's photo.
const PIPELINE_BADGE = {
	[PIPELINE.STACKED_POST]: { label: 'stacked + processed', strong: true },
	[PIPELINE.STACKED]: { label: 'stacked in Eise', strong: true },
	[PIPELINE.POST]: { label: 'processed in Eise', strong: false },
};

function pipelineBadge(item) {
	return PIPELINE_BADGE[item?.pipeline] || null;
}




function closeUploadModal() {
	uploadCanvas.value = null;
	uploadMetadata.value = null;
}

function onPublished() {
	// Full replace rather than mergePreservingOrder: the user just published, so
	// surfacing their stack at the top is worth the reflow.
	fetch(`${API_BASE}/submissions`).then(r => r.ok && r.json()).then(body => {
		if (body?.items) items.value = body.items;
	}).catch(() => {});
}

// Merge fresh data into the prerendered snapshot without moving cards that are
// already on screen: keep the snapshot's order for items that still exist, and
// append anything published since the last deploy at the end. The API is
// newest-first, so splicing new items in at the top instead slides all 24
// painted cards one grid slot and measures ~0.45 CLS. The ordering corrects
// itself on the next deploy, and crawlers always get the correctly ordered
// prerendered HTML, so this only affects an already-open tab.
function mergePreservingOrder(current, fresh) {
	const byId = new Map(fresh.map(item => [item.id, item]));
	const kept = [];
	for (const item of current) {
		const updated = byId.get(item.id);
		if (!updated) continue; // withdrawn since the snapshot was built
		kept.push(updated);
		byId.delete(item.id);
	}
	return [...kept, ...byId.values()];
}

// The prerendered list is a snapshot from the last deploy, so refresh it to
// pick up submissions published since then. Only surface an error if we have
// nothing to show, otherwise the snapshot stays on screen.
onMounted(async () => {
	try {
		const fresh = await fetchPage(page.value);
		items.value = mergePreservingOrder(items.value, fresh.items);
		hasMore.value = fresh.hasMore;
	} catch (e) {
		if (items.value.length === 0) error.value = e.message;
	} finally {
		loading.value = false;
	}
});


// Every row has a slug, including the 181 the backfill filled in, so this is
// the normal path. The id is a working fallback rather than a dead card: the
// API resolves a bare id the same way it resolves a slug's hex tail.
// Page one is the bare /gallery/, every other page carries ?page=N.
function pageHref(n) {
	return n <= 1 ? { path: '/gallery/' } : { path: '/gallery/', query: { page: String(n) } };
}

function imageHref(item) {
	return `/gallery/${item.slug || item.id}/`;
}

function cardTitle(item) {
	const base = item.title ? `${item.title} by ${item.name}` : `by ${item.name}`;
	const badge = pipelineBadge(item);
	return badge ? `${base} — ${badge.label}` : base;
}

function cardAlt(item) {
	// This used to claim "stacked with Eise.app" for every image. The pipeline
	// column now contradicts that for the ones that were only post-processed
	// here or merely uploaded, and alt text that describes the picture wrongly
	// is worse than alt text that describes it plainly.
	const subject = `${item.title || 'Planetary stack'} by ${item.name}`;
	if (item.pipeline === PIPELINE.STACKED_POST) return `${subject}, stacked and post-processed with Eise.app`;
	if (item.pipeline === PIPELINE.STACKED) return `${subject}, stacked with Eise.app`;
	if (item.pipeline === PIPELINE.POST) return `${subject}, post-processed with Eise.app`;
	return subject;
}

// PublishModal caps the thumb at 400px on its longest edge and never upscales
// (see makeThumb), so the thumb's real width is derivable from the full image's
// dimensions rather than assumed to be 400.
const THUMB_MAX_EDGE = 400;
function thumbWidth(item) {
	if (!item.width || !item.height) return null;
	const scale = Math.min(1, THUMB_MAX_EDGE / Math.max(item.width, item.height));
	return Math.max(1, Math.round(item.width * scale));
}

// Above this the original stays out of the grid's candidate list. Cards render
// at roughly 210-300px, so a 2x display asks for ~500-600px, which the 400px
// thumb cannot serve — the browser would then take the original, and 17 of the
// 82 approved stacks are over 1600px wide (up to 5088px / 7.4 MB). Those still
// reach Google through the JSON-LD contentUrl and the image page, just not as a
// thumbnail-grid download. Measured in gallery-api/scripts/gallery-image-dims.mjs.
const MAX_SRCSET_WIDTH = 1600;

function cardSrcset(item) {
	const tw = thumbWidth(item);
	// No dimensions (pre-backfill row), original no bigger than the thumb, or
	// too heavy to offer: in all three cases the thumb alone is correct.
	if (!tw || !item.width) return undefined;
	if (item.width <= tw) return undefined;
	if (item.width > MAX_SRCSET_WIDTH) return undefined;
	return `${item.thumb_url} ${tw}w, ${item.image_url} ${item.width}w`;
}

// Built from the prerendered snapshot (not the reactive `items`) so the JSON-LD
// is baked into the static HTML and does not churn after the client refresh.
const galleryLd = {
	'@context': 'https://schema.org',
	'@type': 'ImageGallery',
	name: 'Eise Gallery',
	url: 'https://eise.app/gallery/',
	description: 'Community-published planetary stacks made with Eise.app.',
	associatedMedia: (prerendered.value?.items || []).map(item => ({
		'@type': 'ImageObject',
		name: item.title || `Planetary stack by ${item.name}`,
		...(item.description ? { description: item.description } : {}),
		contentUrl: item.image_url,
		thumbnailUrl: item.thumb_url,
		// Each image has its own page now, so point at it rather than leaving
		// the photo's only address a raw file on the CDN.
		...(item.slug ? { url: `https://eise.app/gallery/${item.slug}/` } : {}),
		// Google Images uses dimensions to judge whether an image clears its
		// quality bar, so state them rather than making it fetch to find out.
		...(item.width && item.height ? { width: item.width, height: item.height } : {}),
		creditText: item.name,
		creator: { '@type': 'Person', name: item.name },
		...(item.captured_at ? { dateCreated: item.captured_at } : {}),
	})),
};

useHead(() => {
	const base = 'https://eise.app/gallery/';
	const url = page.value > 1 ? `${base}?page=${page.value}` : base;
	return {
		// Distinct per page, so page two is not a duplicate title competing with
		// page one in search results.
		title: page.value > 1 ? `Gallery, page ${page.value} — Eise.app` : 'Gallery — Eise.app',
		meta: [
			{ name: 'description', content: 'Community-published planetary stacks of Jupiter, Saturn, Mars and the Moon, made in the browser with Eise.app.' },
			// A page past the end holds nothing worth indexing, and ?page= is
			// guessable, so say so rather than letting an empty result into the
			// index. Pages that do have cards keep the sitewide index, follow.
			//
			// sitemap: include — scripts/generate-sitemap.mjs matches "noindex"
			// anywhere in a page's source, so without this marker the conditional
			// below would take /gallery/ out of the sitemap entirely.
			...(page.value > 1 && items.value.length === 0
				? [{ name: 'robots', content: 'noindex, follow' }] : []),
		],
		// Self-referential, not pointing page two back at page one: Google's
		// guidance is that a paginated page is its own page, and collapsing them
		// would hide 64 images from the index. Deliberately not noindex either,
		// for the same reason.
		link: [
			{ rel: 'canonical', href: url },
			...(page.value > 1 ? [{ rel: 'prev', href: page.value === 2 ? base : `${base}?page=${page.value - 1}` }] : []),
			...(hasMore.value ? [{ rel: 'next', href: `${base}?page=${page.value + 1}` }] : []),
		],
		script: [
			{ type: 'application/ld+json', innerHTML: JSON.stringify(galleryLd) },
		],
	};
});
</script>

<style scoped>
.gallery-page {
	max-width: 1400px;
	margin: 0 auto;
	padding: 48px 28px 96px;
	box-sizing: border-box;
}
/* Deliberately not `.content`: that global class forces `color: inherit` on
   links, which would kill the lede link colour below. */
.gallery-content {
	flex: 1;
	width: 100%;
	min-width: 0;
	line-height: 1.65;
}
.gallery-head {
	padding-bottom: 22px;
	border-bottom: 1px solid rgba(255, 255, 255, 0.1);
}
.gallery-head h1 {
	margin: 0 0 10px;
	font-size: 32px;
	line-height: 1.15;
	font-weight: 600;
	letter-spacing: -0.025em;
	color: #ffffff;
}
.gallery-lede {
	margin: 0;
	max-width: 62ch;
	font-size: 15px;
	line-height: 1.65;
	color: #b7ccd2;
	text-wrap: pretty;
}
.gallery-lede :deep(a),
.link-btn {
	color: #8fcfe0;
	text-decoration: none;
	border-bottom: 1px solid rgba(143, 207, 224, 0.35);
}
.gallery-lede :deep(a:hover),
.link-btn:hover {
	background: none;
	color: #b7e4f2;
	border-bottom-color: rgba(183, 228, 242, 0.6);
}
.link-btn {
	background: none;
	border: none;
	border-bottom: 1px solid rgba(143, 207, 224, 0.35);
	border-radius: 0;
	padding: 0;
	cursor: pointer;
	font: inherit;
}
.gallery-msg {
	text-align: center;
	padding: 3rem 1rem;
	color: var(--eise-muted);
}
.gallery-msg.error {
	color: #e58a8a;
}
/* Design uses minmax(280px); we go one step denser so every viewport fits one
   extra column (5 at the 1400px cap, 4 around 1000px, 3 around 800px). */
.gallery-grid {
	display: grid;
	grid-template-columns: repeat(auto-fill, minmax(210px, 1fr));
	gap: 22px;
	margin-top: 32px;
}
@media (max-width: 600px) {
	.gallery-page { padding: 28px 16px 64px; }
	.gallery-grid {
		grid-template-columns: repeat(auto-fill, minmax(140px, 1fr));
		gap: 14px;
	}
}
.gallery-card {
	background: none;
	border: none;
	border-radius: 0;
	padding: 0;
	margin: 0;
	cursor: pointer;
	display: flex;
	flex-direction: column;
	gap: 11px;
	min-width: 0;
	text-align: left;
	transition: transform 0.15s;
	text-decoration: none;
	color: inherit;
}
.gallery-card:hover {
	background: none;
	transform: translateY(-2px);
}
.gallery-card-frame {
	position: relative;
	width: 100%;
	aspect-ratio: 1 / 1;
	border-radius: 10px;
	overflow: hidden;
	background: #030d13;
	border: 1px solid rgba(255, 255, 255, 0.1);
	display: block;
	transition: border-color 0.15s;
}
.gallery-card:hover .gallery-card-frame {
	border-color: rgba(217, 169, 74, 0.55);
}
.gallery-card img {
	width: 100%;
	height: 100%;
	object-fit: contain;
	display: block;
}
.gallery-card-caption {
	display: flex;
	flex-wrap: wrap;
	align-items: baseline;
	justify-content: space-between;
	gap: 2px 12px;
	min-width: 0;
}
.card-title {
	margin: 0;
	flex: 0 1 auto;
	min-width: 0;
	font-size: 14px;
	font-weight: 500;
	color: #f1f7f8;
	white-space: nowrap;
	overflow: hidden;
	text-overflow: ellipsis;
}
/* Its own full-width row under the title and author, so the pill never
   competes with the title's ellipsis or push the author onto a line of its
   own. The wrapper takes the row; the pill inside still hugs its text. */
.card-provenance {
	flex: 0 0 100%;
	margin-top: 1px;
}
.card-provenance .opt-badge {
	margin-left: 0;
}
/* Never shrinks, so a long author name wraps to its own line (pushed right by
   margin-left: auto) instead of being ellipsised down to a single letter. */
.card-by {
	flex: 0 0 auto;
	max-width: 100%;
	margin-left: auto;
	font-size: 12px;
	color: var(--eise-muted);
	text-align: right;
	white-space: nowrap;
	overflow: hidden;
	text-overflow: ellipsis;
}
.pager {
	display: flex;
	align-items: center;
	justify-content: space-between;
	gap: 16px;
	margin-top: 36px;
	padding-top: 22px;
	border-top: 1px solid rgba(255, 255, 255, 0.1);
}
.pager-link {
	display: inline-flex;
	align-items: center;
	gap: 8px;
	padding: 9px 16px;
	border-radius: 6px;
	border: 1px solid var(--eise-panel-border);
	color: var(--eise-on-dark);
	font-size: 13.5px;
	text-decoration: none;
}
.pager-link:hover {
	background: rgba(255, 255, 255, 0.06);
	border-color: rgba(217, 169, 74, 0.35);
	color: var(--eise-gilt-lt);
}
.pager-position {
	font-family: var(--eise-mono);
	font-size: 12px;
	letter-spacing: 0.04em;
	color: var(--eise-label);
}
/* Holds the row's three-up balance when only one direction exists. */
.pager-spacer { display: block; width: 1px; }

.gallery-cta {
	margin-top: 64px;
	padding: 32px 1rem 0;
	text-align: center;
	border-top: 1px solid rgba(255, 255, 255, 0.1);
}
.gallery-cta h3 {
	margin: 0 0 0.5rem 0;
	font-size: 19px;
	font-weight: 600;
	letter-spacing: -0.015em;
	color: #ffffff;
}
.gallery-cta p {
	margin: 0 0 1.25rem 0;
	font-size: 15px;
	color: #b7ccd2;
}
.gallery-cta-actions {
	display: flex;
	gap: 0.75rem;
	justify-content: center;
	flex-wrap: wrap;
}
.gallery-cta-actions .btn-primary {
	font-size: 15px;
}
</style>
