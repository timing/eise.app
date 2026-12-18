<template>
	<div class="settings-page">
		<h1 class="settings-title">Desktop app settings</h1>

		<!-- Rendered only after hydration: window.electronAPI cannot be read during
		     prerender, so the server-rendered HTML must not commit to either branch. -->
		<div v-if="!mounted" class="panel">
			<div class="panel-section">
				<p class="panel-note">Loading…</p>
			</div>
		</div>

		<div v-else-if="!desktopView" class="panel">
			<div class="panel-section">
				<h2 class="panel-title">Only available in the desktop app</h2>
				<p class="panel-sub">
					These settings control the Eise desktop shell, so they do nothing in a
					browser. Open this page from the Mac, Windows or Linux app, or
					<NuxtLink to="/download/">download it here</NuxtLink>.
				</p>
			</div>
		</div>

		<div v-else class="panel">
			<p v-if="desktopPreview" class="panel-note preview-note">
				<strong>Preview.</strong> No desktop shell is attached, so the buttons below
				are simulated and nothing is downloaded. Add <code>?update=up-to-date</code>
				(or <code>ready</code>, <code>offline</code>, <code>failed</code>) to see each
				outcome, and <code>?electron=0</code> to leave preview.
			</p>

			<div class="panel-section">
				<h2 class="panel-label">Updates</h2>

				<dl class="env-grid">
					<dt>Installed build</dt>
					<dd class="panel-mono">{{ installedBuild || 'unknown' }}</dd>
					<dt>Running release</dt>
					<dd class="panel-mono" :title="formatRelease(runningRelease)">
						{{ formatCalVer(runningRelease) || 'bundled with the installer' }}
					</dd>
					<template v-if="stagedRelease">
						<dt>Downloaded</dt>
						<dd class="panel-mono" :title="formatRelease(stagedRelease)">{{ formatCalVer(stagedRelease) }}</dd>
					</template>
				</dl>

				<p class="panel-sub">
					Eise auto-updates in the background, but you can also manually check for
					updates now:
				</p>

				<p v-if="!hasUpdateApi" class="panel-note">
					This build is too old to check from here. It still updates on its own:
					leave it running for a minute, then restart. If the web release below
					does not change, get the latest build from
					<NuxtLink to="/download/">the download page</NuxtLink>.
				</p>

				<template v-else>
					<div class="update-row">
						<button class="btn-secondary" :disabled="checking || restarting" @click="checkForUpdates">
							Check for updates
						</button>
						<span v-if="checking" class="update-progress">
							<span class="update-dot" aria-hidden="true"></span>
							Checking for updates…
						</span>
					</div>

					<p v-if="!checking && updateMessage" class="panel-note update-message">{{ updateMessage }}</p>
					<p v-if="previewRestartNote" class="panel-note update-message">
						Preview: this would relaunch Eise and apply the staged update.
					</p>

					<button
						v-if="!checking && updateState === 'ready'"
						class="btn-primary update-restart"
						:disabled="restarting"
						@click="restartApp"
					>
						{{ restarting ? 'Restarting…' : 'Restart Eise' }}
					</button>
				</template>
			</div>

			<div class="panel-section">
				<h2 class="panel-label">Environment</h2>
				<dl class="env-grid">
					<template v-for="row in envRows" :key="row.label">
						<dt>{{ row.label }}</dt>
						<dd class="panel-mono">{{ row.value }}</dd>
					</template>
				</dl>
				<p class="panel-note">
					FFmpeg needs SharedArrayBuffer. A custom app:// origin can never be
					cross-origin isolated, so that row reads false by design and the
					desktop build enables SharedArrayBuffer directly instead. If
					SharedArrayBuffer itself reads false, FFmpeg cannot run here at all
					and that is worth reporting.
				</p>
			</div>
		</div>
	</div>
</template>

<script setup>
import { computed, onMounted, ref } from 'vue';
import { useDesktopSettings } from '@/composables/useDesktopSettings';

const { isElectron, desktopPreview, desktopView, hydrateDesktopSettings } = useDesktopSettings();

const mounted = ref(false);
const envRows = ref([]);

// The web bundle self-updates past the shell it runs in, so a current page can
// be sitting inside an installer that has never heard of these channels.
// Feature-detect rather than assume, or the button throws "No handler
// registered" on exactly the old builds that most need updating.
const hasUpdateApi = ref(false);
const checking = ref(false);
const restarting = ref(false);
const updateState = ref(null);   // up-to-date | ready | offline | failed
const updateDetail = ref('');
const previewRestartNote = ref(false);

// Three different versions, and conflating any two of them is what makes
// "update downloaded" impossible to act on:
//   installedBuild  the installer this machine downloaded (CalVer, 2026.12.09)
//   runningRelease  the web bundle actually loaded right now
//   stagedRelease   downloaded, waiting for the next launch
const installedBuild = ref(null);
const runningRelease = ref(null);
const stagedRelease = ref(null);

/**
 * Stand-in bridge for ?electron=1, so the panel can be looked at in a browser.
 * It answers with whatever ?update= asks for, after a pause long enough to see
 * the progress state. Local to this page and never written to window: a fake
 * electronAPI would tell the beacon this is a desktop install.
 */
function previewBridge() {
	const wanted = new URLSearchParams(window.location.search).get('update') || 'ready';
	return {
		// Versions are supplied so the layout can be reviewed. The banner above
		// the panel says everything here is simulated. getPlatformInfo is left
		// out on purpose: the Environment grid's job is diagnostics, and a
		// screenshot quoting an Electron build nobody runs is worse than a gap.
		getVersions: async () => ({
			installedBuild: '2026.12.09',
			runningRelease: '2026-12-09T19:17:00.000Z',
		}),
		checkForUpdates: async () => {
			await new Promise(resolve => setTimeout(resolve, 1200));
			switch (wanted) {
				case 'up-to-date': return { status: 'up-to-date', version: new Date().toISOString() };
				case 'offline': return { status: 'offline' };
				case 'failed': return { status: 'failed', reason: '2 of 9 files failed to download' };
				default: return { status: 'ready', version: new Date().toISOString() };
			}
		},
		getStagedUpdate: async () => null,
		restartApp: async () => {},
	};
}

const updateApi = computed(() => (isElectron.value ? window.electronAPI : previewBridge()));

/**
 * Web releases are ISO timestamps, installer builds are CalVer (2026.12.09).
 * Showing them in one format is what makes the two rows comparable at a glance.
 * Local date parts, like scripts/set-release-version.mjs uses for the installer.
 */
function formatCalVer(iso) {
	if (!iso) return '';
	const d = new Date(iso);
	if (Number.isNaN(d.getTime())) return iso;
	const pad = (n) => String(n).padStart(2, '0');
	return `${d.getFullYear()}.${pad(d.getMonth() + 1)}.${pad(d.getDate())}`;
}

/** Full timestamp, for the title tooltip: two releases can share a date. */
function formatRelease(iso) {
	if (!iso) return '';
	const d = new Date(iso);
	return Number.isNaN(d.getTime())
		? iso
		: d.toLocaleString(undefined, { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
}

const updateMessage = computed(() => {
	switch (updateState.value) {
		case 'up-to-date':
			return 'No new updates available. You are on the latest version.';
		case 'ready':
			// The version itself is in the Downloaded row above, so repeating it
			// here would just make the line longer.
			return 'Update downloaded. Restart to use it.';
		case 'offline':
			return 'Could not reach eise.app. Check your connection and try again.';
		case 'failed':
			return `The update could not be downloaded${updateDetail.value ? `: ${updateDetail.value}` : ''}. Eise will try again on its own.`;
		default:
			return '';
	}
});

async function checkForUpdates() {
	checking.value = true;
	updateState.value = null;
	updateDetail.value = '';
	previewRestartNote.value = false;
	try {
		const result = await updateApi.value.checkForUpdates();
		updateState.value = result?.status || 'failed';
		updateDetail.value = result?.reason || '';
		if (result?.status === 'ready') stagedRelease.value = result.version || null;
		if (result?.status === 'up-to-date') stagedRelease.value = null;
	} catch (err) {
		updateState.value = 'failed';
		updateDetail.value = err?.message || String(err);
	} finally {
		checking.value = false;
	}
}

async function restartApp() {
	if (desktopPreview.value) {
		previewRestartNote.value = true;
		return;
	}
	restarting.value = true;
	try {
		await window.electronAPI.restartApp();
	} catch (err) {
		restarting.value = false;
		updateState.value = 'failed';
		updateDetail.value = err?.message || String(err);
	}
}

onMounted(async () => {
	hydrateDesktopSettings();
	mounted.value = true;
	if (!desktopView.value) return;

	hasUpdateApi.value = desktopPreview.value || (
		typeof window.electronAPI?.checkForUpdates === 'function'
		&& typeof window.electronAPI?.restartApp === 'function'
	);

	// What is running, named before anything is checked: the point of the panel
	// is that "update downloaded" means nothing without something to compare to.
	if (desktopPreview.value) {
		const versions = await updateApi.value.getVersions();
		installedBuild.value = versions.installedBuild;
		runningRelease.value = versions.runningRelease;
	} else {
		try {
			const info = await window.electronAPI.getPlatformInfo();
			installedBuild.value = info?.app_version || null;
			runningRelease.value = info?.content_version || null;
		} catch {
			// Shell too old for getPlatformInfo. The rows say "unknown", which is
			// itself the answer: anything that old is well behind.
		}
	}

	// An update staged by the background checker is waiting for a restart right
	// now. Say so on arrival: the whole point of this panel is that state being
	// invisible until someone happens to press a button.
	if (hasUpdateApi.value && typeof updateApi.value.getStagedUpdate === 'function') {
		try {
			const staged = await updateApi.value.getStagedUpdate();
			if (staged) {
				updateState.value = 'ready';
				stagedRelease.value = staged;
			}
		} catch {
			// Older shell with checkForUpdates but no getStagedUpdate. The button
			// still works, it just cannot greet them with the pending update.
		}
	}

	const rows = [
		{ label: 'Origin', value: window.location.origin },
		{ label: 'SharedArrayBuffer', value: String(typeof SharedArrayBuffer !== 'undefined') },
		{
			label: 'crossOriginIsolated',
			value: typeof crossOriginIsolated !== 'undefined' ? String(crossOriginIsolated) : 'undefined',
		},
	];
	// Preview has no shell to ask, and inventing plausible values here is how a
	// screenshot ends up quoting an Electron version nobody runs.
	// App version and web release deliberately live in the Updates panel above
	// rather than being repeated here in a second format.
	if (isElectron.value) {
		try {
			const info = await window.electronAPI.getPlatformInfo();
			rows.push(
				{ label: 'Platform', value: `${info.platform} ${info.arch}` },
				{ label: 'Electron', value: info.electron_version },
				{ label: 'Chromium', value: info.chrome_version },
			);
		} catch {
			// An older shell without getPlatformInfo. The three rows above are the
			// ones that matter for FFmpeg and they are already in.
		}
	} else {
		rows.push({ label: 'Shell', value: 'none (browser preview)' });
	}
	envRows.value = rows;
});

useHead({
	title: 'Desktop app settings - Eise.app',
	meta: [
		// Keeps the route out of sitemap.xml and the generated markdown twins
		// (scripts/generate-sitemap.mjs drops any page declaring noindex, and
		// generate-markdown-routes.mjs derives its list from the sitemap).
		{ name: 'robots', content: 'noindex, nofollow' },
	],
});
</script>

<style scoped>
.settings-page {
	max-width: 640px;
	margin: 0 auto;
	padding: 32px 20px 64px;
}
.settings-title {
	margin: 0 0 20px;
	font-size: 22px;
	font-weight: 600;
	letter-spacing: -0.01em;
	color: var(--eise-bright);
}
.preview-note {
	margin: 0;
	padding: 12px 16px;
	border-bottom: 1px solid var(--eise-panel-border);
}
.preview-note code {
	font-size: 12px;
	color: var(--eise-bright);
}
.update-row {
	display: flex;
	align-items: center;
	gap: 12px;
	flex-wrap: wrap;
}
.update-progress {
	display: flex;
	align-items: center;
	gap: 9px;
	font-size: 13px;
	color: var(--eise-muted-2);
}
/* Same pulsing dot the stacking caption uses for "working". Its keyframes are
   scoped to LoadingIndicator.vue, so the animation is redeclared here. */
.update-dot {
	flex: 0 0 auto;
	width: 6px;
	height: 6px;
	border-radius: 50%;
	background: var(--eise-gilt);
	animation: update-pulse 1.4s ease-in-out infinite;
}
@keyframes update-pulse {
	0%, 100% { opacity: 0.35; }
	50% { opacity: 1; }
}
.update-message {
	margin-top: 12px;
}
.update-restart {
	margin-top: 12px;
}
.env-grid {
	display: grid;
	grid-template-columns: auto 1fr;
	gap: 6px 16px;
	margin: 0 0 12px;
}
.env-grid dt {
	font-size: 12px;
	color: var(--eise-muted-2);
}
.env-grid dd {
	margin: 0;
	overflow-wrap: anywhere;
}
</style>
