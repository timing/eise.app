<template>
	<div>
		<div class="controls">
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

		<section class="stat-row">
			<div class="stat-card">
				<div class="stat-label">Download page</div>
				<div class="stat-value">{{ totals.pageSessions.toLocaleString() }}</div>
				<div class="stat-sub">sessions on /download</div>
			</div>
			<div class="stat-card">
				<div class="stat-label">Downloads</div>
				<div class="stat-value">{{ totals.downloads.toLocaleString() }}</div>
				<div class="stat-sub">download clicks</div>
			</div>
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

		<section v-if="funnel.length" class="funnel">
			<div v-for="(step, i) in funnel" :key="step.key" class="funnel-step">
				<div class="funnel-bar-wrap">
					<div class="funnel-bar" :style="{ width: step.pct + '%', background: step.color }"></div>
				</div>
				<div class="funnel-meta">
					<span class="funnel-label">{{ step.label }}</span>
					<span class="funnel-count">{{ step.value.toLocaleString() }}</span>
					<span v-if="i > 0" class="funnel-rate">{{ step.rate }}</span>
				</div>
			</div>
			<p class="funnel-note">
				Three independent counts, not a joined journey. The first two happen in a
				browser on <code>{{ downloadSite || 'the web site' }}</code>, the third
				inside the app on <code>{{ desktopSite || 'eise-electron' }}</code>, and
				nothing links one person's visit to their install. Read the percentages as
				a shape over time, not as a conversion rate for any individual.
			</p>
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
			<div class="chart-wrap" @mouseleave="dailyHoverIdx = null">
				<svg :width="chartW" :height="chartH" class="chart-svg" @mousemove="onDailyHover">
					<line v-for="(t, i) in yTicks" :key="'g' + i"
						:x1="pad.left" :x2="chartW - pad.right" :y1="t.y" :y2="t.y" class="chart-grid" />
					<text v-for="(t, i) in yTicks" :key="'yl' + i"
						:x="pad.left - 6" :y="t.y + 4" class="chart-axis-label" text-anchor="end">{{ t.label }}</text>
					<text v-for="(t, i) in xTicks" :key="'xl' + i"
						:x="t.x" :y="chartH - pad.bottom + 16" class="chart-axis-label" text-anchor="middle">{{ t.label }}</text>
					<line v-if="dailyHoverIdx !== null"
						:x1="xAt(dailyHoverIdx)" :x2="xAt(dailyHoverIdx)"
						:y1="pad.top" :y2="chartH - pad.bottom" class="chart-crosshair" />
					<path v-for="s in activeSeries" :key="s.key"
						:d="linePath(s.key)" class="chart-line" :style="{ stroke: s.color }" />
					<g v-for="s in activeSeries" :key="s.key + '-dots'">
						<circle v-for="(p, i) in points(s.key)" :key="i"
							:cx="p.x" :cy="p.y" :r="dailyHoverIdx === i ? 4 : 2.5" :style="{ fill: s.color }" />
					</g>
				</svg>
				<div v-if="dailyHoverIdx !== null && dailyHoverRows.length" class="chart-tooltip" :style="dailyTooltipStyle">
					<div class="tt-head">{{ dailyHoverLabel }}</div>
					<div v-for="row in dailyHoverRows" :key="row.key" class="tt-row">
						<span class="legend-swatch" :style="{ background: row.color }"></span>
						<span class="tt-label">
							{{ row.label }}
							<span v-if="row.sub" class="tt-sub">{{ row.sub }}</span>
						</span>
						<span class="tt-value">{{ row.value.toLocaleString() }}</span>
					</div>
				</div>
			</div>
		</section>
		<div v-else-if="!loading && fetched" class="admin-msg">
			No desktop events in this range.
		</div>
		<section v-if="adoptionBuckets.length" class="chart-section">
			<h3>Release adoption</h3>
			<p class="footnote">
				App opens per day, split by the release each one was running. A release
				rolls out as a wave: it appears, swells as installs pick it up, and the
				band under it drains. A band that never drains is installs the updater
				is not reaching. Releases are cut to their build DATE, since several
				bundles can go out on one day.
			</p>
			<div class="chart-legend">
				<span v-for="band in adoptionBands" :key="band.key" class="legend-item static">
					<span class="legend-swatch" :style="{ background: band.color }"></span>
					{{ band.label }}
				</span>
			</div>
			<div class="chart-wrap" @mouseleave="hoverIdx = null">
				<svg :width="chartW" :height="adoptionH" class="chart-svg"
					@mousemove="onAdoptionHover">
					<line v-for="(t, i) in adoptionYTicks" :key="'ag' + i"
						:x1="pad.left" :x2="chartW - pad.right" :y1="t.y" :y2="t.y" class="chart-grid" />
					<text v-for="(t, i) in adoptionYTicks" :key="'ayl' + i"
						:x="pad.left - 6" :y="t.y + 4" class="chart-axis-label" text-anchor="end">{{ t.label }}</text>
					<text v-for="(t, i) in adoptionXTicks" :key="'axl' + i"
						:x="t.x" :y="adoptionH - pad.bottom + 16" class="chart-axis-label" text-anchor="middle">{{ t.label }}</text>
					<!-- 2px of surface between bands, drawn as a stroke in the surface
					     colour rather than by insetting every path. -->
					<path v-for="band in adoptionBands" :key="band.key"
						:d="band.path" class="chart-band" :style="{ fill: band.color }" />
					<line v-if="hoverIdx !== null"
						:x1="adoptionX(hoverIdx)" :x2="adoptionX(hoverIdx)"
						:y1="pad.top" :y2="adoptionH - pad.bottom" class="chart-crosshair" />
				</svg>
				<div v-if="hoverIdx !== null && hoverRows.length" class="chart-tooltip" :style="tooltipStyle">
					<div class="tt-head">{{ hoverLabel }}</div>
					<div v-for="row in hoverRows" :key="row.key" class="tt-row">
						<span class="legend-swatch" :style="{ background: row.color }"></span>
						<span class="tt-label">{{ row.label }}</span>
						<span class="tt-value">{{ row.opens.toLocaleString() }}</span>
					</div>
					<div class="tt-row tt-total">
						<span class="tt-label">Total opens</span>
						<span class="tt-value">{{ hoverTotal.toLocaleString() }}</span>
					</div>
				</div>
			</div>
		</section>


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
			This page always combines both sites: page views and download clicks from
			<code>{{ downloadSite || 'eise-prod' }}</code>, everything after the install
			from <code>{{ desktopSite || 'eise-electron' }}</code>. There is no site
			selector because every other value answers "no data".
			A click is intent, not an install: it fires before the file finishes and one
			person can click twice.
		</p>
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

const ranges = [
	{ key: 'today', label: 'Today' },
	{ key: '24h',   label: 'Last 24h' },
	{ key: '7d',    label: 'Last 7 days' },
	{ key: '30d',   label: 'Last 30 days' },
	{ key: '90d',   label: 'Last 90 days' },
	{ key: 'custom', label: 'Custom' },
];

function isoDate(d) {
	return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
const todayISO = isoDate(new Date());
const customFrom = ref(todayISO);
const customTo = ref(todayISO);

const rangeKey = ref('30d');
const includeAdmin = ref(false);
const loading = ref(false);
const fetched = ref(false);
const error = ref('');

const daily = ref([]);      // [{ bucket_ts, event_name, count, installs }]
const downloads = ref([]);  // [{ bucket_ts, count, sessions }] - from the WEB site
const pageViews = ref([]);  // [{ bucket_ts, count, sessions }] - /download, WEB site
const downloadSite = ref('');
const desktopSite = ref('');
const adoption = ref([]);   // [{ bucket_ts, release_date, opens, installs }]
const releases = ref([]);
const failures = ref([]);

// Colours are the admin page's existing accent plus neutrals, not new brand
// values: this surface is internal and already green-on-grey. Downloads get the
// one off-ramp hue because they are the only series from a different site.
const series = ref([
	{ key: 'pageViews', label: 'Download page',  color: '#666',    on: true },
	{ key: 'downloads', label: 'Downloads',      color: '#c98a1e', on: true },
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
	const bucketAt = (ts) => {
		if (!byBucket.has(ts)) {
			byBucket.set(ts, { ts, launches: 0, installs: 0, new: 0, applied: 0, failed: 0, downloads: 0, downloadSessions: 0, pageViews: 0, pageSessions: 0 });
		}
		return byBucket.get(ts);
	};
	for (const row of daily.value) {
		const bucket = bucketAt(Number(row.bucket_ts));
		const key = EVENT_TO_SERIES[row.event_name];
		if (key) bucket[key] += Number(row.count) || 0;
		// Distinct installs only makes sense for launches; the update events are
		// a subset of launches and would double-count a machine.
		if (row.event_name === 'electron_launch') bucket.installs = Number(row.installs) || 0;
	}
	// Downloads come from the web site, so a day can have downloads and no
	// desktop events at all - it has to be able to create its own bucket.
	for (const row of downloads.value) {
		const bucket = bucketAt(Number(row.bucket_ts));
		bucket.downloads += Number(row.count) || 0;
		bucket.downloadSessions += Number(row.sessions) || 0;
	}
	// Likewise, a day can have people reading /download and downloading nothing,
	// which is exactly the day worth seeing.
	for (const row of pageViews.value) {
		const bucket = bucketAt(Number(row.bucket_ts));
		bucket.pageViews += Number(row.count) || 0;
		bucket.pageSessions += Number(row.sessions) || 0;
	}
	return [...byBucket.values()].sort((a, b) => a.ts - b.ts);
});

const totals = computed(() => {
	const t = { launches: 0, firstLaunches: 0, applied: 0, failed: 0, installs: 0,
		downloads: 0, pageViews: 0, pageSessions: 0 };
	for (const d of days.value) {
		t.launches += d.launches;
		t.firstLaunches += d.new;
		t.applied += d.applied;
		t.failed += d.failed;
		t.downloads += d.downloads;
		t.pageViews += d.pageViews;
		// Summing daily distinct sessions over-counts anyone who came back on a
		// later day. A session is already same-day, so the error is small and it
		// beats a visit count, which over-counts far harder.
		t.pageSessions += d.pageSessions;
	}
	// Installs across the whole range, not the sum of daily distincts.
	t.installs = releases.value.reduce((sum, r) => sum + (Number(r.installs) || 0), 0);
	return t;
});

// Three stages, widest first. Bars are scaled against the first stage, so the
// picture is "how much survives each step" rather than three bars of equal
// length. Stages are counted on different site ids and cannot be joined per
// person; the note under the funnel says so rather than leaving it implied.
const funnel = computed(() => {
	const steps = [
		{ key: 'page',      label: 'Visited /download', value: totals.value.pageSessions, color: '#666' },
		{ key: 'download',  label: 'Clicked a download', value: totals.value.downloads,   color: '#c98a1e' },
		{ key: 'installed', label: 'Started the app',    value: totals.value.firstLaunches, color: '#7a5fc4' },
	];
	const top = steps[0].value;
	if (!top && !steps.some(st => st.value)) return [];
	return steps.map((st, i) => ({
		...st,
		pct: top ? Math.max(1, Math.round((st.value / top) * 100)) : (st.value ? 100 : 0),
		rate: i === 0 || !steps[i - 1].value
			? ''
			: `${Math.round((st.value / steps[i - 1].value) * 100)}% of previous`,
	}));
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

/* hover on the daily chart */

// Shared by both charts: the svg is width-capped by CSS, so map the pointer
// through its RENDERED width rather than assuming screen pixels equal viewBox
// units, then snap to the nearest bucket.
function hoverIndexFromEvent(e, n) {
	if (!n) return null;
	const rect = e.currentTarget.getBoundingClientRect();
	const x = ((e.clientX - rect.left) / rect.width) * chartW;
	const span = chartW - pad.left - pad.right;
	const t = n <= 1 ? 0 : (x - pad.left) / span;
	return Math.min(n - 1, Math.max(0, Math.round(t * (n - 1))));
}

const dailyHoverIdx = ref(null);
function onDailyHover(e) {
	const idx = hoverIndexFromEvent(e, days.value.length);
	if (idx !== null) dailyHoverIdx.value = idx;
}
const dailyHoverDay = computed(() =>
	dailyHoverIdx.value === null ? null : days.value[dailyHoverIdx.value] || null);
const dailyHoverLabel = computed(() => {
	const d = dailyHoverDay.value;
	return d ? new Date(d.ts).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) : '';
});
// Only the series currently drawn: a hidden line has no value to report.
const dailyHoverRows = computed(() => {
	const d = dailyHoverDay.value;
	if (!d) return [];
	return activeSeries.value.map(serie => ({
		key: serie.key,
		label: serie.label,
		color: serie.color,
		value: d[serie.key] || 0,
		// Clicks are intent, not people; the distinct-session count is the
		// closer "how many" and is worth carrying next to it.
		sub: serie.key === 'downloads' && d.downloadSessions
			? `${d.downloadSessions.toLocaleString()} sessions` : '',
	}));
});
const dailyTooltipStyle = computed(() => {
	if (dailyHoverIdx.value === null) return {};
	const x = xAt(dailyHoverIdx.value);
	return {
		left: `${(x / chartW) * 100}%`,
		transform: x > chartW / 2 ? 'translateX(calc(-100% - 12px))' : 'translateX(12px)',
	};
});

/* ---- release adoption (stacked wave) ---- */

// An ordinal ramp, not categorical hues: releases have an order, so the colour
// carries it. One hue, even OKLCH lightness steps, newest = darkest, which is
// also the most prominent band on this white page. Validated with the dataviz
// skill's checker (monotone L, adjacent dL >= 0.06, light end 2.20:1 on white).
const ADOPTION_RAMP = ['#004602', '#135d1d', '#2f7434', '#478d4b', '#60a563'];
const OLDER_COLOR = '#78bf7b';
const adoptionH = 300;

// Every bucket present, so a day where only one release launched still gets a
// slot and the wave keeps a true time axis.
const adoptionBuckets = computed(() =>
	[...new Set(adoption.value.map(r => Number(r.bucket_ts)))].sort((a, b) => a - b));

// opens[bucket][release] -> number
const adoptionGrid = computed(() => {
	const grid = new Map();
	for (const row of adoption.value) {
		const ts = Number(row.bucket_ts);
		if (!grid.has(ts)) grid.set(ts, new Map());
		const key = row.release_date || 'bundled';
		grid.get(ts).set(key, (grid.get(ts).get(key) || 0) + (Number(row.opens) || 0));
	}
	return grid;
});

// Newest releases get their own band; everything older folds into one. Folding
// by recency rather than by size on purpose: the tail here is old installs,
// and a straggler release does not deserve a hue of its own.
const adoptionKeys = computed(() => {
	const totals = new Map();
	for (const row of adoption.value) {
		const key = row.release_date || 'bundled';
		totals.set(key, (totals.get(key) || 0) + (Number(row.opens) || 0));
	}
	// 'bundled' (no manifest) is the oldest thing there is: it predates the
	// updater writing one at all.
	const sorted = [...totals.keys()].sort((a, b) => {
		if (a === 'bundled') return 1;
		if (b === 'bundled') return -1;
		return b.localeCompare(a);
	});
	return { named: sorted.slice(0, ADOPTION_RAMP.length), older: sorted.slice(ADOPTION_RAMP.length) };
});

const adoptionTotals = computed(() =>
	adoptionBuckets.value.map((ts) => {
		const cell = adoptionGrid.value.get(ts);
		let total = 0;
		if (cell) for (const v of cell.values()) total += v;
		return total;
	}));
const adoptionMax = computed(() => Math.max(1, ...adoptionTotals.value));

function adoptionX(i) {
	const n = adoptionBuckets.value.length;
	const span = chartW - pad.left - pad.right;
	return n <= 1 ? pad.left + span / 2 : pad.left + (i / (n - 1)) * span;
}
function adoptionY(v) {
	const span = adoptionH - pad.top - pad.bottom;
	return pad.top + span - (v / adoptionMax.value) * span;
}

/** Opens for one band in one bucket. The 'older' band sums its whole tail. */
function bandOpens(key, ts) {
	const cell = adoptionGrid.value.get(ts);
	if (!cell) return 0;
	if (key !== '__older__') return cell.get(key) || 0;
	let sum = 0;
	for (const k of adoptionKeys.value.older) sum += cell.get(k) || 0;
	return sum;
}

function releaseLabel(key) {
	return key === 'bundled' ? 'bundled' : calVer(key);
}

// Bottom band is the newest release: it is the one being read, and the bottom
// of a stack is the only place a value can be read off the axis directly.
const adoptionBands = computed(() => {
	const buckets = adoptionBuckets.value;
	if (!buckets.length) return [];
	const bands = adoptionKeys.value.named.map((key, i) => ({
		key, label: releaseLabel(key), color: ADOPTION_RAMP[i],
	}));
	if (adoptionKeys.value.older.length) {
		bands.push({ key: '__older__', label: `Older (${adoptionKeys.value.older.length})`, color: OLDER_COLOR });
	}
	const floors = buckets.map(() => 0);
	return bands.map((band) => {
		const tops = buckets.map((ts, i) => floors[i] + bandOpens(band.key, ts));
		const upper = tops.map((v, i) => `${adoptionX(i).toFixed(1)},${adoptionY(v).toFixed(1)}`);
		const lower = floors.map((v, i) => `${adoptionX(i).toFixed(1)},${adoptionY(v).toFixed(1)}`).reverse();
		const path = `M${upper.join(' L')} L${lower.join(' L')} Z`;
		for (let i = 0; i < floors.length; i++) floors[i] = tops[i];
		return { ...band, path };
	});
});

const adoptionYTicks = computed(() => {
	const steps = 4;
	return Array.from({ length: steps + 1 }, (_, i) => {
		const v = Math.round((adoptionMax.value / steps) * i);
		return { y: adoptionY(v), label: String(v) };
	});
});
const adoptionXTicks = computed(() => {
	const n = adoptionBuckets.value.length;
	if (!n) return [];
	const step = Math.max(1, Math.floor(n / Math.min(6, n)));
	const ticks = [];
	for (let i = 0; i < n; i += step) {
		ticks.push({
			x: adoptionX(i),
			label: new Date(adoptionBuckets.value[i]).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }),
		});
	}
	return ticks;
});

/* hover */
const hoverIdx = ref(null);
function onAdoptionHover(e) {
	const idx = hoverIndexFromEvent(e, adoptionBuckets.value.length);
	if (idx !== null) hoverIdx.value = idx;
}
const hoverLabel = computed(() => {
	if (hoverIdx.value === null) return '';
	return new Date(adoptionBuckets.value[hoverIdx.value])
		.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
});
// Topmost band first, so the tooltip reads in the same order the stack does.
const hoverRows = computed(() => {
	if (hoverIdx.value === null) return [];
	const ts = adoptionBuckets.value[hoverIdx.value];
	return adoptionBands.value
		.map(b => ({ key: b.key, label: b.label, color: b.color, opens: bandOpens(b.key, ts) }))
		.filter(r => r.opens > 0)
		.reverse();
});
const hoverTotal = computed(() => hoverRows.value.reduce((sum, r) => sum + r.opens, 0));
const tooltipStyle = computed(() => {
	if (hoverIdx.value === null) return {};
	const x = adoptionX(hoverIdx.value);
	const pastMiddle = x > chartW / 2;
	return {
		left: `${(x / chartW) * 100}%`,
		transform: pastMiddle ? 'translateX(calc(-100% - 12px))' : 'translateX(12px)',
	};
});

/* ---- data ---- */
function currentRangeMs() {
	const now = Date.now();
	switch (rangeKey.value) {
		case 'today': { const d = new Date(); d.setHours(0, 0, 0, 0); return { from: d.getTime(), to: now }; }
		case '24h': return { from: now - 24 * 3600 * 1000, to: now };
		case '7d':  return { from: now - 7 * 24 * 3600 * 1000, to: now };
		case '30d': return { from: now - 30 * 24 * 3600 * 1000, to: now };
		case '90d': return { from: now - 90 * 24 * 3600 * 1000, to: now };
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

async function fetchAll() {
	loading.value = true;
	error.value = '';
	try {
		const { from, to } = currentRangeMs();
		const params = new URLSearchParams();
		// No site_id: the route pins both sites itself, because the funnel spans
		// eise-prod and eise-electron and no single value answers it.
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
		downloads.value = body.downloads || [];
		pageViews.value = body.page_views || [];
		downloadSite.value = body.download_site_id || '';
		desktopSite.value = body.site_id || '';
		adoption.value = body.adoption || [];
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
	} catch {}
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

/* Grid rather than wrapping flex: with an odd card count the last row of a
   flex wrap stretches its one or two survivors across the full width, which
   reads as emphasis the numbers have not earned. auto-fit keeps every card the
   same size however many there are. */
.stat-row {
	display: grid; gap: 12px; margin-bottom: 20px;
	grid-template-columns: repeat(auto-fit, minmax(150px, 1fr));
}
.stat-card {
	border: 1px solid #eee; border-radius: 6px; padding: 10px 14px; background: #fafafa;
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
.chart-band { stroke: #fff; stroke-width: 2; stroke-linejoin: round; }
.chart-crosshair { stroke: #888; stroke-width: 1; stroke-dasharray: 3 3; pointer-events: none; }
.chart-wrap { position: relative; }
.chart-tooltip {
	position: absolute; top: 12px; pointer-events: none;
	background: #fff; border: 1px solid #ddd; border-radius: 6px;
	box-shadow: 0 4px 14px rgba(0, 0, 0, 0.12);
	padding: 8px 10px; font-size: 12px; min-width: 150px; z-index: 2;
}
.tt-head { font-weight: bold; margin-bottom: 6px; color: #333; }
.tt-row { display: flex; align-items: center; gap: 6px; line-height: 1.7; color: #555; }
.tt-label { flex: 1 1 auto; }
.tt-value { font-variant-numeric: tabular-nums; color: #111; }
.tt-total { border-top: 1px solid #eee; margin-top: 4px; padding-top: 4px; font-weight: bold; }
.tt-sub { color: #888; font-size: 11px; margin-left: 4px; }
.legend-item.static { cursor: default; }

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

/* Funnel. Greys and borders match .stat-card above; the bar fills reuse the
   chart series colours so a stage reads the same in both places. */
.funnel {
	border: 1px solid #eee; border-radius: 6px; background: #fafafa;
	padding: 14px 16px; margin-bottom: 20px;
}
.funnel-step + .funnel-step { margin-top: 10px; }
.funnel-bar-wrap {
	background: #eee; border-radius: 3px; height: 10px; overflow: hidden;
}
.funnel-bar { height: 100%; border-radius: 3px; transition: width 180ms ease; }
.funnel-meta {
	display: flex; align-items: baseline; gap: 8px; margin-top: 4px;
	font-size: 12px; color: #555;
}
.funnel-label { font-weight: bold; }
.funnel-count { color: #1a1a1a; font-weight: bold; }
.funnel-rate {
	margin-left: auto; color: #666;
	font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
}
.funnel-note { color: #666; font-size: 12px; margin: 12px 0 0; line-height: 1.5; }
</style>
