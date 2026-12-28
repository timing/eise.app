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
				<label>OS</label>
				<select v-model="osFilter" @change="fetchAll">
					<option value="">All</option>
					<option v-for="o in osOptions" :key="o.os" :value="o.os">
						{{ o.os }} ({{ o.sessions }})
					</option>
				</select>
			</div>
			<div class="control">
				<label>Page path</label>
				<div class="path-input">
					<input type="text" v-model="pathFilter" list="path-suggestions"
						placeholder="All pages" spellcheck="false"
						@keyup.enter="applyPathNow" />
					<button v-if="pathFilter" class="path-clear" title="Clear path filter"
						@click="clearPathFilter">&times;</button>
				</div>
				<datalist id="path-suggestions">
					<option v-for="p in pathSuggestions" :key="p" :value="p" />
				</datalist>
			</div>
			<div class="control">
				<label>
					<input type="checkbox" v-model="includeAdmin" @change="fetchAll" />
					Include admin traffic
				</label>
			</div>
			<div class="control">
				<label>
					<input type="checkbox" v-model="includeBots" @change="fetchAll" />
					Include bots
				</label>
			</div>
			<button class="btn-refresh" @click="fetchAll" :disabled="loading">
				{{ loading ? 'Loading…' : 'Refresh' }}
			</button>
		</div>

		<div v-if="pathFilter" class="active-filter">
			Everything below counts only pages starting with <code>{{ pathFilter }}</code>.
			<button @click="clearPathFilter">Show all pages</button>
		</div>

		<div v-if="error" class="admin-msg error">{{ error }}</div>

		<div v-if="summary" class="totals">
			<div class="stat stat-live" v-if="live">
				<div class="stat-label">
					<span class="live-dot" :class="{ idle: !live.visitors }"></span>
					Live (5m)
					<span class="info-icon" @click.stop>?<span class="info-tooltip">
						Distinct visitors with a pageview in the last 5 minutes,
						with total pageviews below. Same filters as the rest of the
						dashboard (admin, bots). Refreshes every 15 seconds.
					</span></span>
				</div>
				<div class="stat-value">{{ live.visitors }}</div>
				<div class="stat-sub">{{ live.pageviews }} pageview{{ live.pageviews === 1 ? '' : 's' }}</div>
			</div>
			<button type="button" class="stat" :class="{ active: chartMetric === 'sessions' }"
				@click="pickChartMetric('sessions')">
				<div class="stat-label">
					Sessions
					<span class="info-icon" @click.stop>?<span class="info-tooltip">
						Distinct browsers, identified by a persistent cookie (13-month lifetime).
						Same browser returning any time in the range counts as 1.
						Cookie-blocking visitors get a fresh session on each pageview, inflating this count.
					</span></span>
				</div>
				<div class="stat-value">{{ summary.totals.sessions || 0 }}</div>
			</button>
			<button type="button" class="stat" :class="{ active: chartMetric === 'returning' }"
				@click="pickChartMetric('returning')">
				<div class="stat-label">
					Returning visitors
					<span class="info-icon" @click.stop>?<span class="info-tooltip">
						Distinct sessions with a pageview in the range whose session cookie
						was first minted more than 8 hours before that pageview. The 8h gap
						keeps a single late-night visit (23:00 to 03:00) counted as one visit.
						Cookie-blocking visitors always look new.
					</span></span>
				</div>
				<div class="stat-value">{{ summary.totals.returning || 0 }}</div>
			</button>
			<button type="button" class="stat" :class="{ active: chartMetric === 'event:stack_finished' }"
				@click="pickChartMetric('event:stack_finished')">
				<div class="stat-label">Stack finished</div>
				<div class="stat-value">{{ stackFinishedCount }}</div>
			</button>
			<button type="button" class="stat" :class="{ active: chartMetric === 'stack_conversion' }"
				@click="pickChartMetric('stack_conversion')">
				<div class="stat-label">
					Stack conversion
					<span class="info-icon" @click.stop>?<span class="info-tooltip">
						stack_finished ÷ stack_start, as a percentage. Measures how often a
						started stack runs to completion in the range.
					</span></span>
				</div>
				<div class="stat-value">{{ stackConversionLabel }}</div>
			</button>
			<button type="button" class="stat" :class="{ active: chartMetric === 'export_conversion' }"
				@click="pickChartMetric('export_conversion')">
				<div class="stat-label">
					Export conversion
					<span class="info-icon" @click.stop>?<span class="info-tooltip">
						Sessions with an export ÷ sessions with a finished stack, as a
						percentage. Counted per SESSION, not per event, because one export
						button press per format (8-bit PNG, 16-bit PNG, comparison video,
						cropped SER) would otherwise push a raw ratio past 100%.
						Not a strict funnel: a session can hold several stacks, or an
						export with no stack at all (an image opened straight in the post
						processor), so read it as "did the stack turn out worth keeping".
					</span></span>
				</div>
				<div class="stat-value">{{ exportConversionLabel }}</div>
			</button>
			<button type="button" class="stat" :class="{ active: chartMetric === 'event:export' }"
				@click="pickChartMetric('event:export')">
				<div class="stat-label">
					Sessions with an export
					<span class="info-icon" @click.stop>?<span class="info-tooltip">
						Distinct sessions that exported at least once. The closest thing to
						"someone walked away with a picture", which stack_finished does not
						tell you: a misaligned stack finishes like any other.
						Counted per SESSION because export fires once per format, and
						because people iterate and export at the end: a session that
						finished one stack exports 34% of the time, one that finished five
						exports 82%. The chart below plots export EVENTS, so it runs higher
						than this figure.
					</span></span>
				</div>
				<div class="stat-value">{{ exportSessionsCount }}</div>
			</button>
			<button type="button" class="stat" :class="{ active: chartMetric === 'session_export_rate' }"
				@click="pickChartMetric('session_export_rate')">
				<div class="stat-label">
					Session export rate
					<span class="info-icon" @click.stop>?<span class="info-tooltip">
						Sessions with an export ÷ ALL sessions. Different denominator from
						Export conversion, which only counts sessions that finished a
						stack. This one includes everyone who landed and never stacked, so
						it is the whole journey in one number and it is always the lower
						of the two.
					</span></span>
				</div>
				<div class="stat-value">{{ sessionExportRateLabel }}</div>
			</button>
			<div class="stat" v-if="includeAdmin">
				<div class="stat-label">Admin pageviews</div>
				<div class="stat-value">{{ summary.totals.admin_pageviews || 0 }}</div>
			</div>
		</div>

		<section v-if="summary" class="chart-section" ref="chartSectionEl">
			<div class="chart-controls">
				<div class="control">
					<label>Show</label>
					<select v-model="chartMetric" @change="fetchChart">
						<option value="pageviews">Pageviews</option>
						<option value="sessions">Sessions</option>
						<option value="uniques">Unique visitors</option>
						<option value="returning">Returning visitors</option>
						<option value="stack_conversion">Stack conversion rate</option>
						<option value="export_conversion">Export conversion rate</option>
						<option value="session_export_rate">Session export rate</option>
						<optgroup v-if="events.length" label="Events">
							<option v-for="e in events" :key="e.event_name" :value="'event:' + e.event_name">
								{{ e.event_name }}
							</option>
						</optgroup>
					</select>
				</div>
				<div class="control">
					<label>Bucket</label>
					<div class="range-buttons">
						<button :class="{ active: chartBucket === 'day' }" @click="setChartBucket('day')">Daily</button>
						<button :class="{ active: chartBucket === 'hour' }" @click="setChartBucket('hour')">Hourly</button>
					</div>
				</div>
				<div class="chart-total">
					<div class="stat-label">Total</div>
					<div class="stat-value">{{ chartTotal }}</div>
				</div>
			</div>
			<div class="chart-container" ref="chartEl"
				@mousemove="onChartMove" @mouseleave="chartHover = null">
				<svg :width="chartW" :height="chartH" class="chart-svg">
					<line v-for="(t, i) in yTicks" :key="'g'+i"
						:x1="pad.left" :x2="chartW - pad.right"
						:y1="t.y" :y2="t.y"
						class="chart-grid" />
					<text v-for="(t, i) in yTicks" :key="'yl'+i"
						:x="pad.left - 6" :y="t.y + 4"
						class="chart-axis-label" text-anchor="end">
						{{ t.label }}
					</text>
					<text v-for="(t, i) in xTicks" :key="'xl'+i"
						:x="t.x" :y="chartH - pad.bottom + 16"
						class="chart-axis-label" text-anchor="middle">
						{{ t.label }}
					</text>
					<path v-if="chartArea" :d="chartArea" class="chart-area" />
					<path v-if="chartPath" :d="chartPath" class="chart-line" />
					<circle v-if="chartHover"
						:cx="chartHover.x" :cy="chartHover.y" r="4"
						class="chart-dot" />
					<line v-if="chartHover"
						:x1="chartHover.x" :x2="chartHover.x"
						:y1="pad.top" :y2="chartH - pad.bottom"
						class="chart-cursor" />
				</svg>
				<div v-if="chartHover" class="chart-tooltip" :style="tooltipStyle">
					<div class="tooltip-time">{{ chartHover.label }}</div>
					<div class="tooltip-value">
						<strong>{{ formatChartValue(chartHover.value) }}</strong>
						{{ chartValueUnit }}
					</div>
					<div v-if="chartHover.detail" class="tooltip-detail">{{ chartHover.detail }}</div>
				</div>
				<div v-if="!chartValues.length && !chartLoading" class="chart-empty">
					No data in range.
				</div>
				<div v-if="chartLoading" class="chart-loading">Loading…</div>
			</div>
		</section>

		<!-- The stack_rating count on its own is misleading: the distribution is
		     bimodal and the low scores carry the comments worth reading. Shown
		     only when that event is the selected metric. -->
		<section v-if="chartMetric === 'event:stack_rating'">
			<h3>
				Ratings
				<span v-if="ratings.length" class="ratings-summary">
					{{ ratings.length }} rated{{ ratingsCapped ? ' (most recent, capped)' : '' }},
					average {{ ratingsAverage }} / 5
					<span class="ratings-dist">{{ ratingsDistribution }}</span>
				</span>
			</h3>
			<div v-if="ratingsLoading" class="chart-loading">Loading…</div>
			<div v-else-if="ratingsError" class="breakdown-empty">{{ ratingsError }}</div>
			<div v-else-if="!ratings.length" class="breakdown-empty">No ratings in the selected range.</div>
			<table v-else class="stats-table">
				<thead>
					<tr>
						<th>When</th>
						<th>Rating</th>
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
						<td>{{ r.comment || '' }}</td>
						<td>{{ [r.file_type, r.reader].filter(Boolean).join(' / ') }}</td>
						<td>{{ r.stacking_mode }}</td>
						<td>{{ r.stack_job_id }}</td>
					</tr>
				</tbody>
			</table>
		</section>

		<section v-if="summary && summary.days.length">
			<h3>By day</h3>
			<table class="stats-table">
				<thead>
					<tr>
						<th>Day</th>
						<th>Pageviews</th>
						<th>Sessions</th>
						<th>Daily uniques</th>
						<th v-if="includeAdmin">Admin</th>
					</tr>
				</thead>
				<tbody>
					<tr v-for="d in summary.days" :key="d.day">
						<td>{{ d.day }}</td>
						<td>{{ d.pageviews }}</td>
						<td>{{ d.sessions }}</td>
						<td>{{ d.daily_uniques }}</td>
						<td v-if="includeAdmin">{{ d.admin_pageviews || 0 }}</td>
					</tr>
				</tbody>
			</table>
		</section>

		<section v-if="hasBreakdowns">
			<h3>Visitors by</h3>
			<div class="breakdown-grid">
				<div v-for="dim in ['country', 'device', 'browser', 'os']" :key="dim" class="breakdown-cell">
					<h4>{{ dim }}</h4>
					<table v-if="breakdowns[dim].length" class="stats-table">
						<thead>
							<tr><th>{{ dim }}</th><th>Sessions</th><th>Pageviews</th></tr>
						</thead>
						<tbody>
							<tr v-for="row in breakdowns[dim]" :key="row.value">
								<td>{{ row.value }}</td>
								<td>{{ row.sessions }}</td>
								<td>{{ row.pageviews }}</td>
							</tr>
						</tbody>
					</table>
					<div v-else class="breakdown-empty">no data</div>
				</div>
			</div>
		</section>

		<section v-if="tablesLoading && !pages.length && !referrers.length && !events.length">
			<div class="chart-loading">Loading tables…</div>
		</section>

		<section v-if="tablesError">
			<p class="section-hint">Tables failed to load: {{ tablesError }}</p>
		</section>

		<section v-if="pages.length || pathFilter">
			<h3>Top pages</h3>
			<p class="section-hint">
				Click a path to scope the whole dashboard to it, then read the chart and the
				By day table for its per-day pageviews. Matching is by prefix.
			</p>
			<table v-if="pages.length" class="stats-table">
				<thead>
					<tr><th>Path</th><th>Pageviews</th><th>Sessions</th></tr>
				</thead>
				<tbody>
					<tr v-for="p in pages" :key="p.path">
						<td class="mono">
							<button class="path-link" :class="{ active: p.path === pathFilter }"
								@click="setPathFilter(p.path)">{{ p.path }}</button>
						</td>
						<td>{{ p.pageviews }}</td>
						<td>{{ p.sessions }}</td>
					</tr>
				</tbody>
			</table>
			<div v-else class="breakdown-empty">No pages match this path in the selected range.</div>
		</section>

		<section v-if="referrers.length">
			<h3>Top referrers</h3>
			<table class="stats-table">
				<thead>
					<tr>
						<th></th>
						<th>Host</th>
						<th>Pageviews</th>
						<th>Sessions</th>
						<th>Distinct URLs</th>
					</tr>
				</thead>
				<tbody>
					<template v-for="r in referrers" :key="r.referrer_host">
						<tr>
							<td class="expand-cell">
								<button v-if="r.distinct_urls > 1" class="expand-btn"
									@click="toggleRefUrls(r.referrer_host)">
									{{ refUrls[r.referrer_host] ? '−' : '+' }}
								</button>
							</td>
							<td class="mono">{{ r.referrer_host }}</td>
							<td>{{ r.pageviews }}</td>
							<td>{{ r.sessions }}</td>
							<td>{{ r.distinct_urls }}</td>
						</tr>
						<tr v-if="refUrls[r.referrer_host]" class="expanded-row">
							<td></td>
							<td colspan="4">
								<table class="stats-table sub">
									<thead>
										<tr><th>URL</th><th>Pageviews</th><th>Sessions</th></tr>
									</thead>
									<tbody>
										<tr v-for="u in refUrls[r.referrer_host]" :key="u.referrer_url">
											<td class="mono url-cell">
												<a :href="u.referrer_url" target="_blank" rel="noopener">
													{{ u.referrer_url }}
												</a>
											</td>
											<td>{{ u.pageviews }}</td>
											<td>{{ u.sessions }}</td>
										</tr>
									</tbody>
								</table>
							</td>
						</tr>
					</template>
				</tbody>
			</table>
		</section>

		<section>
			<h3>
				Desktop pricing poll
				<span class="info-icon" @click.stop>?<span class="info-tooltip">
					Answers to "What would you pay for a desktop Eise.app?" on /download.
					People can change their answer, so only the last vote per session
					counts; earlier ones show up under "changed". "Would pay" excludes
					everyone who picked Nothing.
				</span></span>
			</h3>
			<!-- Shown even at zero. A panel that disappears when empty gives no way
			     to tell "nobody has voted" from "the request failed", and the poll
			     only lives on /download, so most sites will sit at zero legitimately. -->
			<div v-if="!pricePoll.totals.respondents" class="admin-msg">
				No answers yet on <code>{{ siteId }}</code> in this range.
				The poll is on /download; votes from localhost land on <code>eise-dev</code>.
			</div>
			<template v-else>
			<div class="totals poll-totals">
				<div class="stat">
					<div class="stat-label">Respondents</div>
					<div class="stat-value">{{ pricePoll.totals.respondents }}</div>
					<div class="stat-sub">
						{{ pricePoll.totals.clicks }} click{{ pricePoll.totals.clicks === 1 ? '' : 's' }},
						{{ pricePoll.totals.changed }} changed
					</div>
				</div>
				<div class="stat">
					<div class="stat-label">Would pay</div>
					<div class="stat-value">{{ pollShare(pricePoll.totals.would_pay) }}</div>
					<div class="stat-sub">{{ pricePoll.totals.would_pay }} of {{ pricePoll.totals.respondents }}</div>
				</div>
				<div class="stat">
					<div class="stat-label">Median price</div>
					<div class="stat-value">{{ money(pricePoll.totals.median_paying) }}</div>
					<div class="stat-sub">among those who would pay</div>
				</div>
				<div class="stat">
					<div class="stat-label">Avg per respondent</div>
					<div class="stat-value">{{ money(pricePoll.totals.average_all) }}</div>
					<div class="stat-sub">zeros included</div>
				</div>
			</div>
			<table class="stats-table">
				<thead>
					<tr><th>Answer</th><th>Respondents</th><th>Share</th><th></th></tr>
				</thead>
				<tbody>
					<tr v-for="row in pricePoll.items" :key="row.value">
						<td class="mono">{{ row.value === 0 ? 'Nothing' : '$' + row.value }}</td>
						<td>{{ row.respondents }}</td>
						<td>{{ pollShare(row.respondents) }}</td>
						<td class="poll-bar-cell">
							<span class="poll-bar" :class="{ zero: row.value === 0 }"
								:style="{ width: pollShare(row.respondents) }"></span>
						</td>
					</tr>
				</tbody>
			</table>
			</template>
		</section>

		<section v-if="events.length">
			<h3>Custom events</h3>
			<table class="stats-table">
				<thead>
					<tr><th></th><th>Event</th><th>Occurrences</th><th>Sessions</th><th></th></tr>
				</thead>
				<tbody>
					<template v-for="e in events" :key="e.event_name">
						<tr>
							<td class="expand-cell">
								<button class="expand-btn" @click="toggleEvent(e.event_name)">
									{{ expandedEvent === e.event_name ? '−' : '+' }}
								</button>
							</td>
							<td class="mono">{{ e.event_name }}</td>
							<td>{{ e.occurrences }}</td>
							<td>{{ e.sessions }}</td>
							<td class="chart-cell">
								<button class="chart-btn"
									:class="{ active: chartMetric === 'event:' + e.event_name }"
									@click="chartEvent(e.event_name)"
									title="Plot this event on the chart">
									📈
								</button>
							</td>
						</tr>
						<tr v-if="expandedEvent === e.event_name" class="expanded-row">
							<td></td>
							<td colspan="4">
								<div v-if="eventDetailLoading" class="admin-msg">Loading…</div>
								<div v-else-if="eventDetailError" class="admin-msg error">{{ eventDetailError }}</div>
								<div v-else-if="!eventDetail.length" class="admin-msg">No events in range.</div>
								<table v-else class="stats-table sub">
									<thead>
										<tr><th>When</th><th>Path</th><th>Details</th></tr>
									</thead>
									<tbody>
										<tr v-for="(row, i) in eventDetail" :key="i">
											<td class="mono">{{ formatTs(row.ts) }}</td>
											<td class="mono url-cell">{{ row.path || '—' }}</td>
											<td class="mono url-cell">
												<a v-if="propsUrl(row.props_json)" :href="propsUrl(row.props_json)" target="_blank" rel="noopener">
													{{ propsUrl(row.props_json) }}
												</a>
												<span v-else>{{ row.props_json || '—' }}</span>
											</td>
										</tr>
									</tbody>
								</table>
							</td>
						</tr>
					</template>
				</tbody>
			</table>
		</section>

		<div v-if="!loading && !tablesLoading && summary && !summary.days.length && !pages.length && !referrers.length && !events.length"
			class="admin-msg">
			No analytics data in this range yet.
		</div>
	</div>
</template>

<script setup>
import { ref, inject, onMounted, onBeforeUnmount, computed, watch, nextTick } from 'vue';

const { apiBase, authHeader, logout } = inject('adminAuth');

const RANGE_STORAGE_KEY = 'eise-admin-analytics-range';
const SITE_STORAGE_KEY = 'eise-admin-analytics-site';
const CHART_STORAGE_KEY = 'eise-admin-analytics-chart';
const OS_STORAGE_KEY = 'eise-admin-analytics-os';
const PATH_STORAGE_KEY = 'eise-admin-analytics-path';
// Typing in the path box refetches, but only once the user pauses.
const PATH_DEBOUNCE_MS = 400;

const ranges = [
	{ key: 'today', label: 'Today' },
	{ key: '24h',   label: 'Last 24h' },
	{ key: '7d',    label: 'Last 7 days' },
	{ key: '30d',   label: 'Last 30 days' },
	{ key: '90d',   label: 'Last 90 days' },
	{ key: 'custom', label: 'Custom' },
];

function isoDate(d) {
	const y = d.getFullYear();
	const m = String(d.getMonth() + 1).padStart(2, '0');
	const day = String(d.getDate()).padStart(2, '0');
	return `${y}-${m}-${day}`;
}
const todayISO = isoDate(new Date());
const customFrom = ref(todayISO);
const customTo = ref(todayISO);

const sites = ref([]);
const siteId = ref('');
const rangeKey = ref('7d');
const includeAdmin = ref(false);
const includeBots = ref(false);
const osFilter = ref('');
const osOptions = ref([]);
// Prefix filter on the pageview path. Empty means "all pages". Applies to
// every panel on this page, so the chart and the By day table become the
// per-day series for whatever section you are looking at.
const pathFilter = ref('');
// Suggestions come from the unfiltered top-pages list, kept around so the
// datalist doesn't collapse to one entry as soon as a filter is applied.
const pathOptions = ref([]);
let pathDebounce = null;
// The path value the dashboard was last refetched for, so a change that an
// explicit apply (Enter, the clear button, a click in Top pages) has already
// fetched does not queue a second round trip behind the debounce.
let lastAppliedPath = '';

const summary = ref(null);
const pages = ref([]);
const referrers = ref([]);
const events = ref([]);
const expandedEvent = ref(null);
const eventDetail = ref([]);
const eventDetailLoading = ref(false);
const eventDetailError = ref('');
const refUrls = ref({});
const breakdowns = ref({ country: [], device: [], os: [], browser: [] });
const EMPTY_POLL = {
	items: [],
	totals: {
		respondents: 0, clicks: 0, changed: 0, would_pay: 0,
		average_paying: null, median_paying: null, average_all: null, median_all: null,
	},
};
const pricePoll = ref(EMPTY_POLL);

// Every share on this panel is out of respondents, never clicks: one person
// who changed their mind twice must not count as three.
function pollShare(n) {
	const total = pricePoll.value.totals.respondents;
	return total ? `${((n / total) * 100).toFixed(1)}%` : '0%';
}

// Null means nobody has answered in a way that produces a price (e.g. every
// respondent picked Nothing), which is a real result rather than an error.
function money(v) {
	return v === null || v === undefined ? '—' : `$${Number(v).toFixed(2)}`;
}

const loading = ref(false);
// The three table panels load on a second request. They are the expensive
// two-thirds of /dashboard and are not what this page is usually opened for,
// so the chart and the stat tiles are not made to wait for them.
const tablesLoading = ref(false);
const error = ref('');
const tablesError = ref('');

const live = ref(null);
const LIVE_INTERVAL_MS = 15000;
let liveTimer = null;

const chartMetric = ref('sessions');
const chartBucket = ref('day');
const chartData = ref([]);
const chartData2 = ref([]);
const chartLoading = ref(false);
const chartHover = ref(null);

// Individual star ratings, loaded only while stack_rating is the chart metric.
const ratings = ref([]);
const ratingsLoading = ref(false);
const ratingsError = ref('');

// The endpoint caps at RATINGS_LIMIT. Say so rather than letting the count and
// average silently describe a truncated slice.
const RATINGS_LIMIT = 200;
const ratingsCapped = computed(() => ratings.value.length >= RATINGS_LIMIT);

const ratingsAverage = computed(() => {
	if (!ratings.value.length) return '0.0';
	const sum = ratings.value.reduce((s, r) => s + Number(r.rating || 0), 0);
	return (sum / ratings.value.length).toFixed(1);
});

// "1★ 13 · 2★ 3 · …" — the shape matters more than the mean here, because a
// bimodal split averages out to a middling number that describes nobody.
const ratingsDistribution = computed(() => {
	const counts = [1, 2, 3, 4, 5].map(
		(star) => `${star}★ ${ratings.value.filter((r) => Number(r.rating) === star).length}`,
	);
	return counts.join(' · ');
});

const chartEl = ref(null);
const chartSectionEl = ref(null);
const chartW = ref(800);
const chartH = 240;
const pad = { top: 12, right: 16, bottom: 32, left: 44 };
let chartResizeObserver = null;

const hasBreakdowns = computed(() =>
	['country', 'device', 'browser', 'os'].some(k => breakdowns.value[k]?.length)
);

function eventCount(name) {
	const e = events.value.find(x => x.event_name === name);
	return e ? Number(e.occurrences) || 0 : 0;
}

const stackFinishedCount = computed(() => eventCount('stack_finished'));

// Sessions, not occurrences: `export` fires once per format (8-bit PNG, 16-bit
// PNG, comparison video, cropped SER), so counting events would let one person
// saving four formats read as four successes.
const exportSessionsCount = computed(() => {
	const e = events.value.find(x => x.event_name === 'export');
	return e ? Number(e.sessions) || 0 : 0;
});

// Against ALL sessions, not just the ones that finished a stack. Export
// conversion answers "was the stack worth keeping"; this answers "did the
// visit produce anything at all".
const sessionExportRateLabel = computed(() => {
	const total = Number(summary.value?.totals?.sessions) || 0;
	if (!total) return '—';
	return `${((exportSessionsCount.value / total) * 100).toFixed(1)}%`;
});

// Conversion metrics are one event divided by another. Declared here rather
// than spread through the chart code, so adding the next one is a single entry
// instead of a dozen `=== 'some_metric'` checks to find and duplicate.
//
// `field` picks WHAT is counted:
//   'count'    - raw occurrences. What stack conversion has always used; the
//                stack-conversion-check script reproduces that exact number,
//                so it must not change.
//   'sessions' - distinct sessions, i.e. one vote per visit. Right for export,
//                because `export` fires once per button (8-bit PNG, 16-bit PNG,
//                comparison video, cropped SER), so a raw ratio would routinely
//                exceed 100% and one enthusiastic user would move a daily
//                number noticeably.
const CONVERSION_METRICS = {
	stack_conversion: { denominator: 'stack_start', numerator: 'stack_finished', field: 'count' },
	export_conversion: { denominator: 'stack_finished', numerator: 'export', field: 'sessions' },
	// Denominator is every session, so it reads against `pageview` rather than a
	// stack event. `field: 'sessions'` applies to both sides, so this is the
	// bucket's distinct sessions over the bucket's exporting sessions.
	session_export_rate: { denominator: 'pageview', numerator: 'export', field: 'sessions' },
};
const conversionOf = (key) => CONVERSION_METRICS[key] || null;
const activeConversion = computed(() => conversionOf(chartMetric.value));

function conversionLabel(key) {
	const cfg = conversionOf(key);
	if (!cfg) return '—';
	const pick = (name) => {
		const e = events.value.find(x => x.event_name === name);
		if (!e) return 0;
		return Number(cfg.field === 'sessions' ? e.sessions : e.occurrences) || 0;
	};
	const denom = pick(cfg.denominator);
	if (!denom) return '—';
	return `${((pick(cfg.numerator) / denom) * 100).toFixed(1)}%`;
}

const stackConversionLabel = computed(() => conversionLabel('stack_conversion'));
const exportConversionLabel = computed(() => conversionLabel('export_conversion'));

function currentRangeMs() {
	const now = Date.now();
	switch (rangeKey.value) {
		case 'today': {
			const d = new Date();
			d.setHours(0, 0, 0, 0);
			return { from: d.getTime(), to: now };
		}
		case '24h': return { from: now - 24 * 3600 * 1000, to: now };
		case '7d':  return { from: now - 7 * 24 * 3600 * 1000, to: now };
		case '30d': return { from: now - 30 * 24 * 3600 * 1000, to: now };
		case '90d': return { from: now - 90 * 24 * 3600 * 1000, to: now };
		case 'custom': {
			if (!customFrom.value || !customTo.value) return { from: null, to: null };
			const from = new Date(customFrom.value + 'T00:00:00').getTime();
			const to = new Date(customTo.value + 'T23:59:59.999').getTime();
			return { from, to };
		}
	}
	return { from: null, to: null };
}

// Restoring the saved filters and registering the watchers that save them
// both happen here, synchronously in setup, and in that order: the restore
// must not look like a user edit, and every later edit must be saved. Doing
// this inside onMounted meant the watchers only existed once the first load
// had come back from the network, so clearing the page path in that window
// changed the dashboard but never reached localStorage, and the filter came
// back on the next visit. Watchers created after an await are also outside
// the component's effect scope, so they outlived it.
try {
	const saved = JSON.parse(localStorage.getItem(RANGE_STORAGE_KEY) || 'null');
	if (saved && ranges.some(r => r.key === saved.rangeKey)) {
		rangeKey.value = saved.rangeKey;
		if (saved.customFrom) customFrom.value = saved.customFrom;
		if (saved.customTo) customTo.value = saved.customTo;
	}
} catch {}
try {
	const savedChart = JSON.parse(localStorage.getItem(CHART_STORAGE_KEY) || 'null');
	if (savedChart) {
		if (typeof savedChart.metric === 'string') chartMetric.value = savedChart.metric;
		if (savedChart.bucket === 'hour' || savedChart.bucket === 'day') chartBucket.value = savedChart.bucket;
	}
} catch {}
try {
	const savedOs = localStorage.getItem(OS_STORAGE_KEY);
	if (savedOs) osFilter.value = savedOs;
} catch {}
try {
	const savedPath = localStorage.getItem(PATH_STORAGE_KEY);
	if (savedPath) pathFilter.value = savedPath;
} catch {}
// The first load fetches whatever was restored, so that counts as applied.
lastAppliedPath = pathFilter.value;

watch([rangeKey, customFrom, customTo], () => {
	try {
		localStorage.setItem(RANGE_STORAGE_KEY, JSON.stringify({
			rangeKey: rangeKey.value,
			customFrom: customFrom.value,
			customTo: customTo.value,
		}));
	} catch {}
});

watch([chartMetric, chartBucket], () => {
	try {
		localStorage.setItem(CHART_STORAGE_KEY, JSON.stringify({
			metric: chartMetric.value,
			bucket: chartBucket.value,
		}));
	} catch {}
});

watch(siteId, async v => {
	try { if (v) localStorage.setItem(SITE_STORAGE_KEY, v); } catch {}
	if (v) {
		await fetchOsOptions();
		startLivePolling();
	}
});

watch(osFilter, v => {
	try { localStorage.setItem(OS_STORAGE_KEY, v || ''); } catch {}
	fetchLive();
});

watch(pathFilter, v => {
	try { localStorage.setItem(PATH_STORAGE_KEY, v || ''); } catch {}
	if (v === lastAppliedPath) return;
	cancelPathDebounce();
	pathDebounce = setTimeout(() => {
		pathDebounce = null;
		lastAppliedPath = pathFilter.value;
		fetchAll();
		fetchLive();
	}, PATH_DEBOUNCE_MS);
});

watch([includeAdmin, includeBots], () => fetchLive());

onMounted(async () => {
	await fetchSites();
	if (sites.value.length) {
		let savedSite = null;
		try { savedSite = localStorage.getItem(SITE_STORAGE_KEY); } catch {}
		// Setting this runs the watcher above, which loads the OS list and
		// starts the live poll.
		siteId.value = (savedSite && sites.value.some(s => s.site_id === savedSite))
			? savedSite
			: sites.value[0].site_id;
		await fetchAll();
	}

	document.addEventListener('visibilitychange', onVisibilityChange);

	await nextTick();
	measureChart();
	if (typeof ResizeObserver !== 'undefined' && chartEl.value) {
		chartResizeObserver = new ResizeObserver(() => measureChart());
		chartResizeObserver.observe(chartEl.value);
	} else {
		window.addEventListener('resize', measureChart);
	}
});

onBeforeUnmount(() => {
	cancelPathDebounce();
	if (chartResizeObserver) chartResizeObserver.disconnect();
	window.removeEventListener('resize', measureChart);
	document.removeEventListener('visibilitychange', onVisibilityChange);
	stopLivePolling();
});

function measureChart() {
	if (chartEl.value) {
		const w = chartEl.value.clientWidth;
		if (w > 0) chartW.value = w;
	}
}

function setRange(k) {
	rangeKey.value = k;
	fetchAll();
}

function setChartBucket(b) {
	chartBucket.value = b;
	fetchChart();
}

const pathSuggestions = computed(() => {
	const seen = new Set();
	for (const p of pathOptions.value) if (p) seen.add(p);
	for (const p of pages.value) if (p.path) seen.add(p.path);
	return [...seen];
});

function cancelPathDebounce() {
	if (pathDebounce) { clearTimeout(pathDebounce); pathDebounce = null; }
}

// Apply immediately (Enter, a click in Top pages, the clear button) rather
// than waiting out the debounce.
function applyPathNow() {
	cancelPathDebounce();
	lastAppliedPath = pathFilter.value;
	fetchAll();
	fetchLive();
}

function setPathFilter(path) {
	pathFilter.value = pathFilter.value === path ? '' : path;
	applyPathNow();
}

function clearPathFilter() {
	pathFilter.value = '';
	applyPathNow();
}

function commonParams() {
	const { from, to } = currentRangeMs();
	const params = new URLSearchParams();
	params.set('site_id', siteId.value);
	params.set('include_admin', includeAdmin.value ? '1' : '0');
	params.set('include_bots', includeBots.value ? '1' : '0');
	if (osFilter.value) params.set('os', osFilter.value);
	if (pathFilter.value) params.set('path', pathFilter.value);
	if (from != null && to != null) {
		params.set('from', String(from));
		params.set('to', String(to));
	}
	return params;
}

async function apiGet(path, extraParams) {
	const params = commonParams();
	if (extraParams) for (const [k, v] of Object.entries(extraParams)) params.set(k, v);
	const res = await fetch(`${apiBase}${path}?${params.toString()}`, {
		headers: { Authorization: authHeader.value },
		credentials: 'include',
	});
	if (res.status === 401) { logout(); throw new Error('unauthorized'); }
	if (!res.ok) throw new Error(`${path} failed (${res.status})`);
	return res.json();
}

async function fetchSites() {
	loading.value = true;
	error.value = '';
	try {
		const res = await fetch(`${apiBase}/admin/analytics/sites`, {
			headers: { Authorization: authHeader.value },
			credentials: 'include',
		});
		if (res.status === 401) return logout();
		if (!res.ok) throw new Error(`sites failed (${res.status})`);
		const body = await res.json();
		sites.value = body.items || [];
	} catch (e) {
		error.value = e.message;
	} finally {
		loading.value = false;
	}
}

async function fetchLive() {
	if (!siteId.value) return;
	try {
		const params = new URLSearchParams();
		params.set('site_id', siteId.value);
		params.set('include_admin', includeAdmin.value ? '1' : '0');
		params.set('include_bots', includeBots.value ? '1' : '0');
		if (osFilter.value) params.set('os', osFilter.value);
		if (pathFilter.value) params.set('path', pathFilter.value);
		const res = await fetch(`${apiBase}/admin/analytics/live?${params.toString()}`, {
			headers: { Authorization: authHeader.value },
			credentials: 'include',
		});
		if (res.status === 401) return logout();
		if (!res.ok) return;
		live.value = await res.json();
	} catch {}
}

async function fetchOsOptions() {
	if (!siteId.value) return;
	try {
		const params = new URLSearchParams();
		params.set('site_id', siteId.value);
		const res = await fetch(`${apiBase}/admin/analytics/os-list?${params.toString()}`, {
			headers: { Authorization: authHeader.value },
			credentials: 'include',
		});
		if (res.status === 401) return logout();
		if (!res.ok) return;
		const body = await res.json();
		osOptions.value = body.items || [];
	} catch {}
}

function startLivePolling() {
	stopLivePolling();
	fetchLive();
	liveTimer = setInterval(() => {
		if (document.visibilityState === 'visible') fetchLive();
	}, LIVE_INTERVAL_MS);
}

function stopLivePolling() {
	if (liveTimer) { clearInterval(liveTimer); liveTimer = null; }
}

function onVisibilityChange() {
	if (document.visibilityState === 'visible') fetchLive();
}

async function fetchAll() {
	if (!siteId.value) return;
	loading.value = true;
	error.value = '';
	tablesError.value = '';
	refUrls.value = {};
	expandedEvent.value = null;
	eventDetail.value = [];
	eventDetailError.value = '';
	try {
		// Its own request rather than another field on /dashboard: the poll is a
		// temporary panel, and a failure to read it must not blank the whole page.
		const [d, poll] = await Promise.all([
			apiGet('/admin/analytics/dashboard', { limit: '50', part: 'primary' }),
			apiGet('/admin/analytics/price-poll').catch(() => EMPTY_POLL),
		]);
		pricePoll.value = poll?.totals ? poll : EMPTY_POLL;
		summary.value = { range: d.range, include_admin: d.include_admin, totals: d.totals, days: d.days };
		breakdowns.value = d.breakdowns || { country: [], device: [], os: [], browser: [] };

		// Deliberately not awaited: the tables fill in behind the chart.
		fetchTables();
		await fetchChart();
		await nextTick();
		measureChart();
	} catch (err) {
		error.value = err.message;
	} finally {
		loading.value = false;
	}
}

// Top pages, Top referrers and Custom events. Separate from the primary
// request because they are the slow part: the custom-events query cannot use
// the event_name index (it filters with !=) and walks every event in the
// window, stack_ping included -- 235k rows over 30 days against 25k for the
// pageview-only queries.
//
// A failure here must leave the chart and totals standing, so it sets its own
// error rather than the page-level one.
async function fetchTables() {
	if (!siteId.value) return;
	tablesLoading.value = true;
	try {
		const d = await apiGet('/admin/analytics/dashboard', { limit: '50', part: 'secondary' });
		pages.value = d.pages || [];
		if (!pathFilter.value) pathOptions.value = (d.pages || []).map(p => p.path).filter(Boolean);
		referrers.value = d.referrers || [];
		events.value = d.events || [];

		// The chart can be pointed at a custom event, so this check has to wait
		// until the event list has actually arrived.
		if (chartMetric.value.startsWith('event:')) {
			const wanted = chartMetric.value.slice(6);
			if (!events.value.some(e => e.event_name === wanted)) {
				chartMetric.value = 'pageviews';
				await fetchChart();
			}
		}
	} catch (err) {
		tablesError.value = err.message;
	} finally {
		tablesLoading.value = false;
	}
}

async function fetchChart() {
	if (!siteId.value) return;
	chartLoading.value = true;
	chartHover.value = null;
	try {
		const conversion = activeConversion.value;
		if (conversion) {
			const [denom, numer] = await Promise.all([
				apiGet('/admin/analytics/timeseries', { bucket: chartBucket.value, event_name: conversion.denominator }),
				apiGet('/admin/analytics/timeseries', { bucket: chartBucket.value, event_name: conversion.numerator }),
			]);
			chartData.value = denom.items || [];
			chartData2.value = numer.items || [];
		} else if (chartMetric.value === 'returning') {
			const data = await apiGet('/admin/analytics/timeseries', { bucket: chartBucket.value, metric: 'returning' });
			chartData.value = data.items || [];
			chartData2.value = [];
		} else {
			const params = { bucket: chartBucket.value };
			if (chartMetric.value.startsWith('event:')) {
				params.event_name = chartMetric.value.slice(6);
			} else {
				params.event_name = 'pageview';
			}
			const data = await apiGet('/admin/analytics/timeseries', params);
			chartData.value = data.items || [];
			chartData2.value = [];
		}
	} catch (err) {
		error.value = err.message;
	} finally {
		chartLoading.value = false;
	}
	// Hung off fetchChart rather than a watcher so the ratings table picks up
	// every refresh path the chart already handles: metric change, date range,
	// site switch, admin/bot toggles.
	await fetchStackRatings();
}

async function fetchStackRatings() {
	if (chartMetric.value !== 'event:stack_rating') {
		ratings.value = [];
		return;
	}
	ratingsLoading.value = true;
	ratingsError.value = '';
	try {
		const body = await apiGet('/admin/analytics/stack-ratings', { limit: String(RATINGS_LIMIT) });
		ratings.value = body.items || [];
	} catch (err) {
		ratingsError.value = err.message;
		ratings.value = [];
	} finally {
		ratingsLoading.value = false;
	}
}

function chartEvent(name) {
	chartMetric.value = 'event:' + name;
	fetchChart();
	nextTick(() => {
		chartSectionEl.value?.scrollIntoView({ behavior: 'smooth', block: 'start' });
	});
}

function pickChartMetric(metric) {
	chartMetric.value = metric;
	fetchChart();
}

async function toggleEvent(name) {
	if (expandedEvent.value === name) {
		expandedEvent.value = null;
		return;
	}
	expandedEvent.value = name;
	eventDetail.value = [];
	eventDetailError.value = '';
	eventDetailLoading.value = true;
	try {
		const body = await apiGet('/admin/analytics/event-detail', { event_name: name, limit: '100' });
		eventDetail.value = body.items || [];
	} catch (err) {
		eventDetailError.value = err.message;
	} finally {
		eventDetailLoading.value = false;
	}
}

function formatTs(ts) {
	if (!ts) return '';
	const d = new Date(Number(ts));
	return d.toLocaleString();
}

function propsUrl(propsJson) {
	if (!propsJson) return null;
	try {
		const p = typeof propsJson === 'string' ? JSON.parse(propsJson) : propsJson;
		return typeof p.url === 'string' ? p.url : null;
	} catch { return null; }
}

async function toggleRefUrls(host) {
	if (refUrls.value[host]) {
		refUrls.value = { ...refUrls.value, [host]: null };
		return;
	}
	try {
		const body = await apiGet('/admin/analytics/referrers/urls', { host, limit: '25' });
		refUrls.value = { ...refUrls.value, [host]: body.items || [] };
	} catch (err) {
		error.value = err.message;
	}
}

// ---- Chart computations ----

const chartSeries = computed(() => {
	const conversion = activeConversion.value;
	const primary = chartData.value;
	const secondary = chartData2.value;
	if (!primary.length && !secondary.length) return [];
	const bucketMs = chartBucket.value === 'hour' ? 3600000 : 86400000;
	const map = new Map();
	for (const row of primary) map.set(Number(row.bucket_ts), row);
	const map2 = new Map();
	for (const row of secondary) map2.set(Number(row.bucket_ts), row);

	const allBuckets = [
		...primary.map(r => Number(r.bucket_ts)),
		...secondary.map(r => Number(r.bucket_ts)),
	];
	const dataStart = Math.min(...allBuckets);
	const dataEnd = Math.max(...allBuckets);

	const { from, to } = currentRangeMs();
	let start = from != null ? Math.floor(from / bucketMs) * bucketMs : dataStart;
	let end   = to   != null ? Math.floor(to   / bucketMs) * bucketMs : dataEnd;

	if (from == null) start = dataStart;
	if (to == null) end = dataEnd;

	const maxBuckets = 500;
	if ((end - start) / bucketMs > maxBuckets) {
		start = end - maxBuckets * bucketMs;
	}

	const out = [];
	for (let t = start; t <= end; t += bucketMs) {
		const row = map.get(t);
		const row2 = map2.get(t);
		const field = conversion ? conversion.field : 'count';
		const count = row ? Number(row[field]) || 0 : 0;
		const count2 = row2 ? Number(row2[field]) || 0 : 0;
		const rate = conversion && count > 0 ? (count2 / count) * 100 : 0;
		out.push({
			bucket_ts: t,
			count,
			sessions: row ? Number(row.sessions) || 0 : 0,
			uniques: row ? Number(row.uniques) || 0 : 0,
			count2,
			rate,
		});
	}
	return out;
});

const chartValues = computed(() => {
	if (activeConversion.value) {
		return chartSeries.value.map(r => r.rate);
	}
	const field = chartMetric.value === 'sessions' ? 'sessions'
		: chartMetric.value === 'uniques' ? 'uniques'
		: 'count';
	return chartSeries.value.map(r => r[field]);
});

const chartTotal = computed(() => {
	if (activeConversion.value) {
		const denom = chartSeries.value.reduce((s, r) => s + r.count, 0);
		const numer = chartSeries.value.reduce((s, r) => s + r.count2, 0);
		if (!denom) return '—';
		return `${((numer / denom) * 100).toFixed(1)}%`;
	}
	// Returning: use the distinct-session total from the dashboard summary.
	// Summing per-bucket counts would double-count sessions active in multiple buckets.
	if (chartMetric.value === 'returning') {
		return summary.value?.totals?.returning || 0;
	}
	return chartValues.value.reduce((s, v) => s + v, 0);
});

const chartValueUnit = computed(() => {
	if (chartMetric.value === 'pageviews') return 'pageviews';
	if (chartMetric.value === 'sessions') return 'sessions';
	if (chartMetric.value === 'uniques') return chartBucket.value === 'day' ? 'daily uniques' : 'unique visitors';
	if (chartMetric.value === 'returning') return 'returning visitors';
	if (activeConversion.value) return '%';
	if (chartMetric.value.startsWith('event:')) return chartMetric.value.slice(6);
	return '';
});

function niceMax(n) {
	if (n <= 0) return 1;
	const pow = Math.pow(10, Math.floor(Math.log10(n)));
	const rel = n / pow;
	let nice = 10;
	if (rel <= 1) nice = 1;
	else if (rel <= 2) nice = 2;
	else if (rel <= 5) nice = 5;
	return nice * pow;
}

const chartMax = computed(() => niceMax(Math.max(0, ...chartValues.value)));

const chartPoints = computed(() => {
	const n = chartValues.value.length;
	if (!n) return [];
	const max = chartMax.value;
	const plotW = chartW.value - pad.left - pad.right;
	const plotH = chartH - pad.top - pad.bottom;
	const step = n > 1 ? plotW / (n - 1) : 0;
	const conversion = activeConversion.value;
	return chartValues.value.map((v, i) => {
		const row = chartSeries.value[i];
		return {
			x: pad.left + i * step,
			y: pad.top + plotH * (1 - v / max),
			v,
			ts: row.bucket_ts,
			detail: conversion ? `${row.count2} / ${row.count} ${conversion.denominator}` : null,
		};
	});
});

const chartPath = computed(() => {
	const pts = chartPoints.value;
	if (!pts.length) return '';
	return pts.map((p, i) => (i === 0 ? 'M' : 'L') + p.x.toFixed(1) + ',' + p.y.toFixed(1)).join(' ');
});

const chartArea = computed(() => {
	const pts = chartPoints.value;
	if (!pts.length) return '';
	const baseY = pad.top + (chartH - pad.top - pad.bottom);
	const line = pts.map((p, i) => (i === 0 ? 'M' : 'L') + p.x.toFixed(1) + ',' + p.y.toFixed(1)).join(' ');
	return `${line} L${pts[pts.length-1].x.toFixed(1)},${baseY} L${pts[0].x.toFixed(1)},${baseY} Z`;
});

const yTicks = computed(() => {
	const max = chartMax.value;
	const plotH = chartH - pad.top - pad.bottom;
	const isConversion = !!activeConversion.value;
	return [0, 0.25, 0.5, 0.75, 1].map(f => {
		const v = max * f;
		return {
			y: pad.top + plotH * (1 - f),
			label: isConversion ? `${v.toFixed(v < 10 ? 1 : 0)}%` : Math.round(v),
		};
	});
});

function formatChartValue(v) {
	if (activeConversion.value) {
		return (Number(v) || 0).toFixed(1);
	}
	return v;
}

const xTicks = computed(() => {
	const pts = chartPoints.value;
	if (!pts.length) return [];
	const targetCount = Math.max(2, Math.min(8, Math.floor(chartW.value / 90)));
	const step = Math.max(1, Math.floor((pts.length - 1) / targetCount));
	const ticks = [];
	for (let i = 0; i < pts.length; i += step) {
		ticks.push({ x: pts[i].x, label: formatBucketShort(pts[i].ts) });
	}
	const lastIdx = pts.length - 1;
	if (ticks.length && ticks[ticks.length - 1].x !== pts[lastIdx].x) {
		ticks.push({ x: pts[lastIdx].x, label: formatBucketShort(pts[lastIdx].ts) });
	}
	return ticks;
});

function formatBucketShort(ts) {
	const d = new Date(Number(ts));
	if (chartBucket.value === 'hour') {
		return d.toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit' });
	}
	return d.toLocaleDateString([], { month: 'short', day: 'numeric' });
}

function formatBucketFull(ts) {
	const d = new Date(Number(ts));
	if (chartBucket.value === 'hour') {
		return d.toLocaleString([], {
			weekday: 'short', month: 'short', day: 'numeric',
			hour: '2-digit', minute: '2-digit',
		});
	}
	return d.toLocaleDateString([], {
		weekday: 'short', year: 'numeric', month: 'short', day: 'numeric',
	});
}

function onChartMove(e) {
	const pts = chartPoints.value;
	if (!pts.length || !chartEl.value) return;
	const rect = chartEl.value.getBoundingClientRect();
	const scaleX = chartW.value / rect.width;
	const x = (e.clientX - rect.left) * scaleX;
	let nearest = pts[0], minDist = Infinity;
	for (const p of pts) {
		const d = Math.abs(p.x - x);
		if (d < minDist) { minDist = d; nearest = p; }
	}
	chartHover.value = {
		x: nearest.x,
		y: nearest.y,
		value: nearest.v,
		label: formatBucketFull(nearest.ts),
		detail: nearest.detail,
	};
}

const tooltipStyle = computed(() => {
	if (!chartHover.value) return {};
	const plotW = chartW.value;
	const pct = chartHover.value.x / plotW;
	const alignRight = pct > 0.7;
	const scale = chartEl.value ? (chartEl.value.clientWidth / chartW.value) : 1;
	const leftPx = chartHover.value.x * scale;
	const topPx = chartHover.value.y * scale;
	return {
		left: `${leftPx}px`,
		top: `${topPx}px`,
		transform: alignRight ? 'translate(-100%, -100%) translate(-8px, -8px)' : 'translate(0, -100%) translate(8px, -8px)',
	};
});
</script>

<style scoped>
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
.date-inputs { display: flex; align-items: center; gap: 6px; }
.date-inputs input[type="date"] {
	padding: 6px 8px; font-size: 13px; border: 1px solid #ccc; border-radius: 4px;
	background: white;
}
.date-inputs span { color: #888; }
.path-input { display: flex; align-items: center; gap: 4px; }
.path-input input {
	padding: 6px 10px; font-size: 13px; border: 1px solid #ccc; border-radius: 4px;
	background: white; min-width: 200px; font-family: monospace;
}
.path-clear {
	padding: 4px 9px; background: #f0f0f0; border: 1px solid #ddd;
	border-radius: 4px; cursor: pointer; font-size: 15px; line-height: 1; color: #555;
}
.path-clear:hover { background: #e4e4e4; }

.active-filter {
	display: flex; align-items: center; flex-wrap: wrap; gap: 8px;
	margin: 0 0 1.5rem; padding: 8px 12px;
	background: #eaf5e5; border: 1px solid #8CCF7E; border-radius: 6px;
	font-size: 13px; color: #333;
}
.active-filter code { font-size: 13px; }
.active-filter button {
	padding: 4px 10px; background: white; border: 1px solid #7ABF6E;
	border-radius: 4px; cursor: pointer; font-size: 12px; color: #333;
}
.active-filter button:hover { background: #f4faf2; }

.section-hint { margin: -4px 0 10px; font-size: 12px; color: #666; }
.path-link {
	padding: 0; background: none; border: none; cursor: pointer;
	font: inherit; color: #333; text-align: left;
	text-decoration: underline dotted #8CCF7E;
	text-underline-offset: 3px;
}
.path-link:hover { text-decoration: underline solid #7ABF6E; text-underline-offset: 3px; }
.path-link.active { font-weight: bold; }
.btn-refresh {
	padding: 8px 16px; background: #eee; color: #333; border: none;
	border-radius: 5px; font-size: 13px; cursor: pointer;
}
.btn-refresh:disabled { opacity: 0.5; cursor: not-allowed; }

/* Grid, not flex: flex sized every box to its own label, so one long title
   like "Sessions with an export" made a box twice the width of its neighbours
   and left a ragged second row. Equal columns that wrap instead. */
.totals {
	display: grid;
	grid-template-columns: repeat(auto-fit, minmax(128px, 1fr));
	gap: 0.75rem; margin-bottom: 1.5rem;
}
.stat {
	background: #f7f7f7; padding: 12px 16px; border-radius: 6px;
	min-width: 0;
	text-align: left;
	font: inherit; color: inherit;
	border: 2px solid transparent;
	/* Column + margin-top:auto on the value lines every figure up along the
	   bottom of the row, however many lines its title took. Grid stretches the
	   cells to equal height, so no min-height guess is needed. */
	display: flex; flex-direction: column;
}
button.stat {
	cursor: pointer;
	transition: background 0.15s, border-color 0.15s;
}
button.stat:hover { background: #eee; }
button.stat.active {
	background: #eaf5e5; border-color: #8CCF7E;
}
/* Wraps, and reserves two lines, so every value in the row sits on the same
   baseline whether its title is "Sessions" or "Sessions with an export". */
/* Block, not flex: as a flex container the "?" became its own flex item and
   dropped to a line of its own as soon as the title wrapped. Inline-block keeps
   it tucked against the last word. */
.stat-label {
	font-size: 11px; text-transform: uppercase; color: #666; margin-bottom: 4px;
	display: block; line-height: 1.25;
}
.stat-label .info-icon { margin-left: 4px; vertical-align: -2px; }
.stat-value { font-size: 22px; font-weight: bold; color: #111; margin-top: auto; }
.stat-sub { font-size: 11px; color: #666; margin-top: 2px; }

/* Pricing poll. The bar cell is the widest column so the distribution reads
   at a glance; the table beside it carries the exact numbers. */
.poll-totals { margin-bottom: 1rem; }
.poll-bar-cell { width: 45%; }
.poll-bar {
	display: block;
	height: 10px;
	min-width: 2px;
	border-radius: 5px;
	background: #8CCF7E;
}
/* "Nothing" is not a price, so it reads as grey rather than joining the scale. */
.poll-bar.zero { background: #c9c9c9; }

.live-dot {
	display: inline-block;
	width: 8px; height: 8px; border-radius: 50%;
	background: #8CCF7E;
	box-shadow: 0 0 0 0 rgba(140, 207, 126, 0.7);
	animation: live-pulse 1.8s ease-out infinite;
}
.live-dot.idle {
	background: #bbb;
	animation: none;
	box-shadow: none;
}
@keyframes live-pulse {
	0%   { box-shadow: 0 0 0 0 rgba(140, 207, 126, 0.6); }
	70%  { box-shadow: 0 0 0 6px rgba(140, 207, 126, 0); }
	100% { box-shadow: 0 0 0 0 rgba(140, 207, 126, 0); }
}

.info-icon {
	display: inline-flex; align-items: center; justify-content: center;
	width: 14px; height: 14px; border-radius: 50%;
	background: #ddd; color: #555; font-size: 10px; font-weight: bold;
	cursor: help; position: relative;
}
.info-icon:hover { background: #8CCF7E; color: #111; }
.info-tooltip {
	position: absolute; bottom: calc(100% + 6px); left: 50%;
	transform: translateX(-50%);
	background: #333; color: #fff;
	padding: 8px 10px; border-radius: 5px;
	font-size: 12px; font-weight: normal; line-height: 1.4;
	text-transform: none; letter-spacing: normal;
	width: 240px; text-align: left;
	opacity: 0; pointer-events: none;
	transition: opacity 0.15s;
	z-index: 20;
	box-shadow: 0 2px 10px rgba(0,0,0,0.2);
}
.info-tooltip::after {
	content: ''; position: absolute; top: 100%; left: 50%;
	transform: translateX(-50%);
	border: 5px solid transparent; border-top-color: #333;
}
.info-icon:hover .info-tooltip { opacity: 1; }

section { margin-bottom: 2rem; }
section h3 { font-size: 15px; margin-bottom: 8px; color: #333; }

/* Stars use the app's gilt token (app.vue sets it on html) rather than a new
   colour; the unfilled half is the same grey as other muted text here. */
.ratings-summary { font-size: 12px; font-weight: normal; color: #666; margin-left: 8px; }
.ratings-dist { margin-left: 8px; color: #888; }
.rating-cell { color: var(--eise-gilt); white-space: nowrap; letter-spacing: 1px; }
.rating-dim { color: #ddd; }

.chart-section {
	background: #fafafa; padding: 16px; border-radius: 6px;
	margin-bottom: 2rem;
}
.chart-controls {
	display: flex; align-items: flex-end; gap: 1.5rem;
	margin-bottom: 12px; flex-wrap: wrap;
}
.chart-total { margin-left: auto; text-align: right; }
.chart-container {
	position: relative; width: 100%; min-height: 240px;
}
.chart-svg { display: block; height: 240px; }
.chart-grid { stroke: #e5e5e5; stroke-width: 1; }
.chart-area { fill: rgba(140, 207, 126, 0.25); }
.chart-line { fill: none; stroke: #7ABF6E; stroke-width: 2; stroke-linejoin: round; }
.chart-dot { fill: #7ABF6E; stroke: white; stroke-width: 2; }
.chart-cursor { stroke: #999; stroke-width: 1; stroke-dasharray: 3 3; }
.chart-axis-label {
	fill: #666; font-size: 11px;
	font-family: ui-sans-serif, system-ui, sans-serif;
}
.chart-tooltip {
	position: absolute;
	background: #333; color: white;
	padding: 6px 10px; border-radius: 5px;
	font-size: 12px; pointer-events: none;
	box-shadow: 0 2px 10px rgba(0,0,0,0.2);
	white-space: nowrap;
	z-index: 5;
}
.chart-tooltip .tooltip-time { color: #ccc; font-size: 11px; margin-bottom: 2px; }
.chart-tooltip .tooltip-value { font-size: 13px; color: #fff; font-weight: 500; }
.chart-tooltip .tooltip-value strong { font-size: 15px; color: #fff; font-weight: 700; }
.chart-tooltip .tooltip-detail { color: #ccc; font-size: 11px; margin-top: 2px; }
.chart-empty, .chart-loading {
	position: absolute; inset: 0;
	display: flex; align-items: center; justify-content: center;
	color: #999; font-size: 13px;
	pointer-events: none;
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
.stats-table td.mono, .stats-table td.url-cell {
	font-family: ui-monospace, "SF Mono", Menlo, Consolas, monospace;
	font-size: 12px; word-break: break-all;
}
.stats-table.sub { margin: 4px 0 8px; background: #fafafa; }
.stats-table.sub th { background: #efefef; }
.expand-cell {
	width: 22px; padding: 6px 2px 6px 4px; text-align: center;
}
.chart-cell { width: 40px; text-align: right; }
.expand-btn {
	width: 18px; height: 18px; border: 1px solid #ddd; background: #fff;
	border-radius: 50%; cursor: pointer; font-weight: bold; font-size: 11px;
	color: #666; line-height: 1; padding: 0;
	display: inline-flex; align-items: center; justify-content: center;
	transition: background 0.15s, border-color 0.15s, color 0.15s;
}
.expand-btn:hover { background: #f0f0f0; border-color: #bbb; color: #333; }
@media (max-width: 640px) {
	.expand-cell { padding: 4px 0 4px 2px; width: 20px; }
	.expand-btn { width: 16px; height: 16px; font-size: 10px; }
}
.chart-btn {
	width: 28px; height: 24px; border: 1px solid #ccc; background: white;
	border-radius: 4px; cursor: pointer; font-size: 12px;
	line-height: 1; padding: 0;
}
.chart-btn:hover { background: #f0f0f0; }
.chart-btn.active {
	background: #8CCF7E; border-color: #7ABF6E;
}
.expanded-row td { padding: 0; background: #fafafa; }
.url-cell a { color: #1a5a99; text-decoration: none; }
.url-cell a:hover { text-decoration: underline; }

.admin-msg { text-align: center; padding: 2rem 1rem; color: #666; }
.admin-msg.error { color: #a33; }

.breakdown-grid {
	display: grid; gap: 1rem;
	grid-template-columns: repeat(auto-fit, minmax(240px, 1fr));
}
.breakdown-cell { background: #fafafa; padding: 12px; border-radius: 6px; }
.breakdown-cell h4 {
	margin: 0 0 8px; font-size: 12px; text-transform: uppercase;
	color: #555; font-weight: bold;
}
.breakdown-empty { color: #999; font-size: 12px; padding: 6px 0; }
</style>
