// Reconstructing how a gallery submission was made, for rows published before
// the client started saying so.
//
// There is no join key. Submissions store a raw IP; analytics stores a daily
// salted visitor hash and no user agent. So this matches on time, using the one
// event that only ever fires on one of the two publish paths:
//
//   publish_open  -> fired by the post-processor's publish buttons
//                    (components/PostProcessor.vue, openPublishModal)
//   nothing       -> the gallery page's "Upload an Eise stack" file picker
//                    (pages/gallery.vue, handleFileSelect)
//
// Having matched a publish_open we have its session_id, and the last
// stack_finished / post_open before it says what the post-processor was
// holding when the modal opened. Note that a session is the `_eise_sid` cookie
// with a 13-month max-age, i.e. a persistent visitor and NOT a visit: "this
// session stacked something once" is worthless as a per-image verdict, which
// is why only the last-event-before-publish ordering is used.
//
// Event ts is client-supplied when within 10 minutes of server time, so every
// result carries its delta and its candidate count. Nothing here is proof.

export const VERDICT = {
	STACKED: 'STACKED HERE',
	LOADED: 'LOADED FILE',
	REIMPORTED: 'RE-IMPORTED EISE EXPORT',
	PICKER: 'PICKER UPLOAD',
	UNKNOWN: 'unknown',
};

// Verdict -> the pipeline vocabulary in utils/eiseMetadata.js.
//
// Deliberately conservative, because analytics has no "the user moved a
// slider" event. A stack that was then sharpened is indistinguishable from one
// published untouched, so both become 'stacked' and nothing here ever claims
// 'stacked+postprocessed'. ('export' events in the gap are not evidence: the
// processed export is the default button and its output equals its input when
// every setting is still at default.)
//
// The same doubt applies to an opened file, which is why LOADED does not map
// straight to 'postprocessed'. A post_open proves the post-processor had the
// file on screen, not that anything was done to it — see pipelineForVerdict.
//
// Rows written this way are marked provenance_source='analytics_backfill' so
// they are never mistaken for the client's own answer.
export const VERDICT_TO_PIPELINE = {
	[VERDICT.STACKED]: 'stacked',
	[VERDICT.LOADED]: 'postprocessed',
	[VERDICT.REIMPORTED]: 'postprocessed',
	[VERDICT.PICKER]: 'unknown',
	[VERDICT.UNKNOWN]: 'unknown',
};

// A publish this soon after the file appeared on screen cannot have had any
// post-processing applied: the modal was opened before there was time to touch
// a control, let alone wait for a render. Measured against the real data, 14 of
// 53 loaded-file rows sit under this line and four of them are 1 second.
// Past it we genuinely do not know, so 'postprocessed' stays a presumption —
// which is what provenance_source='analytics_backfill' already announces.
export const NO_TIME_TO_PROCESS_S = 10;

export function pipelineForVerdict(verdict, { secondsSinceOpen = null } = {}) {
	if ((verdict === VERDICT.LOADED || verdict === VERDICT.REIMPORTED)
		&& secondsSinceOpen !== null && secondsSinceOpen <= NO_TIME_TO_PROCESS_S) {
		return 'imported';
	}
	return VERDICT_TO_PIPELINE[verdict] || 'unknown';
}

const LOOKBACK_MS = 60 * 60 * 1000;
const EISE_EXPORT_NAME = /_processed(_16bit)?[^/]*\.(png|jpe?g|tiff?)$/i;

function parseProps(json) {
	try { return JSON.parse(json || '{}'); } catch { return {}; }
}

// What the post-processor held when `openTs` fired.
function heldAt(events, openTs) {
	const prior = events
		.filter(e => ['stack_finished', 'post_open'].includes(e.event_name))
		.filter(e => Number(e.ts) <= openTs && openTs - Number(e.ts) <= LOOKBACK_MS);
	if (!prior.length) {
		return { verdict: VERDICT.UNKNOWN, detail: 'no stack_finished/post_open in the hour before' };
	}
	const last = prior.reduce((a, b) => (Number(a.ts) > Number(b.ts) ? a : b));
	const agoS = Math.round((openTs - Number(last.ts)) / 1000);
	if (last.event_name === 'stack_finished') {
		return { verdict: VERDICT.STACKED, detail: `stack_finished ${agoS}s before`, secondsSinceOpen: agoS };
	}
	const filename = parseProps(last.props_json).filename || '?';
	return {
		// The export naming convention from PostProcessor.vue's
		// download16BitProcessedPNG: the file was made here, then re-imported.
		verdict: EISE_EXPORT_NAME.test(filename) ? VERDICT.REIMPORTED : VERDICT.LOADED,
		detail: `post_open ${agoS}s before: ${String(filename).slice(0, 48)}`,
		sourceFilename: filename,
		secondsSinceOpen: agoS,
	};
}

/**
 * Classify every submission in a window.
 *
 * @param {object} opts
 * @param {import('@libsql/client').Client} opts.gallery
 * @param {import('@libsql/client').Client} opts.analytics
 * @param {number} opts.since          epoch ms
 * @param {number} [opts.windowMs]     how long before a submission to look for publish_open
 * @param {string} [opts.siteId]
 * @returns {Promise<Array<{submission: object, verdict: string, pipeline: string, detail: string, candidates: number, deltaS: number|null}>>}
 */
export async function classifySubmissions({ gallery, analytics, since, windowMs = 15 * 60 * 1000, siteId = 'eise-prod' }) {
	const submissions = (await gallery.execute({
		sql: `SELECT id, name, title, status, created_at, width, height, pipeline, provenance_source
		      FROM submissions WHERE created_at >= ? ORDER BY created_at DESC`,
		args: [since],
	})).rows;

	const opens = (await analytics.execute({
		sql: `SELECT ts, session_id, props_json FROM events
		      WHERE site_id = ? AND event_name = 'publish_open' AND ts >= ? ORDER BY ts DESC`,
		args: [siteId, since - windowMs],
	})).rows;

	const sessionCache = new Map();
	async function eventsFor(sessionId) {
		if (!sessionCache.has(sessionId)) {
			sessionCache.set(sessionId, (await analytics.execute({
				sql: `SELECT ts, event_name, props_json FROM events WHERE session_id = ? ORDER BY ts`,
				args: [sessionId],
			})).rows);
		}
		return sessionCache.get(sessionId);
	}

	const results = [];
	for (const submission of submissions) {
		const created = Number(submission.created_at);
		// A publish_open at or just before the submission. The 60s of slack on
		// the near side absorbs client-clock skew, which can land the event
		// marginally after the server-stamped row it produced.
		const candidates = opens.filter(o => created - Number(o.ts) >= -60e3 && created - Number(o.ts) <= windowMs);

		if (!candidates.length) {
			results.push({
				submission, verdict: VERDICT.PICKER, pipeline: pipelineForVerdict(VERDICT.PICKER),
				// An ad blocker would look the same, so this is a presumption.
				detail: 'no publish_open nearby', candidates: 0, deltaS: null,
			});
			continue;
		}

		const best = candidates.reduce((a, b) =>
			(Math.abs(created - Number(a.ts)) < Math.abs(created - Number(b.ts)) ? a : b));
		const held = heldAt(await eventsFor(best.session_id), Number(best.ts));
		results.push({
			submission,
			verdict: held.verdict,
			pipeline: pipelineForVerdict(held.verdict, { secondsSinceOpen: held.secondsSinceOpen ?? null }),
			secondsSinceOpen: held.secondsSinceOpen ?? null,
			detail: held.detail,
			sourceFilename: held.sourceFilename || null,
			publishSource: parseProps(best.props_json).source || null,
			candidates: candidates.length,
			deltaS: Math.round((created - Number(best.ts)) / 1000),
		});
	}
	return results;
}

export function openClients(createClient, env = process.env) {
	if (!env.BUNNY_DATABASE_URL) throw new Error('BUNNY_DATABASE_URL not set');
	if (!env.ANALYTICS_DB_URL) throw new Error('ANALYTICS_DB_URL not set');
	return {
		gallery: createClient({ url: env.BUNNY_DATABASE_URL, authToken: env.BUNNY_DATABASE_AUTH_TOKEN }),
		analytics: createClient({ url: env.ANALYTICS_DB_URL, authToken: env.ANALYTICS_DB_TOKEN }),
	};
}
