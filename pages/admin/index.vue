<template>
	<div>
		<div class="admin-toolbar">
			<div class="filter-tabs">
				<button v-for="s in filters" :key="s" :class="{ active: filter === s }" @click="setFilter(s)">
					{{ s }}
				</button>
			</div>
		</div>

		<div v-if="loading" class="admin-msg">Loading…</div>
		<div v-else-if="listError" class="admin-msg error">{{ listError }}</div>
		<div v-else-if="items.length === 0" class="admin-msg">No submissions in this bucket.</div>

		<table v-else class="admin-table">
			<thead>
				<tr>
					<th class="col-thumb">Preview</th>
					<th>Submission</th>
					<th class="col-status">Status</th>
					<th class="col-actions">Actions</th>
				</tr>
			</thead>
			<tbody>
				<tr v-for="item in items" :key="item.id" :class="'row-' + item.status">
					<td class="col-thumb">
						<a :href="item.image_url" target="_blank" rel="noopener">
							<img :src="item.thumb_url" :alt="item.name" />
						</a>
					</td>
					<td>
						<div v-if="item.title" class="submission-title">{{ item.title }}</div>
						<div class="submission-name">by {{ item.name }}</div>
						<div v-if="item.captured_at" class="submission-captured">Captured: {{ item.captured_at }}</div>
						<div v-if="item.description" class="submission-desc">{{ item.description }}</div>
						<div v-if="item.astrobin_url" class="submission-link">
							<a :href="item.astrobin_url" target="_blank" rel="noopener">Astrobin profile</a>
						</div>
						<details v-for="group in settingsGroups(item)" :key="group.title" class="submission-settings">
							<summary>{{ group.title }} <span class="count">{{ group.rows.length }}</span></summary>
							<dl>
								<div v-for="row in group.rows" :key="row.label">
									<dt>{{ row.label }}</dt>
									<dd>{{ row.value }}</dd>
								</div>
							</dl>
						</details>
						<div class="submission-meta">Submitted: {{ formatDate(item.created_at) }}</div>
					</td>
					<td class="col-status">
						<span :class="'badge badge-' + item.status">{{ item.status }}</span>
						<span v-if="item.featured" class="badge badge-featured" title="Shown on the homepage">★ Featured</span>
						<span
							class="badge badge-pipeline"
							:class="{ foreign: pipelineBadge(item).foreign }"
							:title="pipelineTitle(item)"
						>{{ pipelineBadge(item).label }}</span>
					</td>
					<td class="col-actions">
						<button v-if="item.status !== 'approved'" class="action approve" @click="act(item.id, 'approve')">Approve</button>
						<button v-if="item.status === 'approved' && !item.featured" class="action feature" @click="act(item.id, 'feature')">Feature on homepage</button>
						<button v-if="item.featured" class="action unfeature" @click="act(item.id, 'unfeature')">Unfeature</button>
						<button v-if="item.status !== 'rejected'" class="action reject" @click="act(item.id, 'reject')">Reject</button>
						<button class="action danger" @click="del(item.id)">Delete</button>
					</td>
				</tr>
			</tbody>
		</table>
	</div>
</template>

<script setup>
import { ref, inject, onMounted, watch } from 'vue';
import { PIPELINE, formatSettings } from '@/utils/eiseMetadata.js';

const { apiBase, authHeader, logout } = inject('adminAuth');
const filters = ['pending', 'approved', 'rejected', 'all'];

// How the image was made, short enough for the narrow status column.
// `foreign` marks the ones that are not Eise work, which is the whole reason
// this is here: they are the candidates for rejection.
const PIPELINE_BADGE = {
	[PIPELINE.STACKED_POST]: { label: 'stacked + processed', foreign: false },
	[PIPELINE.STACKED]: { label: 'stacked', foreign: false },
	[PIPELINE.POST]: { label: 'processed', foreign: false },
	[PIPELINE.IMPORTED]: { label: 'opened only', foreign: true },
	[PIPELINE.UNKNOWN]: { label: 'not Eise', foreign: true },
};

function pipelineBadge(item) {
	// No row at all means it predates the column and the backfill never reached
	// it, which is different from the backfill having concluded 'unknown'.
	return PIPELINE_BADGE[item.pipeline] || { label: 'unrecorded', foreign: true };
}

// Only rows published by a client that reported them have these; everything
// the backfill touched has nulls, since analytics records that a stack
// happened and not what it was run with.
function settingsGroups(item) {
	const groups = [];
	const stack = formatSettings(item.stack_settings);
	if (stack.length) groups.push({ title: 'Stacking settings', rows: stack });
	const post = formatSettings(item.post_settings);
	if (post.length) groups.push({ title: 'Post-processing settings', rows: post });
	return groups;
}

function pipelineTitle(item) {
	if (!item.pipeline) return 'No provenance recorded for this submission';
	const how = item.provenance_source === 'client'
		? 'Reported by the browser that published it'
		: 'Reconstructed from site activity, so treat it as a guess';
	return `${item.pipeline} — ${how}`;
}

const filter = ref('pending');
const items = ref([]);
const loading = ref(false);
const listError = ref('');

onMounted(fetchItems);
watch(filter, fetchItems);
function setFilter(s) { filter.value = s; }

async function fetchItems() {
	if (!authHeader.value) return;
	loading.value = true;
	listError.value = '';
	try {
		const url = filter.value === 'all'
			? `${apiBase}/admin/submissions`
			: `${apiBase}/admin/submissions?status=${filter.value}`;
		const res = await fetch(url, {
			headers: { Authorization: authHeader.value },
			credentials: 'include',
		});
		if (res.status === 401) return logout();
		if (!res.ok) throw new Error(`Failed (${res.status})`);
		const body = await res.json();
		items.value = body.items || [];
	} catch (e) {
		listError.value = e.message;
	} finally {
		loading.value = false;
	}
}

async function act(id, action) {
	const res = await fetch(`${apiBase}/admin/submissions/${id}/${action}`, {
		method: 'POST',
		headers: { Authorization: authHeader.value },
		credentials: 'include',
	});
	if (!res.ok) return alert(`Failed: ${res.status}`);
	await fetchItems();
}

async function del(id) {
	if (!confirm('Delete this submission permanently?')) return;
	const res = await fetch(`${apiBase}/admin/submissions/${id}`, {
		method: 'DELETE',
		headers: { Authorization: authHeader.value },
		credentials: 'include',
	});
	if (!res.ok) return alert(`Failed: ${res.status}`);
	await fetchItems();
}

function formatDate(ts) {
	if (!ts) return '';
	return new Date(ts).toLocaleString();
}
</script>

<style scoped>
.admin-toolbar { display: flex; justify-content: space-between; align-items: center; margin: 0 0 1rem; gap: 1rem; }
.filter-tabs { display: flex; gap: 4px; }
.filter-tabs button {
	padding: 6px 14px; background: #f0f0f0; border: 1px solid #ddd;
	border-radius: 4px; cursor: pointer; font-size: 13px; text-transform: capitalize;
}
.filter-tabs button.active { background: #8CCF7E; color: #111; font-weight: bold; border-color: #7ABF6E; }
.admin-msg { text-align: center; padding: 2rem 1rem; color: #666; }
.admin-msg.error { color: #a33; }
.admin-table { width: 100%; border-collapse: collapse; font-size: 13px; }
.admin-table th, .admin-table td {
	padding: 10px; text-align: left; border-bottom: 1px solid #e5e5e5; vertical-align: top;
}
.admin-table th {
	background: #f7f7f7; font-weight: bold; font-size: 12px;
	text-transform: uppercase; color: #555;
}
.col-thumb { width: 100px; }
.col-thumb img {
	width: 90px; height: 90px; object-fit: contain; background: #000;
	border-radius: 4px; display: block;
}
.col-status { width: 130px; }
.col-actions { width: 180px; }
.submission-title { font-weight: bold; margin-bottom: 2px; }
.submission-name { color: #666; margin-bottom: 4px; }
.submission-captured { color: #333; font-size: 12px; margin-bottom: 4px; }
.submission-desc { color: #444; white-space: pre-wrap; margin-bottom: 4px; }
.submission-link { margin-bottom: 4px; }
.submission-link a { color: #1a5a99; }
.submission-meta { color: #888; font-size: 12px; }
/* Collapsed by default: a full stack record is ~12 rows and the list is meant
   to be scanned. Same disclosure pattern as the gallery lightbox. */
.submission-settings { margin-bottom: 4px; }
.submission-settings summary {
	cursor: pointer; color: #1a5a99; font-size: 12px; padding: 2px 0;
}
.submission-settings .count { color: #888; }
.submission-settings dl {
	margin: 4px 0 6px 0;
	display: grid;
	grid-template-columns: repeat(auto-fit, minmax(210px, 1fr));
	gap: 0 18px;
}
.submission-settings dl > div {
	display: flex; justify-content: space-between; gap: 10px;
	font-size: 12px; padding: 2px 0; border-bottom: 1px solid #f0f0f0;
}
.submission-settings dt { color: #888; }
.submission-settings dd { margin: 0; color: #333; font-family: var(--eise-mono); }
.badge {
	display: inline-block; padding: 3px 10px; border-radius: 999px;
	font-size: 12px; font-weight: bold; text-transform: capitalize;
}
.badge-pending  { background: #fff4d6; color: #7a5a00; }
.badge-approved { background: #d6f0d6; color: #2a5a2a; }
.badge-rejected { background: #f0d6d6; color: #7a2a2a; }
.badge-featured { background: #f6e3b8; color: #6b4b06; margin-top: 4px; }
/* How the image was made. Neutral by default; the rejected palette for the
   ones that are not Eise work, so they stand out in a long pending list. */
.badge-pipeline {
	display: block; margin-top: 4px;
	background: #e8e8e8; color: #333;
	font-weight: normal; text-transform: none; font-size: 11px;
}
.badge-pipeline.foreign { background: #f0d6d6; color: #7a2a2a; }
.action {
	display: block; width: 100%; margin-bottom: 4px;
	padding: 6px 10px; border: none; border-radius: 4px;
	font-size: 12px; font-weight: bold; cursor: pointer;
}
.action.approve { background: #8CCF7E; color: #111; }
.action.approve:hover { background: #7ABF6E; }
.action.reject { background: #e8e8e8; color: #333; }
.action.reject:hover { background: #d8d8d8; }
.action.feature { background: #f6e3b8; color: #6b4b06; }
.action.feature:hover { background: #eed79e; }
.action.unfeature { background: #e8e8e8; color: #333; }
.action.unfeature:hover { background: #d8d8d8; }
.action.danger { background: #f0d6d6; color: #7a2a2a; }
.action.danger:hover { background: #e0b6b6; }
</style>
