<template>
	<div class="page-layout gallery-page">
		<div class="gallery-content">
			<div class="gallery-head">
				<h1>Eise Gallery</h1>
				<!-- Tijmen's own words, verbatim and first person, which is the
				     point: the gallery is curated by one person and says so.
				     Do not "tidy" this into site voice. -->
				<p class="gallery-lede">I want to highlight both great stacks, but also stacks of beginners or of lesser quality. Supporting growth of beginners, but also showing what Eise is capable of with good data. To add your own <NuxtLink to="/">stack an image</NuxtLink> and hit Publish, or <button type="button" class="link-btn" @click="triggerUpload">upload an Eise stack</button> you already saved. I do curate all submissions.</p>
			</div>

			<input ref="uploadInput" type="file" accept="image/png,image/jpeg,image/webp" hidden @change="handleFileSelect" />

			<div v-if="uploadError" class="gallery-msg error">{{ uploadError }}</div>

			<!-- Page one only. The API only sends picks with the first page, so
			     this empties itself on the rest without a page check here. -->
			<section v-if="topPicks.length" class="top-picks" aria-labelledby="top-picks-heading">
				<div class="section-head">
					<h2 id="top-picks-heading">Top picks</h2>
				</div>
				<div class="gallery-grid">
					<GalleryCard v-for="item in topPicks" :key="item.id" :item="item" heading="h3" />
				</div>
			</section>

			<div v-if="loading" class="gallery-msg">Loading gallery…</div>
			<div v-else-if="error" class="gallery-msg error">{{ error }}</div>
			<!-- An empty page two is a different situation from an empty gallery,
			     and saying "be the first" to someone looking at page 4 of 3 is
			     nonsense. -->
			<div v-else-if="items.length === 0 && page > 1" class="gallery-msg">
				<p>Nothing on page {{ page }}.</p>
				<p><NuxtLink :to="pageHref(1)">Back to the first page</NuxtLink></p>
			</div>
			<div v-else-if="items.length === 0 && topPicks.length === 0" class="gallery-msg">
				No published stacks yet — the gallery just launched on 16 August 2026. Be the first.
			</div>

			<section v-else :class="{ 'all-stacks': topPicks.length }" :aria-labelledby="topPicks.length ? 'all-stacks-heading' : undefined">
				<!-- Only worth a heading once something sits above it; on a page
				     with no picks the grid is the page and needs no label. -->
				<div v-if="topPicks.length" class="section-head">
					<h2 id="all-stacks-heading">All stacks</h2>
				</div>
				<div class="gallery-grid">
					<GalleryCard v-for="item in items" :key="item.id" :item="item" />
				</div>
			</section>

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
import GalleryCard from '@/components/GalleryCard.vue';
import { readImageMetadata } from '@/utils/pngMetadata.js';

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
// `top_picks` only comes back with the first page, so every later page lands
// here with an empty row and renders none.
//
// The grid drops picks here rather than the API dropping them from `items`,
// because the API and this page deploy separately: a response the old bundle
// cannot read makes cards vanish from it entirely. Every row carries
// `top_pick`, so the filter works on page four as well as page one.
// hasMore is read before the filter, since it counts the server's window and
// not what survives it.
async function fetchPage(n) {
	const offset = (n - 1) * PAGE_SIZE;
	const body = await $fetch(`${API_BASE}/submissions?limit=${PAGE_SIZE + 1}&offset=${offset}`);
	const rows = body?.items || [];
	return {
		items: rows.slice(0, PAGE_SIZE).filter(item => !item.top_pick),
		hasMore: rows.length > PAGE_SIZE,
		topPicks: body?.top_picks || [],
	};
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
const topPicks = ref(prerendered.value?.topPicks || []);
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
	topPicks.value = fresh?.topPicks || [];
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

function closeUploadModal() {
	uploadCanvas.value = null;
	uploadMetadata.value = null;
}

function onPublished() {
	// Full replace rather than mergePreservingOrder: the user just published, so
	// surfacing their stack at the top is worth the reflow.
	fetchPage(page.value).then(fresh => {
		items.value = fresh.items;
		topPicks.value = fresh.topPicks;
		hasMore.value = fresh.hasMore;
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
		// Not merged: the picks are a short, deliberately ordered row, so the
		// CLS argument behind mergePreservingOrder does not apply and the
		// admin's order is the one worth showing.
		topPicks.value = fresh.topPicks;
		hasMore.value = fresh.hasMore;
	} catch (e) {
		if (items.value.length === 0) error.value = e.message;
	} finally {
		loading.value = false;
	}
});


// Page one is the bare /gallery/, every other page carries ?page=N.
function pageHref(n) {
	return n <= 1 ? { path: '/gallery/' } : { path: '/gallery/', query: { page: String(n) } };
}

// Built from the prerendered snapshot (not the reactive `items`) so the JSON-LD
// is baked into the static HTML and does not churn after the client refresh.
const galleryLd = {
	'@context': 'https://schema.org',
	'@type': 'ImageGallery',
	name: 'Eise Gallery',
	url: 'https://eise.app/gallery/',
	description: 'Community-published planetary stacks made with Eise.app.',
	associatedMedia: [...(prerendered.value?.topPicks || []), ...(prerendered.value?.items || [])].map(item => ({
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
/* The picks row and the archive below it read as two lists, so each gets a
   label and the break between them gets a rule. The first grid under a head
   loses the head's own top margin, hence the reduced margin-top here. */
.section-head {
	margin-top: 40px;
}
.section-head h2 {
	margin: 0;
	font-size: 19px;
	font-weight: 600;
	letter-spacing: -0.015em;
	color: #ffffff;
}
.section-head + .gallery-grid {
	margin-top: 18px;
}
/* Only present when a picks row sits above it, so the rule never draws under
   the lede on a gallery with no picks. */
.all-stacks {
	margin-top: 44px;
	padding-top: 8px;
	border-top: 1px solid rgba(255, 255, 255, 0.1);
}
.all-stacks .section-head {
	margin-top: 22px;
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
