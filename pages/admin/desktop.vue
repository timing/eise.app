<template>
	<div>
		<div class="controls">
			<div class="control">
				<label>Site</label>
				<select v-model="siteId" @change="fetchAll">
					<option v-for="s in sites" :key="s.site_id" :value="s.site_id">
						{{ s.site_id }} ({{ s.events }})
					</option>
				</select>
			</div>
			<div class="control">
				<label>Range</label>
				<div class="range-buttons">
					<button v-for="r in ranges" :key="r.key"
						:class="{ active: rangeKey === r.key }"
						@click="setRange(r.key)">
						{{ r.label }}
					</button>
				</div>
			</div>
			<div v-if="rangeKey === 'custom'" class="control">
				<label>From – To</label>
				<div class="date-inputs">
					<input type="date" v-model="customFrom" :max="customTo || todayISO" @change="fetchAll" />
					<span>–</span>
					<input type="date" v-model="customTo" :min="customFrom" :max="todayISO" @change="fetchAll" />
				</div>
			</div>
			<div class="control">
				<label>
					<input type="checkbox" v-model="includeAdmin" @change="fetchAll" />
					Include admin traffic
				</label>
			</div>
			<button class="btn-refresh" @click="fetchAll" :disabled="loading">
				{{ loading ? 'Loading…' : 'Refresh' }}
			</button>
		</div>

		<div v-if="error" class="admin-msg error">{{ error }}</div>

		<div v-if="siteId !== 'eise-electron'" class="filter-callout">
			<strong>Heads up:</strong> desktop events only exist on <code>eise-electron</code>.
			The build sets that site id, and beacon.js re-checks at runtime because the
			auto-updater swaps in the web-flavoured bundle.
		</div>

		<section class="stat-row">
			<div class="stat-card">
				<div class="stat-label">Installs seen</div>
				<div class="stat-value">{{ totals.installs.toLocaleString() }}</div>
				<div class="stat-sub">distinct install ids</div>
			</div>
			<div class="stat-card">
				<div class="stat-label">Launches</div>
				<div class="stat-value">{{ totals.launches.toLocaleString() }}</div>
				<div class="stat-sub">electron_launch</div>
			</div>
			<div class="stat-card">
				<div class="stat-label">New installs</div>
				<div class="stat-value">{{ totals.firstLaunches.toLocaleString() }}</div>
				<div class="stat-sub">electron_first_launch</div>
			</div>
			<div class="stat-card">
				<div class="stat-label">Updates applied</div>
				<div class="stat-value">{{ totals.applied.toLocaleString() }}</div>
				<div class="stat-sub">electron_update_applied</div>
			</div>
			<div class="stat-card" :class="{ alarm: totals.failed > 0 }">
				<div class="stat-label">Update failures</div>
				<div class="stat-value">{{ totals.failed.toLocaleString() }}</div>
				<div class="stat-sub">electron_update_failed</div>
			</div>
			<div class="stat-card" :class="{ alarm: stuckInstalls > 0 }">
				<div class="stat-label">Behind latest</div>
				<div class="stat-value">{{ stuckInstalls.toLocaleString() }}</div>
				<div class="stat-sub">not on {{ newestRelease ? calVer(newestRelease) : '—' }}</div>
			</div>
		</section>

		<section v-if="days.length" class="chart-section">
			<div class="chart-legend">
				<button v-for="s in series" :key="s.key"
					type="button"
					class="legend-item"
					:class="{ off: !s.on }"
					@click="s.on = !s.on">
					<span class="legend-swatch" :style="{ background: s.color }"></span>
					{{ s.label }}
				</button>
			</div>
			<svg :width="chartW" :height="chartH" class="chart-svg">
				<line v-for="(t, i) in yTicks" :key="'g' + i"
					:x1="pad.left" :x2="chartW - pad.right" :y1="t.y" :y2="t.y" class="chart-grid" />
				<text v-for="(t, i) in yTicks" :key="'yl' + i"
					:x="pad.left - 6" :y="t.y + 4" class="chart-axis-label" text-anchor="end">{{ t.label }}</text>
				<text v-for="(t, i) in xTicks" :key="'xl' + i"
					:x="t.x" :y="chartH - pad.bottom + 16" class="chart-axis-label" text-anchor="middle">{{ t.label }}</text>
				<path v-for="s in activeSeries" :key="s.key"
					:d="linePath(s.key)" class="chart-line" :style="{ stroke: s.color }" />
				<g v-for="s in activeSeries" :key="s.key + '-dots'">
					<circle v-for="(p, i) in points(s.key)" :key="i"
						:cx="p.x" :cy="p.y" r="2.5" :style="{ fill: s.color }" />
				</g>
			</svg>
		</section>
		<div v-else-if="!loading && fetched" class="admin-msg">
			No desktop events in this range.
		</div>

		<section v-if="releases.length">
			<h3>What installs are running</h3>
			<p class="footnote">
				One row per install, taken from its most recent launch in range. Counting
				every launch instead would let one busy machine look like a version cohort.
				A row behind the newest release is an install the updater has not reached.
			</p>
			<table class="stats-table">
				<thead>
					<tr>
						<th>Running release</th>
						<th>Installed build</th>
						<th>Platform</th>
						<th>Installs</th>
						<th></th>
					</tr>
				</thead>
				<tbody>
					<tr v-for="(row, i) in releases" :key="i" :class="{ behind: isBehind(row.content_version) }">
						<td class="mono">
							{{ row.content_version ? calVer(row.content_version) : 'bundled' }}
							<div class="event-handle">{{ row.content_version || 'no manifest' }}</div>
						</td>
						<td class="mono">{{ row.app_version || '—' }}</td>
						<td class="mono">{{ [row.platform, row.arch].filter(Boolean).join(' ') || '—' }}</td>
						<td>{{ row.installs.toLocaleString() }}</td>
						<td class="mono status">{{ isBehind(row.content_version) ? 'behind' : 'current' }}</td>
					</tr>
				</tbody>
			</table>
		</section>

		<section v-if="failures.length">
			<h3>Update failures</h3>
			<p class="footnote">
				Why a download was refused. The updater aborts the whole update on any one
				failed file, which is correct, so a repeating reason here means installs are
				stuck until it is fixed.
			</p>
			<table class="stats-table">
				<thead>
					<tr>
						<th>When</th>
						<th>Reason</th>
						<th>Installed build</th>
						<th>Running release</th>
						<th>Platform</th>
					</tr>
				</thead>
				<tbody>
					<tr v-for="(row, i) in failures" :key="i">
						<td class="mono">{{ formatTs(row.ts) }}</td>
						<td>{{ row.reason }}</td>
						<td class="mono">{{ row.app_version || '—' }}</td>
						<td class="mono">{{ row.content_version ? calVer(row.content_version) : '—' }}</td>
						<td class="mono">{{ row.platform || '—' }}</td>
					</tr>
				</tbody>
			</table>
		</section>

		<p class="footnote">
			Update events ship from 2026-12-18 on, so ranges before that show launches only.
			<code>electron_launch</code> has carried <code>content_version</code> for far longer,
			which is what the release table reads.
		</p>
	</div>
</template>

<script setup>
import { ref, inject, onMounted, computed } from 'vue';

const { apiBase, authHeader, logout } = inject('adminAuth');

const RANGE_STORAGE_KEY = 'eise-admin-desktop-range';
// Shared with /admin/analytics so the site selection persists across pages.
const SITE_STORAGE_KEY = 'eise-admin-analytics-site';

const ranges = [
	{ key: 'today', label: 'Today' },
	{ key: '24h',   label: 'Last 24h' },
	{ key: '7d',    label: 'Last 7 days' },
	{ key: '30d',   label: 'Last 30 days' },
	{ key: 'all',   label: 'All time' },
	{ key: 'custom', label: 'Custom' },
];

function isoDate(d) {
	return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
const todayISO = isoDate(new Date());
const customFrom = ref(todayISO);
const customTo = ref(todayISO);

const sites = ref([]);
const siteId = ref('eise-electron');
const rangeKey = ref('30d');
const includeAdmin = ref(false);
const loading = ref(false);
const fetched = ref(false);
const error = ref('');

const daily = ref([]);      // [{ bucket_ts, event_name, count, installs }]
const releases = ref([]);
const failures = ref([]);

// Colours are the admin page's existing accent plus neutrals, not new brand
// values: this surface is internal and already green-on-grey.
const series = ref([
	{ key: 'launches',  label: 'Launches',       color: '#8CCF7E', on: true },
	{ key: 'installs',  label: 'Active installs', color: '#4a8fd4', on: true },
	{ key: 'new',       label: 'New installs',    color: '#7a5fc4', on: true },
	{ key: 'applied',   label: 'Updates applied', color: '#2a7a2a', on: true },
	{ key: 'failed',    label: 'Update failures', color: '#a33',    on: true },
]);
const activeSeries = computed(() => series.value.filter(s => s.on));

const EVENT_TO_SERIES = {
	electron_launch: 'launches',
	electron_first_launch: 'new',
	electron_update_applied: 'applied',
	electron_update_failed: 'failed',
};

// Pivot the per-event rows into one object per bucket.
const days = computed(() => {
	const byBucket = new Map();
	for (const row of daily.value) {
		const ts = Number(row.bucket_ts);
		if (!byBucket.has(ts)) {
			byBucket.set(ts, { ts, launches: 0, installs: 0, new: 0, applied: 0, failed: 0 });
		}
		const bucket = byBucket.get(ts);
		const key = EVENT_TO_SERIES[row.event_name];
		if (key) bucket[key] += Number(row.count) || 0;
		// Distinct installs only makes sense for launches; the update events are
		// a subset of launches and would double-count a machine.
		if (row.event_name === 'electron_launch') bucket.installs = Number(row.installs) || 0;
	}
	return [...byBucket.values()].sort((a, b) => a.ts - b.ts);
});

const totals = computed(() => {
	const t = { launches: 0, firstLaunches: 0, applied: 0, failed: 0, installs: 0 };
	for (const d of days.value) {
		t.launches += d.launches;
		t.firstLaunches += d.new;
		t.applied += d.applied;
		t.failed += d.failed;
	}
	// Installs across the whole range, not the sum of daily distincts.
	t.installs = releases.value.reduce((sum, r) => sum + (Number(r.installs) || 0), 0);
	return t;
});

// The newest release any install reports is the best available stand-in for
// "what is deployed": the admin page has no access to the live manifest.
const newestRelease = computed(() => {
	let newest = null;
	for (const r of releases.value) {
		if (r.content_version && (!newest || r.content_version > newest)) newest = r.content_version;
	}
	return newest;
});
function isBehind(version) {
	return !!newestRelease.value && version !== newestRelease.value;
}
const stuckInstalls = computed(() =>
	releases.value.filter(r => isBehind(r.content_version)).reduce((sum, r) => sum + (Number(r.installs) || 0), 0));

function calVer(iso) {
	const d = new Date(iso);
	if (Number.isNaN(d.getTime())) return String(iso).slice(0, 10);
	const pad = (n) => String(n).padStart(2, '0');
	return `${d.getFullYear()}.${pad(d.getMonth() + 1)}.${pad(d.getDate())}`;
}
function formatTs(ts) {
	return new Date(Number(ts)).toLocaleString(undefined, {
		month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit',
	});
}

/* ---- chart ---- */
const chartW = 900;
const chartH = 260;
const pad = { top: 12, right: 16, bottom: 28, left: 44 };

const yMax = computed(() => {
	let max = 0;
	for (const d of days.value) {
		for (const s of activeSeries.value) max = Math.max(max, d[s.key] || 0);
	}
	return max || 1;
});
function xAt(i) {
	const n = days.value.length;
	const span = chartW - pad.left - pad.right;
	return n <= 1 ? pad.left + span / 2 : pad.left + (i / (n - 1)) * span;
}
function yAt(v) {
	const span = chartH - pad.top - pad.bottom;
	return pad.top + span - (v / yMax.value) * span;
}
function points(key) {
	return days.value.map((d, i) => ({ x: xAt(i), y: yAt(d[key] || 0) }));
}
function linePath(key) {
	return points(key).map((p, i) => `${i === 0 ? 'M' : 'L'}${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ');
}
const yTicks = computed(() => {
	const steps = 4;
	return Array.from({ length: steps + 1 }, (_, i) => {
		const v = Math.round((yMax.value / steps) * i);
		return { y: yAt(v), label: String(v) };
	});
});
const xTicks = computed(() => {
	const n = days.value.length;
	if (!n) return [];
	const want = Math.min(6, n);
	const step = Math.max(1, Math.floor(n / want));
	const ticks = [];
	for (let i = 0; i < n; i += step) {
		ticks.push({
			x: xAt(i),
			label: new Date(days.value[i].ts).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }),
		});
	}
	return ticks;
});

/* ---- data ---- */
function currentRangeMs() {
	const now = Date.now();
	switch (rangeKey.value) {
		case 'today': { const d = new Date(); d.setHours(0, 0, 0, 0); return { from: d.getTime(), to: now }; }
		case '24h': return { from: now - 24 * 3600 * 1000, to: now };
		case '7d':  return { from: now - 7 * 24 * 3600 * 1000, to: now };
		case '30d': return { from: now - 30 * 24 * 3600 * 1000, to: now };
		case 'all': return { from: null, to: null };
		case 'custom': {
			if (!customFrom.value || !customTo.value) return { from: null, to: null };
			return {
				from: new Date(customFrom.value + 'T00:00:00').getTime(),
				to: new Date(customTo.value + 'T23:59:59.999').getTime(),
			};
		}
	}
	return { from: null, to: null };
}

function setRange(k) {
	rangeKey.value = k;
	try { localStorage.setItem(RANGE_STORAGE_KEY, JSON.stringify({ rangeKey: k })); } catch {}
	fetchAll();
}

async function fetchSites() {
	try {
		const res = await fetch(`${apiBase}/admin/analytics/sites`, {
			headers: { Authorization: authHeader.value },
			credentials: 'include',
		});
		if (res.status === 401) return logout();
		if (!res.ok) return;
		sites.value = (await res.json()).items || [];
		if (!sites.value.some(s => s.site_id === siteId.value) && sites.value.length) {
			sites.value = [{ site_id: 'eise-electron', events: 0 }, ...sites.value];
		}
	} catch {}
}

async function fetchAll() {
	if (!siteId.value) return;
	loading.value = true;
	error.value = '';
	try {
		const { from, to } = currentRangeMs();
		const params = new URLSearchParams();
		params.set('site_id', siteId.value);
		params.set('include_admin', includeAdmin.value ? '1' : '0');
		if (from != null && to != null) {
			params.set('from', String(from));
			params.set('to', String(to));
		}
		const res = await fetch(`${apiBase}/admin/analytics/desktop?${params.toString()}`, {
			headers: { Authorization: authHeader.value },
			credentials: 'include',
		});
		if (res.status === 401) return logout();
		if (!res.ok) throw new Error(`desktop failed (${res.status})`);
		const body = await res.json();
		daily.value = body.daily || [];
		releases.value = body.releases || [];
		failures.value = body.failures || [];
		fetched.value = true;
	} catch (e) {
		error.value = e.message;
	} finally {
		loading.value = false;
	}
}

onMounted(async () => {
	try {
		const saved = JSON.parse(localStorage.getItem(RANGE_STORAGE_KEY) || 'null');
		if (saved && ranges.some(r => r.key === saved.rangeKey)) rangeKey.value = saved.rangeKey;
		const savedSite = localStorage.getItem(SITE_STORAGE_KEY);
		if (savedSite === 'eise-electron') siteId.value = savedSite;
	} catch {}
	await fetchSites();
	await fetchAll();
});
</script>

<style scoped>
.controls {
	display: flex; align-items: flex-end; gap: 16px; flex-wrap: wrap; margin-bottom: 20px;
}
.control { display: flex; flex-direction: column; gap: 4px; }
.control label { font-size: 12px; color: #666; font-weight: bold; }
.control select {
	padding: 6px 10px; border: 1px solid #ccc; border-radius: 5px; font-size: 13px;
}
.range-buttons { display: flex; gap: 4px; flex-wrap: wrap; }
.range-buttons button {
	padding: 6px 12px; border: 1px solid #ccc; background: #fefefe; border-radius: 5px;
	font-size: 13px; cursor: pointer;
}
.range-buttons button.active {
	background: #8CCF7E; color: #111; font-weight: bold; border-color: #7ABF6E;
}
.date-inputs { display: flex; align-items: center; gap: 6px; }
.date-inputs input[type="date"] {
	padding: 5px 8px; border: 1px solid #ccc; border-radius: 5px; font-size: 13px;
}
.date-inputs span { color: #888; }
.btn-refresh {
	padding: 8px 16px; border: 1px solid #ccc; background: #fefefe; border-radius: 5px;
	font-size: 13px; cursor: pointer;
}
.admin-msg { background: #f5f5f5; padding: 12px 16px; border-radius: 6px; color: #555; margin-top: 16px; }
.admin-msg.error { background: #fee; color: #a33; }
.filter-callout {
	background: #f7f7f7; border-left: 3px solid #8CCF7E; padding: 10px 14px;
	border-radius: 4px; font-size: 13px; color: #333; margin-bottom: 16px; line-height: 1.5;
}

.stat-row { display: flex; gap: 12px; flex-wrap: wrap; margin-bottom: 20px; }
.stat-card {
	flex: 1 1 140px; border: 1px solid #eee; border-radius: 6px; padding: 10px 14px; background: #fafafa;
}
.stat-card.alarm { border-color: #e0b4b4; background: #fdf4f4; }
.stat-label { font-size: 11px; text-transform: uppercase; color: #555; font-weight: bold; }
.stat-value { font-size: 22px; font-weight: bold; color: #1a1a1a; margin: 2px 0; }
.stat-sub {
	font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
	font-size: 10px; color: #888;
}

.chart-section { margin-bottom: 24px; }
.chart-legend { display: flex; gap: 12px; flex-wrap: wrap; margin-bottom: 8px; }
.legend-item {
	display: flex; align-items: center; gap: 6px; border: 0; background: none;
	font-size: 12px; color: #333; cursor: pointer; padding: 2px 0;
}
.legend-item.off { opacity: 0.35; }
.legend-swatch { width: 10px; height: 10px; border-radius: 2px; display: inline-block; }
.chart-svg { max-width: 100%; }
.chart-grid { stroke: #eee; stroke-width: 1; }
.chart-axis-label { font-size: 10px; fill: #888; }
.chart-line { fill: none; stroke-width: 2; }

.stats-table { width: 100%; border-collapse: collapse; margin-top: 8px; }
.stats-table th, .stats-table td {
	text-align: left; padding: 8px 12px; border-bottom: 1px solid #eee; font-size: 13px;
}
.stats-table th {
	background: #f7f7f7; font-weight: bold; font-size: 11px;
	text-transform: uppercase; color: #555; vertical-align: bottom;
}
.stats-table tr.behind td.status { color: #a33; font-weight: bold; }
.mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
.event-handle {
	font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
	font-size: 10px; color: #888; margin-top: 2px;
}
h3 { margin: 24px 0 4px; font-size: 15px; }
.footnote { color: #666; font-size: 12px; margin: 4px 0 8px; line-height: 1.5; }
</style>
