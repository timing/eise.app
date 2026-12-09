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

		<div v-else-if="!isElectron" class="panel">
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
import { ref, onMounted } from 'vue';
import { useDesktopSettings } from '@/composables/useDesktopSettings';

const { isElectron, hydrateDesktopSettings } = useDesktopSettings();

const mounted = ref(false);
const envRows = ref([]);

onMounted(async () => {
	hydrateDesktopSettings();
	mounted.value = true;
	if (!isElectron.value) return;

	const rows = [
		{ label: 'Origin', value: window.location.origin },
		{ label: 'SharedArrayBuffer', value: String(typeof SharedArrayBuffer !== 'undefined') },
		{
			label: 'crossOriginIsolated',
			value: typeof crossOriginIsolated !== 'undefined' ? String(crossOriginIsolated) : 'undefined',
		},
	];
	try {
		const info = await window.electronAPI.getPlatformInfo();
		rows.push(
			{ label: 'Platform', value: `${info.platform} ${info.arch}` },
			{ label: 'App version', value: info.app_version },
			{ label: 'Electron', value: info.electron_version },
			{ label: 'Chromium', value: info.chrome_version },
			{ label: 'Web release', value: info.content_version || 'bundled' },
		);
	} catch {
		// An older shell without getPlatformInfo. The three rows above are the
		// ones that matter for FFmpeg and they are already in.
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
