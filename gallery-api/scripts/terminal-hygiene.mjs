// Two lifecycle-hygiene checks on stack jobs, both scoped per stack_job_id.
//
// 1. PINGS AFTER THE TERMINAL. app.vue's 2s stack_ping heartbeat is stopped by
//    whichever handler saw the job end. Any site that reports a terminal event
//    without telling app.vue leaves the heartbeat running to its 300-ping /
//    10-minute cap, so the job keeps shipping last_step="none" rows long after
//    it is dead (job 00iboeg2: a Nikon HE NEF that failed at 52ms, then ~160
//    pings). Those rows are pure write volume and they make the admin timeline
//    unreadable.
//
// 2. DUPLICATE TERMINALS. Both app.vue and FileUploader listen to the bus
//    `stack-failed` event and both fire their own stack_failed beacon, so a
//    reader-emitted failure can report twice with different failed_in values.
//    Outcome queries resolve per job and take the FIRST terminal, so this does
//    not skew the funnel — it skews failed_in / reason tables.
//
// Usage: cd gallery-api && node --env-file=.env scripts/terminal-hygiene.mjs [days=14]
import { openAnalyticsDb } from './lib/db.mjs';

const { db, q, qAll } = openAnalyticsDb();

const days = Number(process.argv[2] || 14);
const sinceMs = Date.now() - days * 24 * 60 * 60 * 1000;

// Own-footage only, same guard the other stack scripts use.
const OWN = `site_id='eise-prod' AND COALESCE(role,'')!='admin' AND bot IS NULL`;
const JOB = `json_extract(props_json,'$.stack_job_id')`;

// A ping already in flight when the terminal fired is not a leak, so ignore
// anything within one heartbeat interval of the terminal.
const GRACE_MS = 2500;

const [afterTerminal, worstJobs, dupes] = await qAll([
	[`
		WITH term AS (
			SELECT session_id sid, ${JOB} job_id,
			       event_name ename,
			       COALESCE(json_extract(props_json,'$.failed_in'),'-') failed_in,
			       MIN(ts) t_end
			FROM events
			WHERE ts >= ? AND ${OWN} AND ${JOB} IS NOT NULL
			  AND event_name IN ('stack_finished','stack_failed','stack_cancelled')
			GROUP BY sid, job_id
		)
		SELECT t.ename, t.failed_in,
		       COUNT(*) jobs,
		       SUM((SELECT COUNT(*) FROM events p
		             WHERE p.event_name='stack_ping' AND p.session_id=t.sid
		               AND ${JOB.replace(/props_json/g, 'p.props_json')} = t.job_id
		               AND p.ts > t.t_end + ${GRACE_MS})) pings_after
		FROM term t
		GROUP BY t.ename, t.failed_in
		ORDER BY pings_after DESC
	`, [sinceMs]],
	[`
		WITH term AS (
			SELECT session_id sid, ${JOB} job_id,
			       COALESCE(json_extract(props_json,'$.failed_in'),'-') failed_in,
			       MIN(ts) t_end
			FROM events
			WHERE ts >= ? AND ${OWN} AND ${JOB} IS NOT NULL
			  AND event_name IN ('stack_finished','stack_failed','stack_cancelled')
			GROUP BY sid, job_id
		)
		SELECT t.job_id, t.failed_in,
		       (SELECT COUNT(*) FROM events p
		         WHERE p.event_name='stack_ping' AND p.session_id=t.sid
		           AND ${JOB.replace(/props_json/g, 'p.props_json')} = t.job_id
		           AND p.ts > t.t_end + ${GRACE_MS}) n
		FROM term t
		ORDER BY n DESC
		LIMIT 10
	`, [sinceMs]],
	[`
		SELECT event_name, COUNT(*) jobs, SUM(n) events FROM (
			SELECT session_id sid, ${JOB} job_id, event_name, COUNT(*) n
			FROM events
			WHERE ts >= ? AND ${OWN} AND ${JOB} IS NOT NULL
			  AND event_name IN ('stack_finished','stack_failed','stack_cancelled')
			GROUP BY sid, job_id, event_name
			HAVING COUNT(*) > 1
		)
		GROUP BY event_name
		ORDER BY events DESC
	`, [sinceMs]],
]);

console.log(`\n=== stack_ping rows shipped AFTER the job's terminal event (last ${days}d) ===`);
console.log(`(>${GRACE_MS}ms after it, so a ping already in flight doesn't count)\n`);
console.log('  terminal          failed_in              jobs   pings after');
let totalAfter = 0;
for (const r of afterTerminal) {
	totalAfter += Number(r.pings_after || 0);
	console.log(`  ${String(r.ename).padEnd(17)} ${String(r.failed_in).padEnd(20)} ${String(r.jobs).padStart(5)} ${String(r.pings_after || 0).padStart(13)}`);
}
console.log(`\n  total wasted ping rows: ${totalAfter}`);

console.log(`\n=== worst individual jobs ===`);
for (const r of worstJobs) {
	console.log(`  ${r.job_id}  failed_in=${String(r.failed_in).padEnd(18)} ${String(r.n).padStart(4)} pings after terminal`);
}

console.log(`\n=== jobs that reported the same terminal event more than once ===`);
if (!dupes.length) console.log('  none');
for (const r of dupes) {
	console.log(`  ${String(r.event_name).padEnd(17)} jobs=${String(r.jobs).padStart(4)}  events=${String(r.events).padStart(4)}`);
}
console.log();

// 3. ORPHAN TERMINALS: stack_failed rows with no stack_start for the same job.
//    Batch mode is the known source (it never fires stack_start), and app.vue's
//    bus `stack-failed` handler early-returns in batch mode while FileUploader's
//    reporter does not. Sizes what changes if the two reporters are merged into
//    the one that carries the batch guard.
const orphans = await q(`
	WITH fails AS (
		SELECT session_id sid, ${JOB} job_id,
		       COALESCE(json_extract(props_json,'$.failed_in'),'-') failed_in, ts
		FROM events
		WHERE ts >= ? AND ${OWN} AND event_name='stack_failed'
	)
	SELECT f.failed_in,
	       SUM(CASE WHEN f.job_id IS NULL THEN 1 ELSE 0 END) no_job_id,
	       SUM(CASE WHEN f.job_id IS NOT NULL AND NOT EXISTS(
	             SELECT 1 FROM events s WHERE s.event_name='stack_start'
	               AND s.session_id=f.sid
	               AND json_extract(s.props_json,'$.stack_job_id')=f.job_id
	           ) THEN 1 ELSE 0 END) no_start,
	       COUNT(*) total
	FROM fails f
	GROUP BY f.failed_in
	ORDER BY total DESC
`, [sinceMs]);

console.log(`\n=== stack_failed rows with no matching stack_start (last ${days}d) ===`);
console.log('  failed_in              no job_id   no start      total');
for (const r of orphans) {
	console.log(`  ${String(r.failed_in).padEnd(20)} ${String(r.no_job_id).padStart(9)} ${String(r.no_start).padStart(10)} ${String(r.total).padStart(10)}`);
}
console.log();

// 4. WHICH KIND of duplicate. Two different causes produce double terminals and
//    they need different fixes:
//      - different failed_in  -> two reporters (app.vue + FileUploader both
//        answered the bus `stack-failed`). Fixed by making one of them report.
//      - same failed_in       -> ONE reporter registered twice. FileUploader
//        subscribes to the bus at setup and never off()s, and index.vue keeps
//        it alive with v-show, so navigating to /post-processor and back leaves
//        the dead instance's listener in place alongside the new one. Each has
//        its own stackFailedFired guard, so each reports.
const dupKinds = await q(`
	WITH d AS (
		SELECT session_id sid, ${JOB} job_id,
		       COUNT(*) n,
		       COUNT(DISTINCT COALESCE(json_extract(props_json,'$.failed_in'),'-')) kinds,
		       GROUP_CONCAT(DISTINCT COALESCE(json_extract(props_json,'$.failed_in'),'-')) which
		FROM events
		WHERE ts >= ? AND ${OWN} AND ${JOB} IS NOT NULL AND event_name='stack_failed'
		GROUP BY sid, job_id
		HAVING COUNT(*) > 1
	)
	SELECT CASE WHEN kinds > 1 THEN 'two reporters' ELSE 'one reporter, twice' END kind,
	       which, COUNT(*) jobs, SUM(n) events
	FROM d GROUP BY kind, which ORDER BY events DESC LIMIT 12
`, [sinceMs]);

console.log(`\n=== duplicate stack_failed, split by cause (last ${days}d) ===`);
console.log('  cause                 failed_in values                 jobs  events');
for (const r of dupKinds) {
	console.log(`  ${String(r.kind).padEnd(21)} ${String(r.which).slice(0, 32).padEnd(32)} ${String(r.jobs).padStart(4)} ${String(r.events).padStart(7)}`);
}
console.log();

// 5. REPORTER CENSUS. Every distinct failed_in production emits, so a refactor
//    of the reporting path can be checked against reality instead of against
//    whichever call sites someone remembered. Any value here must still have a
//    live reporter after a change; anything that vanishes should vanish on
//    purpose.
const census = await q(`
	SELECT COALESCE(json_extract(props_json,'$.failed_in'),'(none)') failed_in,
	       COALESCE(json_extract(props_json,'$.component'),'-') component,
	       COUNT(*) n,
	       COUNT(DISTINCT session_id) sessions,
	       MIN(date(ts/1000,'unixepoch')) first_seen,
	       MAX(date(ts/1000,'unixepoch')) last_seen
	FROM events
	WHERE ts >= ? AND ${OWN} AND event_name='stack_failed'
	GROUP BY failed_in, component
	ORDER BY n DESC
`, [Date.now() - 30 * 24 * 60 * 60 * 1000]);

console.log(`\n=== every failed_in production emitted (last 30d) ===`);
console.log('  failed_in            component              n  sessions  first seen   last seen');
for (const r of census) {
	console.log(`  ${String(r.failed_in).padEnd(20)} ${String(r.component).padEnd(22)} ${String(r.n).padStart(4)} ${String(r.sessions).padStart(9)}  ${r.first_seen}   ${r.last_seen}`);
}
console.log();

// 6. COVERAGE — THE DETECTOR FOR MISSING EVENTS.
//
// A terminal that stops being emitted leaves no row to find, so it can only be
// caught against something that was NOT changed. Two anchors:
//
//   a) stack_start. Emitted by app.vue's three start sites, which the terminal
//      refactor did not touch. Every started job should end with exactly one
//      terminal, so "jobs with a start but no terminal" (the silent bucket) is
//      the detector: a guard that eats terminals pushes this UP. It is a ratio,
//      so it does not move with traffic.
//
//   b) Pre-start failures have no stack_start to anchor against, which is the
//      genuine blind spot: if those stop being emitted, nothing else moves.
//      The best available proxy is their rate per 1000 sessions, which needs a
//      frozen pre-deploy baseline to mean anything. That is why this prints it.
const [coverage, prestart] = await qAll([
	[`
		WITH starts AS (
			SELECT date(ts/1000,'unixepoch') d, session_id sid, ${JOB} job_id
			FROM events
			WHERE ts >= ? AND ${OWN} AND event_name='stack_start' AND ${JOB} IS NOT NULL
		)
		SELECT s.d,
		       COUNT(*) starts,
		       SUM(CASE WHEN EXISTS(
		             SELECT 1 FROM events t
		              WHERE t.session_id = s.sid
		                AND json_extract(t.props_json,'$.stack_job_id') = s.job_id
		                AND t.event_name IN ('stack_finished','stack_failed','stack_cancelled')
		           ) THEN 1 ELSE 0 END) resolved
		FROM starts s GROUP BY s.d ORDER BY s.d
	`, [sinceMs]],
	[`
		SELECT date(f.ts/1000,'unixepoch') d,
		       COUNT(*) prestart_fails,
		       (SELECT COUNT(DISTINCT id) FROM sessions se
		         WHERE date(se.first_ts/1000,'unixepoch') = date(f.ts/1000,'unixepoch')) sessions
		FROM events f
		WHERE f.ts >= ? AND ${OWN} AND f.event_name='stack_failed'
		  AND NOT EXISTS(
		        SELECT 1 FROM events s WHERE s.event_name='stack_start'
		          AND s.session_id = f.session_id
		          AND json_extract(s.props_json,'$.stack_job_id') = ${JOB.replace('props_json','f.props_json')})
		GROUP BY d ORDER BY d
	`, [sinceMs]],
]);

console.log(`\n=== DETECTOR: terminal coverage per day (last ${days}d) ===`);
console.log('  day          starts  resolved  coverage   <- a DROP here means terminals went missing');
let tS = 0, tR = 0;
for (const r of coverage) {
	tS += r.starts; tR += r.resolved;
	const pct = r.starts ? (100 * r.resolved / r.starts).toFixed(1) : '0.0';
	console.log(`  ${r.d}  ${String(r.starts).padStart(6)}  ${String(r.resolved).padStart(8)}  ${String(pct).padStart(6)}%`);
}
console.log(`  ${'TOTAL'.padEnd(12)}${String(tS).padStart(6)}  ${String(tR).padStart(8)}  ${(tS ? 100*tR/tS : 0).toFixed(1).padStart(6)}%`);

console.log(`\n=== BLIND SPOT: failures with no stack_start (last ${days}d) ===`);
console.log('  (no per-job anchor exists for these; only the rate can be watched)');
console.log('  day          fails  sessions  per 1000 sessions');
for (const r of prestart) {
	const rate = r.sessions ? (1000 * r.prestart_fails / r.sessions).toFixed(1) : 'n/a';
	console.log(`  ${r.d}  ${String(r.prestart_fails).padStart(5)}  ${String(r.sessions).padStart(8)}  ${String(rate).padStart(17)}`);
}
console.log();
