<template>
	<button class="popup-close-x" type="button" aria-label="Close" :disabled="disabled" @click="$emit('click', $event)">
		<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" aria-hidden="true">
			<path d="M6 6l12 12M18 6 6 18" />
		</svg>
	</button>
</template>

<script setup>
/**
 * The close button for a dark modal. Use this one. Do not hand-roll another.
 *
 * `popup-close-x` used to be a class name that four files each defined for
 * themselves inside `<style scoped>`, which meant it was shared in name only:
 * copying the markup from one modal into another never brought its appearance
 * along, and the base rule in PostProcessor.vue was written for the one
 * remaining LIGHT popup (Help) - a round, borderless, grey `×` glyph. So every
 * dark modal had to undo that base rule, and a new modal that copied the
 * markup from the nearest neighbour got a bare `×` in a box instead of the
 * icon every other dark modal uses. That is exactly how it kept going wrong.
 *
 * This component ends that: one piece of markup, one appearance, nothing to
 * copy. Positioning stays with the caller, because it legitimately differs -
 * a flex item in `.modal-head`, absolutely positioned in a plain panel - and
 * Vue applies the parent's scope attribute to a child component's root, so a
 * parent rule on `.popup-close-x` still reaches it.
 */
defineProps({
	disabled: { type: Boolean, default: false },
});
defineEmits(['click']);
</script>

<style scoped>
.popup-close-x {
	flex: 0 0 auto;
	width: 32px;
	height: 32px;
	display: grid;
	place-items: center;
	padding: 0;
	border-radius: 7px;
	background: transparent;
	border: 1px solid var(--eise-panel-border);
	color: var(--eise-on-dark);
	cursor: pointer;
}
.popup-close-x:hover:not(:disabled) {
	background: rgba(255, 255, 255, 0.07);
	color: var(--eise-bright);
}
.popup-close-x:disabled {
	opacity: 0.4;
	cursor: not-allowed;
}
</style>
