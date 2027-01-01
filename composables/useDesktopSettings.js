import { computed, ref } from 'vue';

/**
 * Desktop-app-only state.
 *
 * When the first persisted desktop setting arrives it belongs here rather than
 * in the `eise-settings` blob FileUploader owns, under its own
 * `eise-desktop-settings` key: these are shell-level switches that can never
 * apply to a browser user, and mixing them into the uploader's blob would put
 * dead keys in everyone's localStorage.
 *
 * Module-scoped refs, so this is a singleton and every caller shares one value.
 */

// Electron injects window.electronAPI from electron/preload.js. There is no
// build-time flag to key off: the Electron shell serves the same generated
// bundle the website does, and the desktop build self-updates from eise.app, so
// the only honest signal is the bridge being present at runtime.
const isElectron = ref(false);

// Installer version of the running shell, e.g. "2026.12.09". Null until the
// async probe lands, or on a shell too old to expose getPlatformInfo.
const appVersion = ref(null);

// The web bundle the shell is actually running, which is NOT the installer
// version: the updater replaces the bundle in place and leaves the shell alone,
// so two installs on the same app_version can be running different stacking
// code. For attributing a stack failure to a build, this is the half that
// matters. Plain module state rather than a ref: nothing renders it.
let contentVersion = null;
let contentCommit = null;

/**
 * Remember the shell/bundle identity from a getPlatformInfo() probe.
 *
 * Both app.vue (which fires electron_launch) and hydrateDesktopSettings run
 * that probe, so whichever lands first populates this and the other is a no-op.
 */
export function rememberDesktopBuild(info) {
	if (!info) return;
	if (info.app_version) appVersion.value = info.app_version;
	if (info.content_version !== undefined) contentVersion = info.content_version;
	if (info.content_commit !== undefined) contentCommit = info.content_commit;
}

/**
 * Build identity for telemetry, empty in the browser.
 *
 * Why stack events need it: on eise-electron every stack_* prop set was
 * version-less, so a failure cluster could not be pinned to an installer or a
 * bundle even with three versions launching on the same day. Spread onto
 * stack_start, the three terminals and file_rejected, deliberately NOT onto
 * stack_ping: it cannot change mid-run, and the heartbeat fires every 2s.
 */
export function getDesktopBuildProps() {
	if (!isElectron.value) return {};
	return {
		app_version: appVersion.value || null,
		content_version: contentVersion,
		content_commit: contentCommit,
	};
}

/**
 * First desktop build where FFmpeg actually works.
 *
 * Everything before this shipped a shell without Chromium's SharedArrayBuffer
 * feature enabled, and a custom app:// origin is never cross-origin isolated,
 * so SharedArrayBuffer was undefined and ffmpeg.wasm could not load at all.
 *
 * This matters because the in-app updater only replaces the web bundle, never
 * the shell — so an old install keeps the broken behaviour no matter how
 * current its UI is, and the only cure is a new installer.
 */
export const FFMPEG_FIX_VERSION = '2026.12.09';

/** CalVer (YYYY.MM.DD) compare. Tolerates unpadded parts, unlike a string compare. */
function compareCalVer(a, b) {
	const pa = String(a).split('.').map(Number);
	const pb = String(b).split('.').map(Number);
	for (let i = 0; i < 3; i++) {
		if (!Number.isFinite(pa[i]) || !Number.isFinite(pb[i])) return 0;
		if (pa[i] !== pb[i]) return pa[i] < pb[i] ? -1 : 1;
	}
	return 0;
}

/**
 * Is this a desktop install whose shell predates the FFmpeg fix?
 *
 * Deliberately requires BOTH signals. SharedArrayBuffer being gone is the
 * actual defect and is what decides whether FFmpeg can run; the version says
 * whether a newer installer would cure it. Telling someone on a current build
 * to update would be wrong, so that case is reported rather than nudged — see
 * the caller.
 */
function isOutdatedDesktopShell() {
	if (!isElectron.value) return false;
	if (typeof SharedArrayBuffer !== 'undefined') return false;
	// Unknown version means a shell too old to expose getPlatformInfo, which is
	// comfortably older than the fix.
	if (!appVersion.value) return true;
	return compareCalVer(appVersion.value, FFMPEG_FIX_VERSION) < 0;
}

/**
 * `?electron=1` renders the desktop-only UI in an ordinary browser, so the
 * header's Desktop settings link and the Settings page can be looked at
 * without `npm run electron:dev` — which runs `nuxt generate` and takes the
 * dev server's .nuxt with it (see CLAUDE.md).
 *
 * It sticks in sessionStorage for the tab, because the menu link navigates to
 * /settings/ without carrying the query along. `?electron=0` clears it.
 *
 * Deliberately NOT folded into isElectron: that one is read by analytics
 * (`is_electron`) and by the FFmpeg error copy, and a preview flag leaking
 * there would file phantom desktop sessions in the beacon. Preview is a view
 * concern only, which is what desktopView below is for.
 *
 * The same rule exists a second time as a pre-paint string in nuxt.config.ts
 * (`desktopViewBootScript`), which sets html.is-electron so the header and
 * footer can differ in CSS without a hydration reflow. Keep the two in step.
 */
const PREVIEW_KEY = 'eise-desktop-preview';
const desktopPreview = ref(false);

function readPreviewFlag() {
	try {
		const param = new URLSearchParams(window.location.search).get('electron');
		if (param === '1') {
			sessionStorage.setItem(PREVIEW_KEY, '1');
			return true;
		}
		if (param === '0') {
			sessionStorage.removeItem(PREVIEW_KEY);
			return false;
		}
		return sessionStorage.getItem(PREVIEW_KEY) === '1';
	} catch {
		// Private mode can throw on sessionStorage. The query param alone still
		// works for the page it was typed on.
		return new URLSearchParams(window.location.search).get('electron') === '1';
	}
}

/**
 * Show the desktop-only UI: a real shell, or a browser previewing it.
 * Use this for rendering decisions, isElectron for anything a user's data or
 * analytics depends on.
 */
const desktopView = computed(() => isElectron.value || desktopPreview.value);

/**
 * Safe to call more than once, and safe during SSR/prerender, where it is a
 * no-op — callers are in onMounted, but the generate step runs the same code
 * with no window.
 */
let versionProbeStarted = false;
function hydrateDesktopSettings() {
	if (typeof window === 'undefined') return;
	isElectron.value = !!window.electronAPI;
	desktopPreview.value = !isElectron.value && readPreviewFlag();
	// Both the layout and FileUploader call this on mount, so without the guard
	// the IPC round-trip fires twice.
	if (!isElectron.value || versionProbeStarted) return;
	versionProbeStarted = true;
	// Fire and forget: nothing blocks on the version, and a shell without
	// getPlatformInfo is itself the answer (very old, so outdated).
	Promise.resolve()
		.then(() => window.electronAPI.getPlatformInfo?.())
		.then((info) => { appVersion.value = info?.app_version || null; rememberDesktopBuild(info); })
		.catch(() => { appVersion.value = null; });
}

export function useDesktopSettings() {
	return {
		isElectron,
		desktopPreview,
		desktopView,
		appVersion,
		hydrateDesktopSettings,
		isOutdatedDesktopShell,
		getDesktopBuildProps,
		rememberDesktopBuild,
	};
}
