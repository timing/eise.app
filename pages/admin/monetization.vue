<template>
	<div>
		<div class="controls">
			<div class="control">
				<label>Site</label>
				<select v-model="siteId" @change="onSiteChange">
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

		<section class="stat-row">
			<div class="stat-card">
				<div class="stat-label">Donate clicks</div>
				<div class="stat-value">{{ totals.clicks.toLocaleString() }}</div>
				<div class="stat-sub">click_ext → {{ donateHost }}</div>
			</div>
			<div class="stat-card">
				<div class="stat-label">People clicking</div>
				<div class="stat-value">{{ totals.click_visitors.toLocaleString() }}</div>
				<div class="stat-sub">distinct visitors</div>
			</div>
			<div class="stat-card">
				<div class="stat-label">Click rate</div>
				<div class="stat-value">{{ clickRate }}</div>
				<div class="stat-sub">of {{ totals.visitors.toLocaleString() }} visitors</div>
			</div>
			<div class="stat-card">
				<div class="stat-label">After a stack</div>
				<div class="stat-value">{{ totals.after_stack_sessions.toLocaleString() }}</div>
				<div class="stat-sub">{{ shareOfClickSessions(totals.after_stack_sessions) }} of clicking sessions</div>
			</div>
			<div class="stat-card">
				<div class="stat-label">After an export</div>
				<div class="stat-value">{{ totals.after_export_sessions.toLocaleString() }}</div>
				<div class="stat-sub">{{ shareOfClickSessions(totals.after_export_sessions) }} of clicking sessions</div>
			</div>
		</section>

		<section v-if="buckets.length" class="chart-section">
			<h3>Donate clicks per day</h3>
			<p class="footnote">
				Clicks on a link to {{ donateHost }}, by the day they happened. A click is
				not a donation: what people pay is only visible on Buy Me a Coffee itself,
				which reports nothing back here. Hover a day for the visitor count behind it.
			</p>
			<div class="chart-wrap" @mouseleave="hoverIdx = null">
				<svg :width="chartW" :height="chartH" class="chart-svg">
					<line v-for="(t, i) in yTicks" :key="'g' + i"
						:x1="pad.left" :x2="chartW - pad.right" :y1="t.y" :y2="t.y" class="chart-grid" />
					<text v-for="(t, i) in yTicks" :key="'yl' + i"
						:x="pad.left - 6" :y="t.y + 4" class="chart-axis-label" text-anchor="end">{{ t.label }}</text>
					<text v-for="(t, i) in xTicks" :key="'xl' + i"
						:x="t.x" :y="chartH - pad.bottom + 16" class="chart-axis-label" text-anchor="middle">{{ t.label }}</text>
					<path v-for="(b, i) in buckets" :key="'bar' + i"
						:d="barPath(i)" class="chart-bar" />
					<!-- Full-height slots, so a one-click day is as easy to hover as a
					     busy one and an empty day still answers "how many visitors". -->
					<rect v-for="(b, i) in buckets" :key="'hit' + i"
						:x="slotX(i)" :y="pad.top" :width="slotW" :height="chartH - pad.top - pad.bottom"
						class="chart-hit" @mouseenter="hoverIdx = i" />
					<rect v-if="hoverIdx !== null"
						:x="slotX(hoverIdx)" :y="pad.top" :width="slotW" :height="chartH - pad.top - pad.bottom"
						class="chart-hover-band" />
				</svg>
				<div v-if="hoverIdx !== null" class="chart-tooltip" :style="tooltipStyle">
					<div class="tt-head">{{ longLabel(buckets[hoverIdx].ts) }}</div>
					<div class="tt-row">
						<span class="tt-label">Donate clicks</span>
						<span class="tt-value">{{ buckets[hoverIdx].clicks.toLocaleString() }}</span>
					</div>
					<div class="tt-row">
						<span class="tt-label">Visitors</span>
						<span class="tt-value">{{ buckets[hoverIdx].visitors.toLocaleString() }}</span>
					</div>
					<div class="tt-row">
						<span class="tt-label">Rate</span>
						<span class="tt-value">{{ dayRate(buckets[hoverIdx]) }}</span>
					</div>
				</div>
			</div>
		</section>
		<div v-else-if="!loading && fetched" class="admin-msg">
			No traffic in this range.
		</div>

		<section v-if="byPath.length">
			<h3>Where people click from</h3>
			<p class="footnote">
				The page the click happened on. This is as precise as the data gets: a page
				can carry several links to the same URL (the header button, the footer, the
				export modal), and they all record the same click, so a page is a placement
				only where it holds one link.
			</p>
			<table class="stats-table">
				<thead>
					<tr>
						<th>Page</th>
						<th>Clicks</th>
						<th>Sessions</th>
						<th>Share</th>
					</tr>
				</thead>
				<tbody>
					<tr v-for="row in byPath" :key="row.path">
						<td class="mono">{{ row.path || '(none)' }}</td>
						<td>{{ Number(row.clicks).toLocaleString() }}</td>
						<td>{{ Number(row.sessions).toLocaleString() }}</td>
						<td class="share-cell">
							<span class="share-bar" :style="{ width: sharePct(row.clicks) }"></span>
							<span class="share-text">{{ shareOfClicks(row.clicks) }}</span>
						</td>
					</tr>
				</tbody>
			</table>
		</section>

		<section v-if="recent.length">
			<h3>Recent clicks</h3>
			<table class="stats-table">
				<thead>
					<tr>
						<th>When</th>
						<th>Page</th>
						<th>Came from</th>
						<th>Target</th>
					</tr>
				</thead>
				<tbody>
					<tr v-for="(row, i) in recent" :key="i">
						<td class="mono">{{ formatTs(row.ts) }}</td>
						<td class="mono">{{ row.path || '—' }}</td>
						<td class="mono">{{ row.referrer_host || 'direct' }}</td>
						<td class="mono">{{ row.url }}</td>
					</tr>
				</tbody>
			</table>
		</section>

		<p class="footnote">
			The desktop app reports under <code>eise-electron</code>, the website under
			<code>eise-prod</code>; switch sites above to see one or the other. The pricing
			poll from /download lives on the Analytics tab.
		</p>
	</div>
</template>

<script setup>
import { ref, inject, onMounted, computed } from 'vue';

const { apiBase, authHeader, logout } = inject('adminAuth');

const RANGE_STORAGE_KEY = 'eise-admin-monetization-range';
// Shared with /admin/analytics so the site selection persists across pages.
const SITE_STORAGE_KEY = 'eise-admin-analytics-site';

const ranges = [
	{ key: 'today', label: 'Today' },
	{ key: '24h',   label: 'Last 24h' },
	{ key: '7d',    label: 'Last 7 days' },
	{ key: '30d',   label: 'Last 30 days' },
	{ key: '90d',   label: 'Last 90 days' },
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
const siteId = ref('eise-prod');
const rangeKey = ref('30d');
const includeAdmin = ref(false);
const loading = ref(false);
const fetched = ref(false);
const error = ref('');

const daily = ref([]);
const visitorsDaily = ref([]);
const byPath = ref([]);
const recent = ref([]);
const donateHost = ref('buymeacoffee.com');
const EMPTY_TOTALS = {
	visitors: 0, sessions: 0, clicks: 0, click_sessions: 0, click_visitors: 0,
	after_stack_sessions: 0, after_export_sessions: 0,
};
const totals = ref(EMPTY_TOTALS);

const clickRate = computed(() => {
	if (!totals.value.visitors) return '—';
	return pct(totals.value.click_visitors / totals.value.visitors);
});
function shareOfClickSessions(n) {
	if (!totals.value.click_sessions) return '—';
	return pct(n / totals.value.click_sessions);
}
function shareOfClicks(n) {
	if (!totals.value.clicks) return '—';
	return pct(Number(n) / totals.value.clicks);
}
// Bar length against the busiest page, in pixels, so the track is the same
// width whatever the column ends up being.
const SHARE_BAR_PX = 120;
function sharePct(n) {
	const max = Math.max(1, ...byPath.value.map(r => Number(r.clicks) || 0));
	return `${(((Number(n) || 0) / max) * SHARE_BAR_PX).toFixed(1)}px`;
}
// Donation clicks run well under 1% of visitors, so a whole percent rounds
// most days to "0%". One decimal keeps a change visible.
function pct(fraction) {
	if (!fraction) return '0%';
	return `${(fraction * 100).toFixed(fraction < 0.1 ? 1 : 0)}%`;
}
function dayRate(b) {
	if (!b.visitors) return '—';
	return pct(b.clicks / b.visitors);
}
function formatTs(ts) {
	return new Date(Number(ts)).toLocaleString(undefined, {
		month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit',
	});
}
function longLabel(ts) {
	return new Date(Number(ts)).toLocaleDateString(undefined, {
		weekday: 'short', month: 'short', day: 'numeric',
	});
}

// The time axis comes from the visitor rows, not the click rows: days with no
// donation click are the interesting ones and have to keep their slot.
const buckets = computed(() => {
	const byTs = new Map();
	for (const row of visitorsDaily.value) {
		byTs.set(Number(row.bucket_ts), {
			ts: Number(row.bucket_ts), clicks: 0, sessions: 0,
			visitors: Number(row.visitors) || 0,
		});
	}
	for (const row of daily.value) {
		const ts = Number(row.bucket_ts);
		const slot = byTs.get(ts) || { ts, clicks: 0, sessions: 0, visitors: 0 };
		slot.clicks = Number(row.clicks) || 0;
		slot.sessions = Number(row.sessions) || 0;
		byTs.set(ts, slot);
	}
	return [...byTs.values()].sort((a, b) => a.ts - b.ts);
});

/* ---- chart ---- */
const chartW = 900;
const chartH = 260;
const pad = { top: 12, right: 16, bottom: 28, left: 44 };

const plotW = chartW - pad.left - pad.right;
const plotH = computed(() => chartH - pad.top - pad.bottom);
const slotW = computed(() => plotW / Math.max(1, buckets.value.length));
// 2px of surface between bars, and never wider than a stubby column.
const barW = computed(() => Math.max(2, Math.min(28, slotW.value - 2)));

// Clicks are whole numbers, so the axis steps in whole numbers too: a peak of
// 7 becomes 0-2-4-6-8 rather than 0-2-3.5-5.25-7 rounded to uneven labels.
const Y_STEPS = 4;
const yStep = computed(() => Math.ceil(Math.max(1, ...buckets.value.map(b => b.clicks)) / Y_STEPS));
const yMax = computed(() => yStep.value * Y_STEPS);
function slotX(i) { return pad.left + i * slotW.value; }
function barX(i) { return slotX(i) + (slotW.value - barW.value) / 2; }
function yAt(v) { return pad.top + plotH.value - (v / yMax.value) * plotH.value; }

// Rounded at the value end only, square on the baseline. Below 4px of height
// the radius is clamped to the bar so a 1-click day keeps a flat top edge
// rather than turning into a lens.
function barPath(i) {
	const b = buckets.value[i];
	if (!b.clicks) return '';
	const x = barX(i);
	const w = barW.value;
	const yTop = yAt(b.clicks);
	const yBase = pad.top + plotH.value;
	const r = Math.min(4, w / 2, yBase - yTop);
	return `M${x.toFixed(1)},${yBase.toFixed(1)}`
		+ ` V${(yTop + r).toFixed(1)}`
		+ ` A${r},${r} 0 0 1 ${(x + r).toFixed(1)},${yTop.toFixed(1)}`
		+ ` H${(x + w - r).toFixed(1)}`
		+ ` A${r},${r} 0 0 1 ${(x + w).toFixed(1)},${(yTop + r).toFixed(1)}`
		+ ` V${yBase.toFixed(1)} Z`;
}

const yTicks = computed(() =>
	Array.from({ length: Y_STEPS + 1 }, (_, i) => {
		const v = yStep.value * i;
		return { y: yAt(v), label: String(v) };
	}));
const xTicks = computed(() => {
	const n = buckets.value.length;
	if (!n) return [];
	const step = Math.max(1, Math.floor(n / Math.min(6, n)));
	const ticks = [];
	for (let i = 0; i < n; i += step) {
		ticks.push({
			x: slotX(i) + slotW.value / 2,
			label: new Date(buckets.value[i].ts).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }),
		});
	}
	return ticks;
});

const hoverIdx = ref(null);
const tooltipStyle = computed(() => {
	if (hoverIdx.value === null) return {};
	const x = slotX(hoverIdx.value) + slotW.value / 2;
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
		// Explicitly from the epoch: leaving from/to off makes the API fall back
		// to its 30-day default, which is what "All time" must not mean.
		case 'all': return { from: 0, to: now };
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

function onSiteChange() {
	try { localStorage.setItem(SITE_STORAGE_KEY, siteId.value); } catch {}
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
		if (sites.value.length && !sites.value.some(s => s.site_id === siteId.value)) {
			siteId.value = sites.value[0].site_id;
		}
	} catch {}
}

async function fetchAll() {
	if (!siteId.value) return;
	loading.value = true;
	error.value = '';
	hoverIdx.value = null;
	try {
		const { from, to } = currentRangeMs();
		const params = new URLSearchParams();
		params.set('site_id', siteId.value);
		params.set('include_admin', includeAdmin.value ? '1' : '0');
		if (from != null && to != null) {
			params.set('from', String(from));
			params.set('to', String(to));
		}
		const res = await fetch(`${apiBase}/admin/analytics/monetization?${params.toString()}`, {
			headers: { Authorization: authHeader.value },
			credentials: 'include',
		});
		if (res.status === 401) return logout();
		if (!res.ok) throw new Error(`monetization failed (${res.status})`);
		const body = await res.json();
		daily.value = body.daily || [];
		visitorsDaily.value = body.visitors || [];
		byPath.value = body.by_path || [];
		recent.value = body.recent || [];
		totals.value = body.totals || EMPTY_TOTALS;
		donateHost.value = body.donate_host || donateHost.value;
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
		if (savedSite) siteId.value = savedSite;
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

.stat-row { display: flex; gap: 12px; flex-wrap: wrap; margin-bottom: 20px; }
.stat-card {
	flex: 1 1 140px; border: 1px solid #eee; border-radius: 6px; padding: 10px 14px; background: #fafafa;
}
.stat-label { font-size: 11px; text-transform: uppercase; color: #555; font-weight: bold; }
.stat-value { font-size: 22px; font-weight: bold; color: #1a1a1a; margin: 2px 0; }
.stat-sub {
	font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
	font-size: 10px; color: #888;
}

.chart-section { margin-bottom: 24px; }
.chart-svg { max-width: 100%; }
.chart-grid { stroke: #eee; stroke-width: 1; }
.chart-axis-label { font-size: 10px; fill: #888; }
/* The admin green reads as decoration at #8CCF7E; the bars carry the data, so
   they take the darker step the desktop adoption ramp already uses. */
.chart-bar { fill: #2f7434; }
.chart-hit { fill: transparent; }
.chart-hover-band { fill: rgba(47, 116, 52, 0.07); pointer-events: none; }
/* Pinned to the svg's own width: the tooltip is positioned as a percentage
   of the chart, so a container wider than the chart would push it off to the
   side of the plot it is annotating. */
.chart-wrap { position: relative; width: min(100%, 900px); }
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

.stats-table { width: 100%; border-collapse: collapse; margin-top: 8px; }
.stats-table th, .stats-table td {
	text-align: left; padding: 8px 12px; border-bottom: 1px solid #eee; font-size: 13px;
}
.stats-table th {
	background: #f7f7f7; font-weight: bold; font-size: 11px;
	text-transform: uppercase; color: #555; vertical-align: bottom;
}
.share-cell { position: relative; white-space: nowrap; }
.share-bar {
	display: inline-block; height: 8px; border-radius: 2px;
	background: #8CCF7E; vertical-align: middle; margin-right: 8px;
}
.share-text { font-variant-numeric: tabular-nums; color: #555; }
.mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
h3 { margin: 24px 0 4px; font-size: 15px; }
.footnote { color: #666; font-size: 12px; margin: 4px 0 8px; line-height: 1.5; }
</style>
