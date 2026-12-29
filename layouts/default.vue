<template>
	<div class="app-shell">
		<!-- Decorative orrery rings from the design. Behind everything, ignores
		     pointer events, clipped by .app-shell so it cannot cause h-scroll. -->
		<svg class="orbit-decor" viewBox="0 0 900 900" aria-hidden="true" focusable="false">
			<g fill="none" stroke="#d9a94a" stroke-opacity="0.34">
				<circle cx="450" cy="450" r="418" stroke-width="1.2" />
				<circle cx="450" cy="450" r="404" stroke-width="7" stroke-opacity="0.1" stroke-dasharray="3 9" />
				<circle cx="450" cy="450" r="330" stroke-width="1.2" />
				<circle cx="450" cy="450" r="318" stroke-width="6" stroke-opacity="0.1" stroke-dasharray="3 9" />
				<circle cx="450" cy="450" r="242" stroke-width="1.2" />
				<circle cx="450" cy="450" r="166" stroke-width="1.2" />
				<circle cx="450" cy="450" r="96" stroke-width="1.2" />
				<g stroke-opacity="0.13" stroke-width="1">
					<path d="M450 32v836M32 450h836M154 154l592 592M746 154L154 746" />
				</g>
			</g>
		</svg>

		<!-- Header + banner share one sticky container: two separately sticky
		     elements with top: 0 would land on top of each other, and the
		     banner has no fixed height to offset anything by. -->
		<div ref="topbarRef" class="app-topbar">
			<header class="eise-header">
				<div class="eise-brand">
					<NuxtLink to="/" class="eise-wordmark" @click="onWordmarkClick">Eise.app</NuxtLink>
					<span class="eise-tagline">Easy Image Stacker Engine</span>
				</div>

				<!-- :prefetch="false" on every /post-processor/ link: that page imports
				     PostProcessor statically so its intro copy prerenders, which makes
				     the route chunk ~25 KB gzipped. Without this the header nav would
				     prefetch it on idle from every page, for visitors who may never
				     open it. It still loads on navigation. -->
				<nav class="eise-nav">
					<NuxtLink to="/" class="eise-tab" data-label="Stack" :class="{ 'is-active': route.path === '/' }">Stack</NuxtLink>
					<NuxtLink to="/post-processor/" :prefetch="false" class="eise-tab" data-label="Post Processor" :class="{ 'is-active': route.path.startsWith('/post-processor') }">Post Processor</NuxtLink>
					<NuxtLink to="/gallery/" class="eise-tab hide-below-460" data-label="Gallery" :class="{ 'is-active': route.path.startsWith('/gallery') }">Gallery</NuxtLink>
					<!-- One slot, two occupants. Download is meaningless to someone
					     already inside the installed app, and Help is what they reach
					     for instead, so the desktop app swaps one for the other. Both
					     are in the markup and CSS picks: see the .is-electron rules
					     and the boot script in nuxt.config.ts. Rendering the choice
					     with v-if would paint the wrong tab first. -->
					<NuxtLink to="/download/" class="eise-tab hide-below-560 web-only" data-label="Download" :class="{ 'is-active': route.path.startsWith('/download') }">Download</NuxtLink>
					<NuxtLink to="/about/help/" class="eise-tab hide-below-560 electron-only" data-label="Help" :class="{ 'is-active': route.path.startsWith('/about/help') }">Help</NuxtLink>
					<a href="https://buymeacoffee.com/timing" target="_blank" rel="noopener" class="eise-cta hide-below-700">Buy me a coffee</a>

					<div ref="hamburgerRef" class="hamburger-menu" :class="{ open: menuOpen }">
						<button class="eise-menu" @click="menuOpen = !menuOpen" type="button" aria-label="Menu">
							<svg width="22" height="22" viewBox="0 0 24 24" fill="none" aria-hidden="true">
								<defs>
									<clipPath id="jupMenuClip" clipPathUnits="userSpaceOnUse">
										<circle cx="12" cy="12" r="10"></circle>
									</clipPath>
								</defs>
								<circle cx="12" cy="12" r="10" fill="none" stroke="currentColor" stroke-width="0.9"></circle>
								<g clip-path="url(#jupMenuClip)">
									<path d="M0 7.5h24M0 12h24M0 16.5h24" stroke="currentColor" stroke-width="2" stroke-linecap="round"></path>
									<circle cx="15.5" cy="16.5" r="2.1" fill="#d9a94a"></circle>
								</g>
							</svg>
						</button>
						<div class="menu-dropdown">
							<NuxtLink to="/gallery/" class="only-below-460" @click="menuOpen = false">Gallery</NuxtLink>
							<!-- No Help twin below this one: the menu already lists
							     "Help & How it Works" at every width, so the desktop app
							     would show it twice. -->
							<NuxtLink to="/download/" class="only-below-560 web-only" @click="menuOpen = false">Download</NuxtLink>
							<a href="https://buymeacoffee.com/timing" target="_blank" rel="noopener" class="only-below-700" @click="menuOpen = false">Buy me a coffee</a>
							<div class="menu-divider only-below-700"></div>
							<NuxtLink to="/about/" @click="menuOpen = false">About Eise.app</NuxtLink>
							<NuxtLink to="/about/help/" @click="menuOpen = false">Help & How it Works</NuxtLink>
							<NuxtLink to="/about/planetary-stacking-software-comparison/" @click="menuOpen = false">Stacking Software Comparison</NuxtLink>
							<div class="menu-divider"></div>
							<NuxtLink to="/tools/" @click="menuOpen = false">SER Tools</NuxtLink>
							<!-- Desktop app only, plus ?electron=1 for previewing it in a
							     browser. desktopView stays false during prerender, so the
							     generated HTML never ships this link to the website. -->
							<NuxtLink v-if="desktopView" to="/settings/" @click="menuOpen = false">Desktop settings</NuxtLink>
						</div>
					</div>
				</nav>
			</header>
			<DesktopSupportBanner />
		</div>

		<!-- <main>, not a div, so crawlers and HTML-to-text converters can tell the
		     page body apart from the header and the footer. -->
		<main class="app-content">
			<slot />
		</main>

		<div class="clearb"></div>


		<footer class="site-footer" :class="{ 'site-footer--content': !showLogger }">
			<div class="site-footer-inner">
				<!-- Website navigation, all of it: the download page, the comparison
				     pages, the landing pages. None of it is anything an installed app
				     needs, so the desktop app hides the whole block and keeps only the
				     line below, which says what this is and which release is running. -->
				<div class="site-footer-cols">
					<div class="site-footer-col">
						<h4>App</h4>
						<ul>
							<li><NuxtLink to="/">Stack images</NuxtLink></li>
							<li><NuxtLink to="/post-processor/" :prefetch="false">Post Processor</NuxtLink></li>
							<li><NuxtLink to="/tools/">SER Tools</NuxtLink></li>
							<li><NuxtLink to="/download/">Download desktop app</NuxtLink></li>
						</ul>
					</div>
					<div class="site-footer-col">
						<h4>Learn</h4>
						<ul>
							<li><NuxtLink to="/about/">About Eise.app</NuxtLink></li>
							<li><NuxtLink to="/about/help/">How to use it</NuxtLink></li>
							<li><NuxtLink to="/about/architecture/">Technical architecture</NuxtLink></li>
						</ul>
					</div>
					<div class="site-footer-col">
						<h4>Compare</h4>
						<ul>
							<li><NuxtLink to="/about/planetary-stacking-software-comparison/">All stacking software</NuxtLink></li>
							<li><NuxtLink to="/about/autostakkert-vs-eise/">AutoStakkert! vs Eise.app</NuxtLink></li>
							<li><NuxtLink to="/about/registax-vs-eise/">Registax 6 vs Eise.app</NuxtLink></li>
							<li><NuxtLink to="/about/planetary-system-stacker-vs-eise/">Planetary System Stacker vs Eise.app</NuxtLink></li>
							<li><NuxtLink to="/planetary-stacking-mac/">Stack on Mac</NuxtLink></li>
							<li><NuxtLink to="/seestar-planetary-stacking/">Stack Seestar videos</NuxtLink></li>
						</ul>
					</div>
					<div class="site-footer-col">
						<h4>Community</h4>
						<ul>
							<li><NuxtLink to="/gallery/">Share your stacked image</NuxtLink></li>
							<li><NuxtLink to="/about/#testimonials">What users say</NuxtLink></li>
							<li><a href="https://github.com/timing/eise.app/issues" target="_blank" rel="noopener" data-no-track @click="onLetMeKnowClick">Report a bug / suggest a feature</a></li>
							<li><a href="https://github.com/timing/eise.app" target="_blank" rel="noopener">GitHub</a></li>
						</ul>
					</div>
				</div>
				<div class="site-footer-bottom">
					<p class="site-footer-copy">
						Eise.app - Free browser-based planetary image stacker.
						Named after <a href="https://en.wikipedia.org/wiki/Eise_Eisinga" target="_blank" rel="noopener">Eise Eisinga</a>,
						built by Tijmen (<a href="https://github.com/timing" target="_blank" rel="noopener">@timing</a>).
					</p>
					<a v-if="buildDate" class="site-footer-release" href="https://github.com/timing/eise.app/releases" target="_blank" rel="noopener">Latest release: {{ buildDate }}</a>
				</div>
			</div>
		</footer>

		<Logger v-if="showLogger" />
	</div>
</template>

<script setup>
import Logger from '@/components/Logger.vue';
import DesktopSupportBanner from '@/components/DesktopSupportBanner.vue';
import { useFeedback } from '@/composables/useFeedback';
import { useDesktopSettings } from '@/composables/useDesktopSettings';

const route = useRoute();

// The wordmark is a plain link to /, but on the stack page itself that is a
// no-op - so mid-run (analyzing, picking a threshold, stacking) it would look
// dead. Reload instead, which is how "Start over" gets back to a clean home
// state elsewhere in the app.
const isProcessing = inject('isProcessing', null);
const isSelectingQuality = inject('isSelectingQuality', null);
const isSelectingColorProfile = inject('isSelectingColorProfile', null);
const isShowingContinuousResults = inject('isShowingContinuousResults', null);
function onWordmarkClick(event) {
	const busy = [isProcessing, isSelectingQuality, isSelectingColorProfile, isShowingContinuousResults]
		.some((flag) => flag && flag.value);
	if (route.path === '/' && busy) {
		event.preventDefault();
		window.location.reload();
	}
}
// The sticky top bar is 60px of header, or that plus the desktop support
// banner. Modal overlays cannot paint over it (.app-content is its own
// stacking context, see .export-popup-overlay), so they pad themselves clear
// of it instead and need its real height. A ResizeObserver rather than a
// one-off read: the banner gets dismissed, and the header wraps on narrow
// windows.
const topbarRef = ref(null);
let topbarObserver = null;
onMounted(() => {
	if (!topbarRef.value || typeof ResizeObserver === 'undefined') return;
	topbarObserver = new ResizeObserver(([entry]) => {
		const h = Math.round(entry.contentRect.height);
		document.documentElement.style.setProperty('--eise-topbar-h', `${h}px`);
	});
	topbarObserver.observe(topbarRef.value);
});
onBeforeUnmount(() => topbarObserver?.disconnect());

const menuOpen = ref(false);
const hamburgerRef = ref(null);
const { openFeedback } = useFeedback();
const { desktopView, hydrateDesktopSettings } = useDesktopSettings();
onMounted(() => hydrateDesktopSettings());

// Close the menu on any click outside the hamburger. A document listener is
// used instead of a fullscreen backdrop element because the header has
// `backdrop-filter: blur(...)`, which makes it the containing block for
// `position: fixed` descendants — a "fullscreen" backdrop nested inside the
// header would only cover the header's 60px, not the viewport.
function onDocClickCloseMenu(e) {
	if (!menuOpen.value) return;
	if (hamburgerRef.value && !hamburgerRef.value.contains(e.target)) {
		menuOpen.value = false;
	}
}
onMounted(() => document.addEventListener('click', onDocClickCloseMenu));
onBeforeUnmount(() => document.removeEventListener('click', onDocClickCloseMenu));

// social_proof_counter A/B (desktop-only "N stacks today" badge) ran
// 2026-08-31 → 2026-09-19 and lost: -9.4% own-footage stack_start on desktop
// (p=0.22, 95% CI -23%…+6%), negative in every week of the run. Rolled back to
// variant A. The EXPERIMENT_CONFIG entries in gallery-api stay so historical
// sessions still report. See .claude/skills/ab-test/SKILL.md.

async function onLetMeKnowClick(event) {
	// If Sentry feedback is available, open the modal and cancel navigation.
	// Otherwise the href + target="_blank" fallback opens the GitHub issues page.
	// The link carries data-no-track so beacon.js skips its auto click_ext;
	// we record it manually only in the fallback branch that actually navigates.
	const opened = await openFeedback();
	if (opened) {
		event.preventDefault();
	} else if (typeof window !== 'undefined' && window.eise?.track) {
		window.eise.track('click_ext', { url: event.currentTarget.href });
	}
}

// Content pages (about/*, download) don't need the Logs sticky bar. It belongs
// to the interactive app flow. Everything else shows it.
const showLogger = computed(() => {
	const p = route.path;
	return !(p.startsWith('/about') || p.startsWith('/download'));
});

const runtimeConfig = useRuntimeConfig();
const buildDate = computed(() => {
	const ts = runtimeConfig.public.buildTimestamp;
	if (!ts) return '';
	return new Date(ts).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
});

// Canonical URL: normalize trailing slash + strip query/hash so Google groups
// all variant URLs onto the canonical form (fixes the "http://eise.app/?"
// URL-inspection warning).
useHead({
	link: [
		{
			rel: 'canonical',
			href: computed(() => {
				const path = route.path.endsWith('/') || route.path === '/' ? route.path : route.path + '/';
				return `https://eise.app${path}`;
			}),
		},
	],
});

// Close menu when route changes
watch(() => route.path, () => {
	menuOpen.value = false;
});
</script>

<style scoped>
.app-shell {
	position: relative;
	overflow-x: clip;
}
/* Sits behind the page; the header (z-index 20) and content stay above it. */
.orbit-decor {
	position: absolute;
	top: -260px;
	right: -300px;
	width: 900px;
	height: 900px;
	z-index: 0;
	opacity: 0.42;
	pointer-events: none;
}
.app-content {
	position: relative;
	z-index: 1;
}
@media (max-width: 700px) {
	.orbit-decor {
		top: -320px;
		right: -420px;
	}
}
.app-topbar {
	position: sticky;
	top: 0;
	z-index: 20;
}
.eise-header {
	display: flex;
	align-items: center;
	justify-content: space-between;
	gap: 32px;
	height: 60px;
	padding: 0 28px;
	background: rgba(9, 52, 66, 0.85);
	backdrop-filter: blur(12px);
	-webkit-backdrop-filter: blur(12px);
	border-bottom: 1px solid rgba(255, 255, 255, 0.08);
	-webkit-font-smoothing: antialiased;
}

.eise-brand {
	display: flex;
	align-items: baseline;
	gap: 10px;
	min-width: 0;
}

.eise-wordmark {
	font-size: 17px;
	font-weight: 600;
	letter-spacing: -0.01em;
	color: var(--eise-gilt);
	text-decoration: none;
	border: none;
	white-space: nowrap;
	flex-shrink: 0;
}

.eise-tagline {
	font-size: 12px;
	letter-spacing: 0.01em;
	color: var(--eise-muted);
}

.eise-nav {
	display: flex;
	align-items: center;
	gap: 4px;
}

.eise-tab {
	position: relative;
	display: inline-flex;
	flex-direction: column;
	align-items: center;
	justify-content: center;
	padding: 7px 14px;
	/* Transparent border matches the 1px on .eise-cta so all nav items share
	   the same box height and sit on the same baseline in the flex row. */
	border: 1px solid transparent;
	border-radius: 6px;
	white-space: nowrap;
	flex-shrink: 0;
	font-size: 14px;
	color: var(--eise-on-dark);
	text-decoration: none;
	transition: color 120ms ease;
}
/* Ghost copy at the bold weight reserves box width so switching to
   .is-active (font-weight 600) doesn't reflow the nav. */
.eise-tab::before {
	content: attr(data-label);
	font-weight: 600;
	height: 0;
	visibility: hidden;
	overflow: hidden;
	user-select: none;
	pointer-events: none;
}
/* Gilt underline marks the current page. Deliberately NOT a filled pill: the
   nav must not read as a button, because .eise-cta (Stack, Export, Buy me a
   coffee) owns the filled-gilt look. Insets match the horizontal padding so
   the rule is exactly as wide as the label. */
.eise-tab::after {
	content: '';
	position: absolute;
	left: 14px;
	right: 14px;
	bottom: 3px;
	height: 2px;
	border-radius: 1px;
	background: var(--eise-gilt);
	opacity: 0;
	transform: scaleX(0.4);
	transition: opacity 140ms ease, transform 140ms ease;
}
.eise-tab:hover {
	color: #ffffff;
}
.eise-tab:hover::after {
	opacity: 0.4;
	transform: none;
}
.eise-tab.is-active,
.eise-tab.is-active:hover {
	font-weight: 600;
	color: var(--eise-gilt-lt);
}
.eise-tab.is-active::after,
.eise-tab.is-active:hover::after {
	opacity: 1;
	transform: none;
}

/* .eise-cta itself is global (app.vue) so pages can reuse the same button;
   only the nav spacing belongs here. */
.eise-nav .eise-cta {
	margin-left: 6px;
}

.eise-menu {
	display: grid;
	place-items: center;
	width: 32px;
	height: 32px;
	margin-left: 8px;
	padding: 0;
	background: transparent;
	border: 1px solid rgba(255, 255, 255, 0.14);
	border-radius: 6px;
	color: var(--eise-on-dark);
	cursor: pointer;
	transition: background 120ms ease, color 120ms ease;
}
.eise-menu:hover {
	background: rgba(255, 255, 255, 0.07);
	color: #ffffff;
}
.hamburger-menu.open .eise-menu {
	background: rgba(255, 255, 255, 0.07);
	color: #ffffff;
}

.hamburger-menu {
	position: relative;
	display: inline-flex;
}
.menu-dropdown {
	position: absolute;
	top: calc(100% + 8px);
	right: 0;
	background: var(--eise-panel);
	border: 1px solid var(--eise-panel-border);
	border-radius: 10px;
	box-shadow: 0 12px 32px rgba(3, 11, 20, 0.5);
	z-index: 100;
	min-width: 240px;
	overflow: hidden;
	padding: 4px;
	display: none;
}
.hamburger-menu.open .menu-dropdown {
	display: block;
}
.menu-dropdown a {
	display: block;
	padding: 10px 14px;
	border-radius: 7px;
	color: var(--eise-body);
	text-decoration: none;
	border: none;
	font-size: 14px;
	background: none;
}
.menu-dropdown a:hover {
	background: rgba(255, 255, 255, 0.07);
	color: var(--eise-bright);
}
.menu-divider {
	height: 1px;
	background: var(--eise-panel-line);
	margin: 5px 8px;
}

/* Menu-only items are hidden by default; each shows in the hamburger only when
   its corresponding header item has been dropped. */
.only-below-460,
.only-below-560,
.only-below-700 {
	display: none !important;
}

/* ── website vs desktop app ─────────────────────────────────────────────────
   html.is-electron is set before first paint by the boot script in
   nuxt.config.ts, so these swap the UI with no reflow and no hydration
   mismatch: the DOM is identical either way, only the CSS differs. Add
   desktop-only differences here rather than as a v-if.

   Both rules only ever HIDE, which is why neither has to name a display
   value: the surviving element keeps whatever .eise-tab or .menu-dropdown a
   already gives it. Writing it the other way round (hide by default, show
   under .is-electron) would mean restating that value here and getting it
   wrong the next time the tab's layout changes.

   The website branch is the :not() one on purpose. If the boot script never
   runs — JS off, or it threw — the class is absent and the page renders as
   the website, which is the right way to fail. */
html:not(.is-electron) .electron-only { display: none !important; }
html.is-electron .web-only { display: none !important; }

/* Drop the tagline before nav collapses (per design spec). */
@media (max-width: 900px) {
	.eise-tagline {
		display: none !important;
	}
}
/* Staged collapse: each nav item disappears at the width where it stops fitting
   on one line and moves into the hamburger menu.
     ≤ 700px: Buy me a coffee out
     ≤ 560px: Download out
     ≤ 460px: Gallery out
   Below 460 only Stack + Post Processor remain in the header. */
@media (max-width: 700px) {
	.hide-below-700 { display: none !important; }
	.only-below-700 { display: block !important; }
}
@media (max-width: 560px) {
	.hide-below-560 { display: none !important; }
	.only-below-560 { display: block !important; }
	.eise-header {
		gap: 12px;
		padding: 0 16px;
	}
	.eise-tab {
		padding: 6px 10px;
		font-size: 13px;
	}
	.eise-tab::after {
		left: 10px;
		right: 10px;
		bottom: 2px;
	}
}
@media (max-width: 460px) {
	.hide-below-460 { display: none !important; }
	.only-below-460 { display: block !important; }
}
.site-footer {
	margin-top: 40px;
	padding: 44px 28px 28px;
	background: rgba(4, 28, 36, 0.5);
	border-top: 1px solid rgba(255, 255, 255, 0.09);
	color: rgba(var(--eise-on-dark-rgb), 0.75);
	font-size: 14px;
	line-height: 1.6;
}
/* When the Logger sticky bar is present, keep some space below the footer so
   the last row of links doesn't sit right on top of the fixed logs bar. */
.site-footer:not(.site-footer--content) {
	margin-bottom: 60px;
}
.site-footer-inner {
	max-width: 1560px;
	margin: 0 auto;
}
.site-footer-cols {
	display: grid;
	grid-template-columns: repeat(auto-fit, minmax(200px, 1fr));
	gap: 36px 40px;
}
.site-footer-col h4 {
	margin: 0 0 11px;
	font-family: var(--eise-mono);
	font-size: 11px;
	font-weight: 500;
	text-transform: uppercase;
	letter-spacing: 0.12em;
	color: var(--eise-gilt);
}
.site-footer-col ul {
	list-style: none;
	padding: 0;
	margin: 0;
}
.site-footer-col li {
	margin: 0 0 11px;
}
.site-footer-col a {
	font-size: 14px;
	color: var(--eise-on-dark);
	text-decoration: none;
	border: none;
}
.site-footer-col a:hover {
	color: #ffffff;
	text-decoration: none;
}
/* Colophon row: credit left, release stamp right. */
/* Desktop app: no link columns, so the rule above them has nothing to divide
   and the 40px that separated them is dead space. What is left is one line. */
html.is-electron .site-footer-cols { display: none; }
html.is-electron .site-footer-bottom {
	margin-top: 0;
	padding-top: 0;
	border-top: 0;
}
html.is-electron .site-footer { padding: 24px 28px; }

.site-footer-bottom {
	display: flex;
	align-items: baseline;
	justify-content: space-between;
	gap: 20px;
	flex-wrap: wrap;
	margin-top: 40px;
	padding-top: 20px;
	border-top: 1px solid rgba(255, 255, 255, 0.09);
}
.site-footer-copy {
	margin: 0;
	font-size: 14px;
	line-height: 1.6;
	color: #8aa3ab;
}
.site-footer-copy a {
	color: #8aa3ab;
	text-decoration: none;
	border-bottom: 1px solid rgba(217, 169, 74, 0.45);
}
.site-footer-copy a:hover {
	color: var(--eise-gilt-lt);
	border-bottom-color: var(--eise-gilt-lt);
}
.site-footer-release {
	font-family: var(--eise-mono);
	font-size: 12px;
	letter-spacing: 0.02em;
	color: var(--eise-muted);
	text-decoration: none;
}
.site-footer-release:hover {
	color: var(--eise-link);
	text-decoration: underline;
}

@media (max-width: 700px) {
	.site-footer {
		padding: 32px 16px 20px;
	}
	.site-footer-cols {
		gap: 20px 24px;
	}
}
</style>
