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
			<div class="control">
				<label>Show</label>
				<select v-model="only" @change="applyFilter">
					<option value="">All ratings</option>
					<option value="comment">With a comment</option>
					<option value="email">Left an email</option>
				</select>
			</div>
		</div>

		<section>
			<h3>
				Ratings
				<span v-if="ratings.length" class="ratings-summary">
					{{ ratings.length }} rated{{ ratingsCapped ? ' (most recent, capped)' : '' }},
					average {{ ratingsAverage }} / 5
					<span class="ratings-dist">{{ ratingsDistribution }}</span>
					<span class="ratings-dist">{{ withEmail }} left an email</span>
				</span>
			</h3>
			<div v-if="loading" class="chart-loading">Loading…</div>
			<div v-else-if="error" class="breakdown-empty">{{ error }}</div>
			<div v-else-if="!ratings.length" class="breakdown-empty">No ratings in the selected range.</div>
			<table v-else class="stats-table">
				<thead>
					<tr>
						<th>When</th>
						<th>Rating</th>
						<th>Email</th>
						<th>Comment</th>
						<th>Input</th>
						<th>Mode</th>
						<th>Job</th>
					</tr>
				</thead>
				<tbody>
					<tr v-for="r in ratings" :key="r.ts + '-' + r.stack_job_id">
						<td>{{ formatTs(r.ts) }}</td>
						<td class="rating-cell">{{ '★'.repeat(r.rating) }}<span class="rating-dim">{{ '★'.repeat(5 - r.rating) }}</span></td>
						<td><a v-if="r.email" :href="mailto(r)">{{ r.email }}</a></td>
						<td>{{ r.comment || '' }}</td>
						<td>{{ [r.file_type, r.reader].filter(Boolean).join(' / ') }}</td>
						<td>{{ r.stacking_mode }}</td>
						<td>{{ r.stack_job_id }}</td>
					</tr>
				</tbody>
			</table>
		</section>
	</div>
</template>

<script setup>
import { ref, computed, inject, onMounted } from 'vue';

const { apiBase, authHeader, logout } = inject('adminAuth');

const RANGE_STORAGE_KEY = 'eise-admin-ratings-range';
const SITE_STORAGE_KEY = 'eise-admin-ratings-site';

// Ratings run to tens per quarter, so the useful default range is much wider
// than the other admin tabs and "all" is a normal view rather than an extreme.
const ranges = [
	{ key: '7d', label: 'Last 7 days' },
	{ key: '30d', label: 'Last 30 days' },
	{ key: '90d', label: 'Last 90 days' },
	{ key: 'all', label: 'All time' },
];

const sites = ref([]);
const siteId = ref('');
const rangeKey = ref('90d');
const only = ref('');

const allRatings = ref([]);
const loading = ref(false);
const error = ref('');

// Same cap as the analytics tab's table, and reported for the same reason:
// a truncated slice must not silently describe itself as the whole range.
const RATINGS_LIMIT = 200;

const ratings = computed(() => {
	if (only.value === 'email') return allRatings.value.filter(r => r.email);
	if (only.value === 'comment') return allRatings.value.filter(r => r.comment);
	return allRatings.value;
});
const ratingsCapped = computed(() => allRatings.value.length >= RATINGS_LIMIT);
const withEmail = computed(() => allRatings.value.filter(r => r.email).length);

const ratingsAverage = computed(() => {
	if (!ratings.value.length) return '0.0';
	const sum = ratings.value.reduce((s, r) => s + Number(r.rating || 0), 0);
	return (sum / ratings.value.length).toFixed(1);
});

const ratingsDistribution = computed(() => {
	const counts = [1, 2, 3, 4, 5].map(
		(star) => `${star}★ ${ratings.value.filter((r) => Number(r.rating) === star).length}`,
	);
	return counts.join(' · ');
});

onMounted(async () => {
	const storedRange = localStorage.getItem(RANGE_STORAGE_KEY);
	if (storedRange && ranges.find(r => r.key === storedRange)) rangeKey.value = storedRange;
	const storedSite = localStorage.getItem(SITE_STORAGE_KEY);
	await fetchSites();
	if (storedSite && sites.value.find(s => s.site_id === storedSite)) siteId.value = storedSite;
	if (!siteId.value && sites.value.length) siteId.value = sites.value[0].site_id;
	if (siteId.value) fetchRatings();
});

function onSiteChange() {
	localStorage.setItem(SITE_STORAGE_KEY, siteId.value);
	fetchRatings();
}

function setRange(key) {
	rangeKey.value = key;
	localStorage.setItem(RANGE_STORAGE_KEY, key);
	fetchRatings();
}

// Filtering is client-side: the endpoint already caps at 200, so re-querying
// would only change which 200 we hold without changing what is shown.
function applyFilter() {}

function currentRangeMs() {
	const now = Date.now();
	switch (rangeKey.value) {
		case '7d': return { from: now - 7 * 24 * 3600 * 1000, to: now };
		case '30d': return { from: now - 30 * 24 * 3600 * 1000, to: now };
		case '90d': return { from: now - 90 * 24 * 3600 * 1000, to: now };
		case 'all': return { from: 0, to: now };
	}
	return { from: now - 90 * 24 * 3600 * 1000, to: now };
}

async function apiFetch(path) {
	const res = await fetch(`${apiBase}${path}`, {
		headers: { Authorization: authHeader.value },
		credentials: 'include',
	});
	if (res.status === 401) { logout(); throw new Error('unauthorized'); }
	if (!res.ok) throw new Error(`Failed (${res.status})`);
	return res.json();
}

async function fetchSites() {
	try {
		const body = await apiFetch('/admin/analytics/sites');
		sites.value = body.items || [];
	} catch (e) { error.value = e.message; }
}

async function fetchRatings() {
	if (!siteId.value) return;
	loading.value = true;
	error.value = '';
	try {
		const { from, to } = currentRangeMs();
		const params = new URLSearchParams({
			site_id: siteId.value,
			from: String(from),
			to: String(to),
			limit: String(RATINGS_LIMIT),
		});
		const body = await apiFetch(`/admin/analytics/stack-ratings?${params}`);
		allRatings.value = body.items || [];
	} catch (e) {
		error.value = e.message;
	} finally {
		loading.value = false;
	}
}

function formatTs(ts) {
	return new Date(Number(ts)).toLocaleString();
}

// Pre-fill the reply with what is needed to actually help, so answering does
// not mean cross-referencing the job by hand.
function mailto(r) {
	const lines = [
		'', '', '---',
		`Rating: ${r.rating}/5`,
		r.comment ? `Your note: ${r.comment}` : null,
		`Job: ${r.stack_job_id || 'unknown'}`,
		`Input: ${[r.file_type, r.reader].filter(Boolean).join(' / ') || '?'}`,
	].filter(Boolean);
	return `mailto:${encodeURIComponent(r.email)}?subject=${encodeURIComponent('Your eise.app stack')}&body=${encodeURIComponent(lines.join('\n'))}`;
}
</script>

<style scoped>
/* Copied verbatim from pages/admin/analytics.vue — styles there are scoped, so
   the shared admin look has to be duplicated rather than imported. Keep these
   in sync with that file rather than diverging. */
.controls {
	display: flex; align-items: flex-end; flex-wrap: wrap;
	gap: 1.5rem; margin: 0 0 1.5rem;
	padding-bottom: 1rem; border-bottom: 1px solid #eee;
}
.control { display: flex; flex-direction: column; gap: 4px; }
.control label { font-size: 12px; font-weight: bold; color: #555; text-transform: uppercase; }
.control select {
	padding: 6px 10px; font-size: 13px; border: 1px solid #ccc; border-radius: 4px;
	background: white; min-width: 160px;
}
.range-buttons { display: flex; gap: 4px; flex-wrap: wrap; }
.range-buttons button {
	padding: 6px 12px; background: #f0f0f0; border: 1px solid #ddd;
	border-radius: 4px; cursor: pointer; font-size: 13px;
}
.range-buttons button.active {
	background: #8CCF7E; color: #111; font-weight: bold; border-color: #7ABF6E;
}
.stats-table { width: 100%; border-collapse: collapse; font-size: 13px; }
.stats-table th, .stats-table td {
	padding: 8px 10px; text-align: left; border-bottom: 1px solid #eee;
}
.stats-table th {
	background: #f7f7f7; font-weight: bold; font-size: 11px;
	text-transform: uppercase; color: #555;
}
.stats-table td { vertical-align: top; }
.ratings-summary { font-size: 12px; font-weight: normal; color: #666; margin-left: 8px; }
.ratings-dist { margin-left: 8px; color: #888; }
.rating-cell { color: var(--eise-gilt); white-space: nowrap; letter-spacing: 1px; }
.rating-dim { color: #ddd; }
.chart-loading { color: #999; font-size: 12px; padding: 6px 0; }
.breakdown-empty { color: #999; font-size: 12px; padding: 6px 0; }
</style>
