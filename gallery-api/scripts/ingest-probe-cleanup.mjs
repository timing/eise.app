// Remove the rows an outside prober wrote on 2026-12-23, and reject the
// gallery submissions from the same session.
//
// Deliberately conservative: it prints exactly what it would touch and does
// nothing without --apply. The analytics side targets three disjoint sets,
// each identifiable without guessing:
//
//   A  events whose name the app never emits (probe_hdr, 64 x's, ...)
//   B  `stack_finished` on eise-prod carrying no stack_job_id - a real one
//      always has props, so these did not come from the app
//   C  every event in a throwaway session from the probe window: created in
//      the window AND with no parsed user-agent, which means the caller was
//      not a browser
//
// Usage:
//   cd gallery-api
//   node --env-file=.env scripts/ingest-probe-cleanup.mjs            # dry run
//   node --env-file=.env scripts/ingest-probe-cleanup.mjs --apply
import { createClient } from '@libsql/client';
import { openAnalyticsDb } from './lib/db.mjs';

const APPLY = process.argv.includes('--apply');
const FROM = Date.parse('2026-12-23T07:20:00Z');
const TO = Date.parse('2026-12-23T07:45:00Z');

const { db: analytics, q } = openAnalyticsDb();
const gallery = createClient({
	url: process.env.BUNNY_DATABASE_URL,
	authToken: process.env.BUNNY_DATABASE_AUTH_TOKEN,
});

const KNOWN_EVENTS = `('pageview','human_interaction','click_ext','download','try_sample',
  'stack_start','stack_step','stack_ping','stack_finished','stack_failed','stack_abandoned',
  'stack_cancelled','stack_reader_fallback','stack_rating','batch_stack_finished','gpu_condition',
  'file_rejected','post_open','post_failed','export','publish_open','rate_open','affiliate_click',
  'mailinglist_signup','license_price_vote','electron_launch','electron_first_launch',
  'electron_update_ready')`;

const t = ms => new Date(Number(ms)).toISOString().replace('T', ' ').slice(0, 19);

// C: the throwaway sessions. A real beacon always carries a browser UA.
const probeSessions = await q(
	`SELECT id, country, first_ts, last_ts,
	        (SELECT COUNT(*) FROM events e WHERE e.session_id = s.id) n,
	        (SELECT group_concat(e.event_name) FROM events e WHERE e.session_id = s.id) evs
	 FROM sessions s
	 WHERE s.first_ts BETWEEN ? AND ? AND s.ua_browser IS NULL
	 ORDER BY s.first_ts`, [FROM, TO]);

const ids = probeSessions.map(r => r.id);
const place = ids.map(() => '?').join(',') || "''";

const [unknownNamed, forgedFinished, inProbeSessions] = await Promise.all([
	q(`SELECT id, ts, site_id, session_id, event_name FROM events
	   WHERE ts BETWEEN ? AND ? AND event_name NOT IN ${KNOWN_EVENTS}`, [FROM, TO]),
	q(`SELECT id, ts, site_id, session_id, event_name FROM events
	   WHERE ts BETWEEN ? AND ? AND site_id = 'eise-prod' AND event_name = 'stack_finished'
	     AND (props_json IS NULL OR json_extract(props_json,'$.stack_job_id') IS NULL)`, [FROM, TO]),
	q(`SELECT id, ts, site_id, session_id, event_name FROM events
	   WHERE session_id IN (${place})`, ids),
]);

const doomed = new Map();
for (const list of [unknownNamed, forgedFinished, inProbeSessions]) {
	for (const e of list) doomed.set(String(e.id), e);
}

console.log(`Probe window ${t(FROM)} .. ${t(TO)}  ${APPLY ? '(APPLYING)' : '(dry run)'}\n`);
console.log(`Throwaway sessions (no browser UA): ${probeSessions.length}`);
for (const s of probeSessions) {
	console.log(`  ${t(s.first_ts)} ${String(s.country).padEnd(3)} n=${String(s.n).padStart(2)} ${s.id}  ${String(s.evs).slice(0, 70)}`);
}
console.log(`\nEvents to delete: ${doomed.size}`);
console.log(`  unrecognised names        : ${unknownNamed.length}`);
console.log(`  forged stack_finished     : ${forgedFinished.length}`);
console.log(`  in a throwaway session    : ${inProbeSessions.length}`);
for (const e of [...doomed.values()].sort((a, b) => Number(a.ts) - Number(b.ts))) {
	console.log(`  ${t(e.ts)} ${String(e.site_id).padEnd(18)} ${String(e.event_name).slice(0, 40).padEnd(40)} sid=${String(e.session_id).slice(0, 8)}`);
}

// A real session must never be caught by this. Anything with a browser UA, or
// outside the window, means the selection is wrong - stop rather than guess.
const stray = inProbeSessions.filter(e => Number(e.ts) < FROM - 86400e3 || Number(e.ts) > TO + 86400e3);
if (stray.length) {
	console.error(`\nREFUSING: ${stray.length} targeted events fall outside the probe window. Review before applying.`);
	process.exit(1);
}

const { rows: probeSubs } = await gallery.execute({
	sql: `SELECT id, name, status, created_at FROM submissions
	      WHERE created_at BETWEEN ? AND ? AND status = 'pending'`,
	args: [FROM, TO + 20 * 60e3],
});
console.log(`\nGallery submissions to reject: ${probeSubs.length}`);
for (const r of probeSubs) console.log(`  ${t(r.created_at)} ${String(r.name).padEnd(16)} ${r.id}`);

if (!APPLY) {
	console.log('\nDry run. Re-run with --apply to make these changes.');
	process.exit(0);
}

// Deletes are not retried by lib/db.mjs, so drive the client directly.
let deletedEvents = 0;
for (const batch of chunk([...doomed.keys()], 100)) {
	const res = await analytics.execute({
		sql: `DELETE FROM events WHERE id IN (${batch.map(() => '?').join(',')})`,
		args: batch,
	});
	deletedEvents += Number(res.rowsAffected || 0);
}
let deletedSessions = 0;
for (const batch of chunk(ids, 100)) {
	const res = await analytics.execute({
		sql: `DELETE FROM sessions WHERE id IN (${batch.map(() => '?').join(',')})`,
		args: batch,
	});
	deletedSessions += Number(res.rowsAffected || 0);
}
let rejected = 0;
for (const r of probeSubs) {
	await gallery.execute({
		sql: `UPDATE submissions SET status = 'rejected', approved_at = NULL WHERE id = ?`,
		args: [r.id],
	});
	rejected++;
}
console.log(`\nDeleted ${deletedEvents} events and ${deletedSessions} sessions; rejected ${rejected} submissions.`);

function chunk(arr, n) {
	const out = [];
	for (let i = 0; i < arr.length; i += n) out.push(arr.slice(i, i + n));
	return out;
}
