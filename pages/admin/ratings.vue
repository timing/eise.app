<template>
	<div>
		<div class="controls">
			<div class="control">
				<label>Site</label>
				<select v-model="siteId" @change="onSiteChange">
					<!-- Both surfaces together is the default: a rating is a rating
					     whether it was written in the browser or in the desktop app,
					     and reading them apart meant the handful from the app went
					     unread. The single-site options stay for when the question
					     really is about one of them. -->
					<option :value="BOTH_SITES">Website + desktop app</option>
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
				<select v-model="only">
					<option value="">Everything</option>
					<option value="rating">Ratings only</option>
					<option value="report">Reports only</option>
					<option value="note">With a note</option>
					<option value="email">Left an email</option>
					<option value="image">Sent their stack</option>
				</select>
			</div>
			<div class="control">
				<label>
					<input type="checkbox" v-model="includeAdmin" @change="onIncludeAdminChange" />
					Include admin
				</label>
			</div>
			<button class="btn-refresh" @click="fetchFeedback" :disabled="loading">
				{{ loading ? 'Loading…' : 'Refresh' }}
			</button>
		</div>

		<section>
			<h3>
				Feedback
				<span v-if="allItems.length" class="ratings-summary">
					{{ items.length }} shown{{ capped ? ' (most recent, capped)' : '' }}
					<span class="ratings-dist">{{ ratingCount }} ratings, average {{ ratingsAverage }} / 5</span>
					<span class="ratings-dist">{{ reportCount }} reports</span>
					<span class="ratings-dist">{{ withEmail }} left an email</span>
					<span class="ratings-dist">{{ withImage }} sent their stack</span>
					<span v-if="siteSplit.length > 1" class="ratings-dist">{{ siteSplitText }}</span>
				</span>
			</h3>
			<div v-if="loading" class="chart-loading">Loading…</div>
			<div v-else-if="error" class="breakdown-empty">{{ error }}</div>
			<div v-else-if="!items.length" class="breakdown-empty">Nothing in the selected range.</div>
			<table v-else class="stats-table">
				<thead>
					<tr>
						<th class="col-expand"></th>
						<th>When</th>
						<th>Where</th>
						<th>What</th>
						<th>Email</th>
						<th>Note</th>
						<th>Input</th>
						<th>Job</th>
					</tr>
				</thead>
				<tbody>
					<template v-for="row in items" :key="rowKey(row)">
						<tr class="row-main" :class="{ expandable: row.image_state === 'sent' && row.image_path }"
							@click="toggle(row)">
							<td class="col-expand">
								<!-- Only a row with a stack behind it opens. Anything
								     else would be a disclosure that opens to nothing. -->
								<span v-if="row.image_state === 'sent' && row.image_path" class="caret"
									:class="{ open: isOpen(row) }">▸</span>
							</td>
							<td class="col-when">{{ formatTs(row.ts) }}</td>
							<td class="col-where">{{ whereLabel(row.site_id) }}</td>
							<td class="col-what">
								<span v-if="row.kind === 'stack_rating'" class="rating-cell">{{ '★'.repeat(row.rating || 0)
									}}<span class="rating-dim">{{ '★'.repeat(5 - (row.rating || 0)) }}</span></span>
								<template v-else>
									<span class="tag tag-report">Report</span>
									<span v-if="row.category" class="tag-sub">{{ categoryLabel(row.category) }}</span>
									<!-- The app opened this one by itself, so the person
									     did not go looking for the form. Worth knowing
									     when reading what they wrote. -->
									<span v-if="row.trigger && row.trigger !== 'manual'" class="tag tag-auto">auto</span>
								</template>
							</td>
							<td><a v-if="row.email" :href="mailto(row)" @click.stop>{{ row.email }}</a></td>
							<td class="col-note">{{ row.note || '' }}</td>
							<td class="col-input">
								{{ [row.file_type, row.reader].filter(Boolean).join(' / ') }}
								<div v-if="row.filename" class="sub">{{ row.filename }}</div>
								<!-- They ticked the box and the upload still did not
								     arrive. Without the reason this row looks the same
								     as one that declined to attach, which is how the
								     first few losses went unnoticed. Full text on
								     hover; the cell shows as much as it can. -->
								<div v-if="row.image_state === 'failed'" class="sub" :title="row.image_error || ''">
									attachment lost{{ row.image_error ? `: ${row.image_error}` : '' }}{{ row.image_bytes ? ` (${formatBytes(row.image_bytes)})` : '' }}
								</div>
							</td>
							<td>
								<!-- Opens the job on the Stack jobs tab, already selected. -->
								<NuxtLink v-if="row.stack_job_id" :to="`/admin/stack-jobs?job=${row.stack_job_id}`"
									class="job-link" @click.stop>{{ row.stack_job_id }}</NuxtLink>
								<span v-else class="sub">—</span>
							</td>
						</tr>
						<tr v-if="isOpen(row)" class="row-image">
							<td :colspan="8">
								<div class="image-pane">
									<div v-if="imageState(row) === 'loading'" class="chart-loading">Loading the stack…</div>
									<div v-else-if="imageState(row) === 'error'" class="breakdown-empty">
										Could not load it: {{ images[row.image_path].error }}
									</div>
									<template v-else>
										<img :src="images[row.image_path].url" :alt="`Stack attached to feedback from ${formatTs(row.ts)}`" />
										<div class="image-meta">
											<span>{{ row.image_path }}</span>
											<a :href="images[row.image_path].url"
												:download="downloadName(row)">Download</a>
										</div>
									</template>
								</div>
							</td>
						</tr>
					</template>
				</tbody>
			</table>
		</section>
	</div>
</template>

<script setup>
import { ref, reactive, computed, inject, onMounted, onBeforeUnmount } from 'vue';

const { apiBase, authHeader, logout } = inject('adminAuth');

const RANGE_STORAGE_KEY = 'eise-admin-ratings-range';
const SITE_STORAGE_KEY = 'eise-admin-ratings-site';
// Remembered, unlike the same toggle on the traffic pages. There it answers a
// one-off question about a number; here it decides whether your own reports
// exist at all, and testing on your own phone is the normal way to produce one.
const ADMIN_STORAGE_KEY = 'eise-admin-ratings-include-admin';

// Feedback runs to tens per quarter, so the useful default range is much wider
// than the other admin tabs and "all" is a normal view rather than an extreme.
const ranges = [
	{ key: '7d', label: 'Last 7 days' },
	{ key: '30d', label: 'Last 30 days' },
	{ key: '90d', label: 'Last 90 days' },
];

// Mirrors REPORT_CATEGORIES in components/StackFeedbackModal.vue. Kept as a
// lookup rather than shown raw, so the table reads the way the form did.
const CATEGORY_LABELS = {
	black: 'Black or almost black',
	misaligned: 'Misaligned or smeared',
	soft: 'Soft or noisy',
	colour: 'Wrong colours',
	cropped: 'Wrong crop',
	other: 'Something else',
};

// The two surfaces people actually send feedback from. Asked for as one
// comma-separated site_id, which /admin/analytics/stack-feedback accepts, so
// the cap of 200 applies to the merged list rather than to each half.
const BOTH_SITES = 'eise-prod,eise-electron';

// What to call each surface in the Where column. Anything not listed shows its
// raw site_id, which is right for the odd one (eise-dev, a smoke test) that
// has no friendly name to give.
const SITE_LABELS = {
	'eise-prod': 'Website',
	'eise-electron': 'Desktop app',
};

const sites = ref([]);
const siteId = ref(BOTH_SITES);
const rangeKey = ref('90d');
const only = ref('');
const includeAdmin = ref(false);

const allItems = ref([]);
const loading = ref(false);
const error = ref('');
const openRows = ref(new Set());
// image_path -> { state, url, error }. Blobs are fetched once and kept for the
// life of the page; the object URLs are revoked on unmount.
const images = reactive({});

// Same cap as the analytics tab's table, and reported for the same reason:
// a truncated slice must not silently describe itself as the whole range.
const LIMIT = 200;

const items = computed(() => {
	switch (only.value) {
		case 'rating': return allItems.value.filter(r => r.kind === 'stack_rating');
		case 'report': return allItems.value.filter(r => r.kind === 'stack_report');
		case 'note': return allItems.value.filter(r => r.note);
		case 'email': return allItems.value.filter(r => r.email);
		case 'image': return allItems.value.filter(r => r.image_state === 'sent' && r.image_path);
		default: return allItems.value;
	}
});
const capped = computed(() => allItems.value.length >= LIMIT);
const withEmail = computed(() => allItems.value.filter(r => r.email).length);
const withImage = computed(() => allItems.value.filter(r => r.image_state === 'sent').length);
const ratingRows = computed(() => allItems.value.filter(r => r.kind === 'stack_rating' && r.rating));
const ratingCount = computed(() => ratingRows.value.length);
const reportCount = computed(() => allItems.value.filter(r => r.kind === 'stack_report').length);

// Only shown when more than one surface is in view, where the totals above it
// would otherwise hide that the desktop app contributed five of them.
const siteSplit = computed(() => {
	const counts = new Map();
	for (const r of allItems.value) {
		counts.set(r.site_id, (counts.get(r.site_id) || 0) + 1);
	}
	return [...counts.entries()].sort((a, b) => b[1] - a[1]);
});
const siteSplitText = computed(
	() => siteSplit.value.map(([site, n]) => `${n} from the ${whereLabel(site).toLowerCase()}`).join(', ')
);

const ratingsAverage = computed(() => {
	if (!ratingRows.value.length) return '0.0';
	const sum = ratingRows.value.reduce((s, r) => s + Number(r.rating || 0), 0);
	return (sum / ratingRows.value.length).toFixed(1);
});

onMounted(async () => {
	const storedRange = localStorage.getItem(RANGE_STORAGE_KEY);
	if (storedRange && ranges.find(r => r.key === storedRange)) rangeKey.value = storedRange;
	const storedSite = localStorage.getItem(SITE_STORAGE_KEY);
	includeAdmin.value = localStorage.getItem(ADMIN_STORAGE_KEY) === '1';
	await fetchSites();
	if (storedSite === BOTH_SITES || (storedSite && sites.value.find(s => s.site_id === storedSite))) {
		siteId.value = storedSite;
	}
	if (siteId.value) fetchFeedback();
});

onBeforeUnmount(() => {
	for (const entry of Object.values(images)) {
		if (entry.url) URL.revokeObjectURL(entry.url);
	}
});

function onSiteChange() {
	localStorage.setItem(SITE_STORAGE_KEY, siteId.value);
	fetchFeedback();
}

function onIncludeAdminChange() {
	localStorage.setItem(ADMIN_STORAGE_KEY, includeAdmin.value ? '1' : '0');
	fetchFeedback();
}

function setRange(key) {
	rangeKey.value = key;
	localStorage.setItem(RANGE_STORAGE_KEY, key);
	fetchFeedback();
}

function currentRangeMs() {
	const now = Date.now();
	switch (rangeKey.value) {
		case '7d': return { from: now - 7 * 24 * 3600 * 1000, to: now };
		case '30d': return { from: now - 30 * 24 * 3600 * 1000, to: now };
		case '90d': return { from: now - 90 * 24 * 3600 * 1000, to: now };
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

async function fetchFeedback() {
	if (!siteId.value) return;
	loading.value = true;
	error.value = '';
	openRows.value = new Set();
	try {
		const { from, to } = currentRangeMs();
		const params = new URLSearchParams({
			site_id: siteId.value,
			from: String(from),
			to: String(to),
			limit: String(LIMIT),
			include_admin: includeAdmin.value ? '1' : '0',
		});
		const body = await apiFetch(`/admin/analytics/stack-feedback?${params}`);
		allItems.value = body.items || [];
	} catch (e) {
		error.value = e.message;
	} finally {
		loading.value = false;
	}
}

// ts alone is not unique enough: a rating and its report can share a millisecond
// when both are submitted from the same form session. The site is in there too
// now that two of them share one list.
const rowKey = (r) => `${r.site_id}-${r.ts}-${r.kind}-${r.stack_job_id || r.filename || ''}`;
const isOpen = (r) => openRows.value.has(rowKey(r));
// Sizes exist to be read against the server's 20MB cap, so bytes are the one
// unit that does not help.
const formatBytes = (n) => (n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.round(n / 1024)} KB`);

const imageState = (r) => images[r.image_path]?.state || 'loading';

function toggle(row) {
	if (row.image_state !== 'sent' || !row.image_path) return;
	const key = rowKey(row);
	const next = new Set(openRows.value);
	if (next.has(key)) next.delete(key);
	else {
		next.add(key);
		loadImage(row.image_path);
	}
	openRows.value = next;
}

// Fetched as a blob rather than linked: the image lives behind the admin auth
// header, which an <img src> cannot carry, and it is deliberately not served
// from the public pull zone (see /feedback-image in adminRoutes.js).
async function loadImage(path) {
	if (images[path]) return;
	images[path] = { state: 'loading', url: '', error: '' };
	try {
		const res = await fetch(`${apiBase}/admin/analytics/feedback-image?path=${encodeURIComponent(path)}`, {
			headers: { Authorization: authHeader.value },
			credentials: 'include',
		});
		if (res.status === 401) { logout(); throw new Error('unauthorized'); }
		if (!res.ok) throw new Error(`${res.status}`);
		const blob = await res.blob();
		images[path] = { state: 'ready', url: URL.createObjectURL(blob), error: '' };
	} catch (e) {
		images[path] = { state: 'error', url: '', error: e.message };
	}
}

function formatTs(ts) {
	return new Date(Number(ts)).toLocaleString();
}

const categoryLabel = (value) => CATEGORY_LABELS[value] || value;
const whereLabel = (value) => SITE_LABELS[value] || value || 'unknown';

function downloadName(row) {
	const base = (row.filename || row.stack_job_id || 'stack').replace(/[^\w.-]+/g, '_');
	return `${base}.png`;
}

// Pre-fill the reply with what is needed to actually help, so answering does
// not mean cross-referencing the job by hand.
function mailto(r) {
	const lines = [
		'', '', '---',
		r.kind === 'stack_rating' ? `Rating: ${r.rating}/5` : `Report: ${categoryLabel(r.category) || 'no category'}`,
		r.note ? `Your note: ${r.note}` : null,
		r.filename ? `File: ${r.filename}` : null,
		`Job: ${r.stack_job_id || 'unknown'}`,
		`Input: ${[r.file_type, r.reader].filter(Boolean).join(' / ') || '?'}`,
		`Where: ${whereLabel(r.site_id)}`,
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
.btn-refresh {
	padding: 8px 16px; border: 1px solid #ccc; background: #fefefe; border-radius: 5px;
	font-size: 13px; cursor: pointer;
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

/* ── this tab's own ─────────────────────────────────────────────────────── */
.col-expand { width: 22px; padding-right: 0; }
.col-when { white-space: nowrap; color: #666; }
.col-where { white-space: nowrap; color: #666; }
.col-what { white-space: nowrap; }
.col-note { max-width: 32ch; }
.col-input { white-space: nowrap; }
.row-main.expandable { cursor: pointer; }
.row-main.expandable:hover { background: #fafafa; }
.caret {
	display: inline-block;
	color: #999;
	transition: transform 0.12s;
}
.caret.open { transform: rotate(90deg); }
.tag {
	display: inline-block;
	padding: 1px 6px;
	border-radius: 4px;
	font-size: 11px;
	font-weight: bold;
	text-transform: uppercase;
	letter-spacing: 0.04em;
}
.tag-report { background: #fde8e6; color: #a3342a; }
/* The app raised this one, not the person. Different thing, quieter mark. */
.tag-auto { background: #eee; color: #777; margin-left: 4px; }
.tag-sub { margin-left: 6px; color: #555; }
.sub { color: #999; font-size: 11px; }
.job-link { font-family: ui-monospace, Menlo, monospace; font-size: 12px; }
.row-image > td { background: #fafafa; }
.image-pane { padding: 6px 0 10px; }
.image-pane img {
	display: block;
	max-width: 100%;
	max-height: 520px;
	border: 1px solid #ddd;
	border-radius: 4px;
	/* The point of looking is usually "is it black", so it needs a ground that
	   is not black and not white. */
	background: repeating-conic-gradient(#eee 0% 25%, #fff 0% 50%) 50% / 16px 16px;
}
.image-meta {
	display: flex;
	gap: 14px;
	align-items: center;
	margin-top: 6px;
	font-size: 11px;
	color: #888;
	font-family: ui-monospace, Menlo, monospace;
}
</style>
