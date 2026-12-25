<template>
	<div v-if="show" class="support-banner">
		<div class="support-banner-inner">
			<p>Thank you for downloading Eise.app! Please consider supporting this project by:</p>
			<ul>
				<li>Uploading your stacks to the <NuxtLink to="/gallery/">gallery</NuxtLink>.</li>
				<li>Sending in honest feedback, feature requests or bug reports.</li>
				<li>Donating via <a href="https://buymeacoffee.com/timing" target="_blank" rel="noopener">buy me a coffee</a>.</li>
				<li>Mention Eise when you share your stacks on Astrobin, Cloudynights etc.</li>
			</ul>
			<p class="support-banner-sign">Thanks!<br>Tijmen</p>
		</div>
		<!-- Same close button as the export modal in PostProcessor.vue. -->
		<button type="button" class="support-banner-close" aria-label="Dismiss" @click="dismiss">
			<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="M6 6l12 12M18 6 6 18" /></svg>
		</button>
	</div>
</template>

<script setup>
import { computed, onMounted, ref } from 'vue';
import { useDesktopSettings } from '@/composables/useDesktopSettings';

/**
 * Desktop-app-only nudge toward the three things that keep the project going.
 *
 * Shown on every page of the Electron shell, and in a browser with
 * `?electron=1` so it can be looked at without `npm run electron:dev` (which
 * takes the dev server's .nuxt with it - see CLAUDE.md). desktopView is false
 * during prerender, so the generated website never ships this markup.
 */
const { desktopView, hydrateDesktopSettings } = useDesktopSettings();

// sessionStorage, not localStorage: it dies with the renderer, which is exactly
// "gone for this run of the app, back on the next launch". It also survives
// in-app navigation, so dismissing it once covers the whole session.
const DISMISS_KEY = 'eise-support-banner-dismissed';

const dismissed = ref(false);
// Nothing may render before mount: both signals this reads (window.electronAPI
// and sessionStorage) are absent during `nuxt generate`, so deciding earlier
// would bake a hydration mismatch into every page.
const mounted = ref(false);
const show = computed(() => mounted.value && desktopView.value && !dismissed.value);

onMounted(() => {
	hydrateDesktopSettings();
	try {
		dismissed.value = sessionStorage.getItem(DISMISS_KEY) === '1';
	} catch {
		// Private mode can throw. Showing the banner is the safe failure.
	}
	mounted.value = true;
});

function dismiss() {
	dismissed.value = true;
	try {
		sessionStorage.setItem(DISMISS_KEY, '1');
	} catch {
		// Not persisting is fine: it stays dismissed until the next navigation.
	}
}
</script>

<style scoped>
.support-banner {
	display: flex;
	align-items: flex-start;
	gap: 16px;
	padding: 14px 28px;
	background: var(--eise-panel);
	border-bottom: 1px solid var(--eise-panel-border);
	color: var(--eise-body);
	font-size: 14px;
	line-height: 1.55;
}

.support-banner-inner {
	flex: 1 1 auto;
	min-width: 0;
}

.support-banner p {
	margin: 0;
}

.support-banner ul {
	margin: 4px 0 0;
	padding-left: 20px;
}

.support-banner a {
	color: var(--eise-link);
}

.support-banner a:hover {
	color: var(--eise-gilt-lt);
}

.support-banner-sign {
	margin-top: 8px !important;
	color: var(--eise-muted-2);
}

/* Same treatment as PopupCloseButton, duplicated rather than reused: this one
   dismisses a banner, not a modal, and is not absolutely positioned. If it ever
   needs to change, change both. */
.support-banner-close {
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

.support-banner-close:hover {
	background: rgba(255, 255, 255, 0.07);
	color: var(--eise-bright);
}

@media (max-width: 700px) {
	.support-banner {
		padding: 12px 16px;
		gap: 10px;
	}
}
</style>
