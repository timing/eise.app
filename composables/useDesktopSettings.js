import { ref } from 'vue';

/**
 * Desktop-app-only state.
 *
 * Currently just shell detection — there are no persisted desktop settings yet.
 * When the first one arrives it belongs here rather than in the `eise-settings`
 * blob FileUploader owns, under its own `eise-desktop-settings` key: these are
 * shell-level switches that can never apply to a browser user, and mixing them
 * into the uploader's blob would put dead keys in everyone's localStorage.
 *
 * Module-scoped ref, so this is a singleton and every caller shares one value.
 */

// Electron injects window.electronAPI from electron/preload.js. There is no
// build-time flag to key off: the Electron shell serves the same generated
// bundle the website does, and the desktop build self-updates from eise.app, so
// the only honest signal is the bridge being present at runtime.
const isElectron = ref(false);

/**
 * Safe to call more than once, and safe during SSR/prerender, where it is a
 * no-op — callers are in onMounted, but the generate step runs the same code
 * with no window.
 */
function hydrateDesktopSettings() {
	if (typeof window === 'undefined') return;
	isElectron.value = !!window.electronAPI;
}

export function useDesktopSettings() {
	return {
		isElectron,
		hydrateDesktopSettings,
	};
}
