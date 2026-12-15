<template>
<!-- The batch route through Eise, in the same before/after language as the
     hero comparison on the home page: three steps, two arrows, real output.
     Every frame here comes from one evening on Jupiter, stacked, processed and
     encoded by the app itself, so the dim first pile is what a stack really
     looks like before the post processor touches it. The assets are cropped to
     the planet by scripts/make-animation-assets.mjs; the capture's own framing
     left so much sky that a 150px card read as a black square. -->
<div class="anim-pipeline">
	<div class="comparison-images pipeline-row">
		<figure class="comparison-figure pipeline-step">
			<span class="step-media">
				<span class="frame-pile">
					<img class="pile-back-2" src="/jupiter-anim-stack-3.webp" alt="" width="300" height="300" loading="lazy" decoding="async" />
					<img class="pile-back-1" src="/jupiter-anim-stack-2.webp" alt="" width="300" height="300" loading="lazy" decoding="async" />
					<img class="pile-front" src="/jupiter-anim-stack-1.webp" alt="A pile of nine Jupiter stacks straight out of stacking, still dim and flat" width="300" height="300" loading="lazy" decoding="async" />
				</span>
			</span>
			<figcaption>Multiple stacks</figcaption>
		</figure>
		<span class="arrow" aria-hidden="true">
			<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12h13m0 0-5-5m5 5-5 5" /></svg>
		</span>
		<figure class="comparison-figure pipeline-step">
			<span class="step-media">
				<span class="frame-pile">
					<img class="pile-back-2" src="/jupiter-anim-processed-3.webp" alt="" width="300" height="300" loading="lazy" decoding="async" />
					<img class="pile-back-1" src="/jupiter-anim-processed-2.webp" alt="" width="300" height="300" loading="lazy" decoding="async" />
					<img class="pile-front" src="/jupiter-anim-processed-1.webp" alt="The same nine Jupiter stacks after the post processor, sharpened and colour corrected as one set" width="300" height="300" loading="lazy" decoding="async" />
				</span>
			</span>
			<figcaption>Processed in one go</figcaption>
		</figure>
		<span class="arrow" aria-hidden="true">
			<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12h13m0 0-5-5m5 5-5 5" /></svg>
		</span>
		<figure class="comparison-figure pipeline-step pipeline-result is-result">
			<!-- Muted and inline, so it plays on iOS without asking and without
			     sound. 13 KB, which is cheaper than a second still would be. -->
			<span class="step-media">
				<video class="pipeline-video" src="/jupiter-anim-rotation.mp4" autoplay loop muted playsinline preload="auto"
					aria-label="Jupiter rotating, exported from Eise.app as an MP4 animation"></video>
			</span>
			<figcaption>Rotation video</figcaption>
	</figure>
	</div>
</div>
</template>

<style scoped>
/* This exists only to be measured. Sizes below key off the width of the COLUMN
   the run sits in, not the window: the home page's column shares its width
   with the settings panel (at a 900px window it is 472px), while the help
   page's is 762px at that same window. Window-based rules therefore got one of
   the two pages wrong at every width. A container cannot query itself, hence
   the extra element. */
.anim-pipeline {
	container-type: inline-size;
}

/* One number drives the run: --card is the width of a single frame, and every
   offset and reserve below is a fraction of it, so the cards and the fan
   behind them scale together.

   The middle term is the row's own arithmetic solved for the card: two piles
   at 1.5 cards each, the video at 1.4, four gaps of 0.09, and the only fixed
   cost left, the two 22px arrows. So the frames grow and shrink with the
   space available, and the row stays one row at every width. The clamp is the
   floor and the ceiling: never smaller than 60px, never larger than 120px. */
.pipeline-row {
	--card: clamp(60px, calc((100cqi - 44px) / 4.76), 120px);
	gap: calc(var(--card) * 0.09);
	/* Steps stretch to one height and each centres its own picture in it, so
	   the row balances on its middle while the captions stay on one line. */
	align-items: stretch;
}
/* The card, plus the strip the cards behind it fan into. */
.pipeline-row .pipeline-step {
	flex: 0 0 auto;
	min-width: 0;
	width: calc(var(--card) * 1.5);
}
/* The payoff is the video, so it is wider than the stills that feed it, up to
   the size of the hero comparison at the top of the home page (150px). The
   frames keep their own ceiling: this caps the video alone. */
.pipeline-row .pipeline-result {
	width: min(calc(var(--card) * 1.4), 150px);
}
/* Grid rather than flex: the pile and the video are sized from --card, and a
   flex row would ask them how wide they want to be instead. */
.step-media {
	flex: 1 1 auto;
	display: grid;
	align-items: center;
	width: 100%;
}
/* The middle of the cards, which is where an arrow between two things belongs;
   the bottom of a step is where its caption is. */
.pipeline-row .arrow {
	align-self: center;
	margin-bottom: 28px;
}

/* A pile rather than a single frame: the point of this step is that there are
   many stacks, not one. The two behind are decoration, so they carry no alt
   text; the front one describes the step.

   The offsets are a quarter and a half of a card, which looks excessive until
   you work out what a card behind actually shows: only the strip of itself
   that clears the card in front. The planet is round and centred, so a narrow
   strip is all sky and a sliver of limb, and the pile reads as one planet on a
   thick black edge. That is also why the stills are cropped tighter than the
   video. */
.frame-pile {
	position: relative;
	display: block;
	/* The pile fills its step either way: making the frames smaller widens the
	   fan rather than leaving a gap, so the three still span the same width.
	   A frame is 58% of that, and the last card's offset is the remaining 42%,
	   which is what lands its right edge flush with the box. */
	width: 100%;
	margin: 0 0 calc(var(--card) * 0.133);
	/* Nudged up off dead centre: the fan hangs down and to the right, so a pile
	   centred by its box reads as lower than the single card beside it. */
	transform: translateY(-9%);
}
.frame-pile img {
	display: block;
	width: 58%;
	height: auto;
	border-radius: 8px;
	box-shadow: 0 4px 12px rgba(0, 0, 0, 0.3);
}
.frame-pile .pile-back-1,
.frame-pile .pile-back-2 {
	position: absolute;
	width: 58%;
	top: 7.5%;
	left: 21%;
}
.frame-pile .pile-back-2 {
	top: 15%;
	left: 42%;
}
.frame-pile .pile-front {
	position: relative;
}
.pipeline-video {
	display: block;
	/* A video is a replaced element: width:auto would be its intrinsic 300px
	   rather than the box it sits in. */
	width: 100%;
	height: auto;
	border-radius: 8px;
	box-shadow: 0 4px 12px rgba(0, 0, 0, 0.3);
	/* The same gap to its caption the piles have, so the three captions stay on
	   one line. */
	margin: 0 0 calc(var(--card) * 0.133);
}

</style>
