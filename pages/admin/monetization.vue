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
				which reports nothing back here. Each bar stacks the desktop app on top of
				the website. Hover a day for the visitor count behind it.
			</p>
			<div class="chart-legend">
				<span v-for="s in SURFACES" :key="s.id" class="legend-item">
					<span class="legend-swatch" :class="s.className"></span>{{ s.label }}
				</span>
			</div>
			<div class="chart-wrap" @mouseleave="hoverIdx = null">
				<svg :width="chartW" :height="chartH" class="chart-svg">
					<line v-for="(t, i) in yTicks" :key="'g' + i"
						:x1="pad.left" :x2="chartW - pad.right" :y1="t.y" :y2="t.y" class="chart-grid" />
					<text v-for="(t, i) in yTicks" :key="'yl' + i"
						:x="pad.left - 6" :y="t.y + 4" class="chart-axis-label" text-anchor="end">{{ t.label }}</text>
					<text v-for="(t, i) in xTicks" :key="'xl' + i"
						:x="t.x" :y="chartH - pad.bottom + 16" class="chart-axis-label" text-anchor="middle">{{ t.label }}</text>
					<path v-for="seg in barShapes" :key="seg.key"
						:d="seg.d" class="chart-bar" :class="seg.className" />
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
					<div v-for="s in SURFACES" :key="s.id" class="tt-row">
						<span class="legend-swatch" :class="s.className"></span>
						<span class="tt-label">{{ s.label }}</span>
						<span class="tt-value">{{ (buckets[hoverIdx].bySite[s.id] || 0).toLocaleString() }}</span>
					</div>
					<div class="tt-row tt-total">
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
				only where it holds one link. The website and the desktop app share their
				routes, so each one is listed per surface.
			</p>
			<table class="stats-table">
				<thead>
					<tr>
						<th>Page</th>
						<th>Where</th>
						<th>Clicks</th>
						<th>Sessions</th>
						<th>Share</th>
					</tr>
				</thead>
				<tbody>
					<tr v-for="row in byPath" :key="row.site_id + row.path">
						<td class="mono">{{ row.path || '(none)' }}</td>
						<td>{{ surfaceLabel(row.site_id) }}</td>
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
						<th>Where</th>
						<th>Page</th>
						<th>Came from</th>
						<th>Target</th>
					</tr>
				</thead>
				<tbody>
					<tr v-for="(row, i) in recent" :key="i">
						<td class="mono">{{ formatTs(row.ts) }}</td>
						<td>{{ surfaceLabel(row.site_id) }}</td>
						<td class="mono">{{ row.path || '—' }}</td>
						<td class="mono">{{ row.referrer_host || 'direct' }}</td>
						<td class="mono">{{ row.url }}</td>
					</tr>
				</tbody>
			</table>
		</section>

		<p class="footnote">
			Everything on this page counts the website (<code>eise-prod</code>) and the
			desktop app (<code>eise-electron</code>) together: a coffee is a coffee
			wherever the link was clicked. The pricing poll from /download lives on the
			Analytics tab.
		</p>
	</div>
</template>

<script setup>
import { ref, inject, onMounted, computed } from 'vue';

const { apiBase, authHeader, logout } = inject('adminAuth');

const RANGE_STORAGE_KEY = 'eise-admin-monetization-range';

// Both surfaces, always. A donation click is the same event wherever it
// happened, and splitting the page in two meant the desktop half was never
// looked at. The endpoint takes them comma-separated and counts them as one.
const SITES = 'eise-prod,eise-electron';

// Drawn bottom-up, so the website is the base of every bar and the desktop
// app is the lighter green stacked on it.
const SURFACES = [
	{ id: 'eise-prod',     label: 'Website',     className: 'is-web' },
	{ id: 'eise-electron', label: 'Desktop app', className: 'is-desktop' },
];
function surfaceLabel(id) {
	return SURFACES.find(s => s.id === id)?.label || id || '—';
}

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
			ts: Number(row.bucket_ts), clicks: 0, sessions: 0, bySite: {},
			visitors: Number(row.visitors) || 0,
		});
	}
	for (const row of daily.value) {
		const ts = Number(row.bucket_ts);
		const slot = byTs.get(ts) || { ts, clicks: 0, sessions: 0, visitors: 0, bySite: {} };
		// One row per surface per day, so these accumulate rather than assign.
		slot.bySite[row.site_id] = (slot.bySite[row.site_id] || 0) + (Number(row.clicks) || 0);
		slot.clicks += Number(row.clicks) || 0;
		slot.sessions += Number(row.sessions) || 0;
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

// One path per surface per day, stacked from the baseline up in SURFACES
// order. Only the topmost segment is rounded, so the two greens meet on a
// straight edge and the bar still reads as one column.
function segPath(i, from, to, rounded) {
	const x = barX(i);
	const w = barW.value;
	const yTop = yAt(to);
	const yBase = yAt(from);
	if (!rounded) {
		return `M${x.toFixed(1)},${yBase.toFixed(1)} V${yTop.toFixed(1)}`
			+ ` H${(x + w).toFixed(1)} V${yBase.toFixed(1)} Z`;
	}
	// Below 4px of height the radius is clamped to the segment so a 1-click
	// day keeps a flat top edge rather than turning into a lens.
	const r = Math.min(4, w / 2, yBase - yTop);
	return `M${x.toFixed(1)},${yBase.toFixed(1)}`
		+ ` V${(yTop + r).toFixed(1)}`
		+ ` A${r},${r} 0 0 1 ${(x + r).toFixed(1)},${yTop.toFixed(1)}`
		+ ` H${(x + w - r).toFixed(1)}`
		+ ` A${r},${r} 0 0 1 ${(x + w).toFixed(1)},${(yTop + r).toFixed(1)}`
		+ ` V${yBase.toFixed(1)} Z`;
}

const barShapes = computed(() => {
	const out = [];
	buckets.value.forEach((b, i) => {
		const parts = SURFACES
			.map(s => ({ s, v: b.bySite[s.id] || 0 }))
			.filter(p => p.v > 0);
		let acc = 0;
		parts.forEach((p, k) => {
			out.push({
				key: `${b.ts}-${p.s.id}`,
				className: p.s.className,
				d: segPath(i, acc, acc + p.v, k === parts.length - 1),
			});
			acc += p.v;
		});
	});
	return out;
});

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
	hoverIdx.value = null;
	try {
		const { from, to } = currentRangeMs();
		const params = new URLSearchParams();
		params.set('site_id', SITES);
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
/* The admin green reads as decoration at #8CCF7E; the website bars carry the
   data, so they take the darker step the desktop adoption ramp already uses.
   The desktop app sits on top in the lighter admin green, which is far enough
   apart to read as a second series without leaving the one hue. */
.chart-bar.is-web { fill: #2f7434; }
.chart-bar.is-desktop { fill: #8CCF7E; }
.chart-legend { display: flex; gap: 14px; margin: 0 0 6px; font-size: 12px; color: #555; }
.legend-item { display: inline-flex; align-items: center; gap: 6px; }
.legend-swatch {
	width: 10px; height: 10px; border-radius: 2px; display: inline-block; flex: 0 0 auto;
}
.legend-swatch.is-web { background: #2f7434; }
.legend-swatch.is-desktop { background: #8CCF7E; }
.tt-total { border-top: 1px solid #eee; margin-top: 4px; padding-top: 4px; font-weight: bold; }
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
