<template>
	<NuxtLink class="gallery-card" :to="imageHref" :title="cardTitle">
		<div class="gallery-card-frame">
			<img
			:src="item.thumb_url"
			:srcset="cardSrcset"
			:sizes="sizes"
			:width="item.width || null"
			:height="item.height || null"
			:alt="cardAlt"
			loading="lazy" decoding="async" />
		</div>
		<!-- A real heading per card: the grid is a list of 124 images and each
		     one now has a page, so an outline of h1 + one heading per image is
		     what a crawler should see. Also makes the grid navigable by heading
		     in a screen reader. Spans cannot carry a heading anyway: they are
		     phrasing content. The level is a prop because the top-picks row
		     sits under an h2 of its own, so its cards have to be h3. -->
		<div class="gallery-card-caption">
			<component :is="heading" class="card-title">{{ item.title || 'Untitled' }}</component>
			<span class="card-by">{{ item.name }}</span>
			<span v-if="badge" class="card-provenance">
				<span class="opt-badge" :class="{ gilt: badge.strong }">{{ badge.label }}</span>
			</span>
		</div>
	</NuxtLink>
</template>

<script setup>
import { computed } from 'vue';
import { PIPELINE } from '@/utils/eiseMetadata.js';

const props = defineProps({
	item: { type: Object, required: true },
	// 'h2' in the main grid, 'h3' inside the top-picks section.
	heading: { type: String, default: 'h2' },
	sizes: { type: String, default: '(max-width: 600px) calc(100vw - 32px), 260px' },
});

// Rows published before the client reported provenance were backfilled from
// analytics event timing, which can only ever reach 'stacked' or
// 'postprocessed' and never knows whether sliders were touched. 'unknown' is
// most of the picker uploads, where there is nothing to show at all.
// All three name Eise explicitly rather than leaving the reader to infer it
// from the page: the pill sits under someone's photo, so it has to read as a
// claim about where the work was done. The wrapper gives it a full row of its
// own, so the longest of them still fits the narrowest card. Only the claims
// worth making are here: 'imported' and 'unknown' say the image was not made
// here, which is not a label to hang on someone's photo.
const PIPELINE_BADGE = {
	[PIPELINE.STACKED_POST]: { label: 'stacked & processed in Eise', strong: true },
	[PIPELINE.STACKED]: { label: 'stacked in Eise', strong: true },
	[PIPELINE.POST]: { label: 'processed in Eise', strong: false },
};

const badge = computed(() => PIPELINE_BADGE[props.item?.pipeline] || null);

// Every row has a slug, including the 181 the backfill filled in, so this is
// the normal path. The id is a working fallback rather than a dead card: the
// API resolves a bare id the same way it resolves a slug's hex tail.
const imageHref = computed(() => `/gallery/${props.item.slug || props.item.id}/`);

const cardTitle = computed(() => {
	const item = props.item;
	const base = item.title ? `${item.title} by ${item.name}` : `by ${item.name}`;
	return badge.value ? `${base} — ${badge.value.label}` : base;
});

const cardAlt = computed(() => {
	// This used to claim "stacked with Eise.app" for every image. The pipeline
	// column now contradicts that for the ones that were only post-processed
	// here or merely uploaded, and alt text that describes the picture wrongly
	// is worse than alt text that describes it plainly.
	const item = props.item;
	const subject = `${item.title || 'Planetary stack'} by ${item.name}`;
	if (item.pipeline === PIPELINE.STACKED_POST) return `${subject}, stacked and post-processed with Eise.app`;
	if (item.pipeline === PIPELINE.STACKED) return `${subject}, stacked with Eise.app`;
	if (item.pipeline === PIPELINE.POST) return `${subject}, post-processed with Eise.app`;
	return subject;
});

// PublishModal caps the thumb at 400px on its longest edge and never upscales
// (see makeThumb), so the thumb's real width is derivable from the full image's
// dimensions rather than assumed to be 400.
const THUMB_MAX_EDGE = 400;
// Above this the original stays out of the grid's candidate list. Cards render
// at roughly 210-300px, so a 2x display asks for ~500-600px, which the 400px
// thumb cannot serve — the browser would then take the original, and 17 of the
// 82 approved stacks are over 1600px wide (up to 5088px / 7.4 MB). Those still
// reach Google through the JSON-LD contentUrl and the image page, just not as a
// thumbnail-grid download. Measured in gallery-api/scripts/gallery-image-dims.mjs.
const MAX_SRCSET_WIDTH = 1600;

const cardSrcset = computed(() => {
	const item = props.item;
	if (!item.width || !item.height) return undefined;
	const scale = Math.min(1, THUMB_MAX_EDGE / Math.max(item.width, item.height));
	const tw = Math.max(1, Math.round(item.width * scale));
	// Original no bigger than the thumb, or too heavy to offer: in both cases
	// the thumb alone is correct.
	if (item.width <= tw) return undefined;
	if (item.width > MAX_SRCSET_WIDTH) return undefined;
	return `${item.thumb_url} ${tw}w, ${item.image_url} ${item.width}w`;
});
</script>

<style scoped>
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
</style>
