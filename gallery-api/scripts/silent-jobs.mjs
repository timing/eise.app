// Report: what the "silent" stack jobs actually are.
//
// Silent = a stack_start with no stack_finished / stack_failed / stack_cancelled
// after it in the same session. Same definition as stack-daily-trend.mjs, which
// is where the ~20%-and-rising figure comes from.
//
// The question this answers: is "silent" a real failure mode, or an artefact?
// Candidate artefacts, each of which this breaks out rather than assumes:
//   - the user navigated away / closed the tab mid-run (expect last_step to be
//     spread across the pipeline, and a long gap to the session's last event)
//   - the job is still running at query time (only possible for very recent
//     starts; --before-hour excludes the partial tail)
//   - a second stack_start in the same session swallowed the terminal event
//     (the trend query keys on session_id, so a session that re-stacks can
//     leave an orphan start behind)
//   - the post-processor path, i.e. a single image loaded straight into post
//     without stacking. This should be structurally impossible: that branch in
//     FileUploader emits post_open, not stack_start. Counted anyway, because
//     "should be impossible" is how tracking gaps survive.
//
// Usage:
//   cd gallery-api && node --env-file=.env scripts/silent-jobs.mjs [days] [--before-hour=N] [--include-samples]
import { createClient } from '@libsql/client';

const url = process.env.ANALYTICS_DB_URL;
const authToken = process.env.ANALYTICS_DB_TOKEN;
if (!url) { console.error('ANALYTICS_DB_URL not set'); process.exit(1); }

const argv = process.argv.slice(2);
const days = Number(argv.find(a => /^\d+$/.test(a)) || 21);
const sinceMs = Date.now() - days * 24 * 60 * 60 * 1000;
const includeSamples = argv.includes('--include-samples');
const opt = (n) => { const h = argv.find(a => a.startsWith(`--${n}=`)); return h ? h.slice(n.length + 3) : null; };
const beforeHour = opt('before-hour') !== null ? Number(opt('before-hour')) : null;
const fOs = opt('os');

const db = createClient({ url, authToken });
const q = async (sql, args = []) => (await db.execute({ sql, args })).rows;
const pct = (n, d) => d ? ((n / d) * 100).toFixed(1) + '%' : '-';

const args = [sinceMs];
const extra = [];
if (beforeHour !== null) {
	extra.push(`AND CAST(strftime('%H', e.ts / 1000, 'unixepoch') AS INTEGER) < ?`);
	args.push(beforeHour);
}
if (fOs) { extra.push(`AND COALESCE(s.ua_os,'?') = ?`); args.push(fOs); }
const ownFootage = includeSamples ? '' : `
      AND NOT EXISTS(SELECT 1 FROM events t WHERE t.session_id = e.session_id AND t.event_name = 'try_sample')`;

// One row per stack_start, with everything needed to classify it.
const rows = await q(`
  WITH starts AS (
    SELECT e.session_id AS sid, e.ts AS start_ts,
           json_extract(e.props_json, '$.stack_job_id') AS job_id,
           json_extract(e.props_json, '$.file_type')    AS file_type,
           json_extract(e.props_json, '$.reader')       AS reader,
           COALESCE(s.ua_os, '?') AS os, COALESCE(s.ua_browser, '?') AS browser
    FROM events e JOIN sessions s ON s.id = e.session_id
    WHERE e.event_name = 'stack_start' AND e.ts >= ? AND e.site_id = 'eise-prod'
      AND COALESCE(e.role,'') != 'admin' AND e.bot IS NULL
      ${extra.join(' ')}
      ${ownFootage}
  )
  SELECT st.*,
    (SELECT x.event_name FROM events x WHERE x.session_id = st.sid AND x.ts >= st.start_ts
       AND x.event_name IN ('stack_finished','stack_failed','stack_cancelled')
     ORDER BY x.ts ASC LIMIT 1) AS terminal,
    -- Same thing, but joined on stack_job_id instead of "any terminal later in
    -- this session". The session-keyed version above is what the trend script
    -- and the admin tile use, and it cross-attributes: in a session that starts,
    -- dies, then retries successfully, the FIRST start picks up the SECOND
    -- attempt's stack_finished and is scored a success. Every stack_* event
    -- carries stack_job_id for exactly this reason, so the job-keyed column is
    -- the honest one. Reported side by side so the gap is visible rather than
    -- silently swapped in.
    (SELECT x.event_name FROM events x WHERE x.session_id = st.sid AND x.ts >= st.start_ts
       AND x.event_name IN ('stack_finished','stack_failed','stack_cancelled')
       AND json_extract(x.props_json,'$.stack_job_id') = st.job_id
     ORDER BY x.ts ASC LIMIT 1) AS terminal_by_job,
    -- last pipeline step reached, by this job id where we have one
    (SELECT json_extract(x.props_json,'$.step') FROM events x
      WHERE x.session_id = st.sid AND x.event_name = 'stack_step' AND x.ts >= st.start_ts
        AND (st.job_id IS NULL OR json_extract(x.props_json,'$.stack_job_id') = st.job_id)
      ORDER BY x.ts DESC LIMIT 1) AS last_step,
    (SELECT COUNT(*) FROM events x WHERE x.session_id = st.sid AND x.event_name = 'stack_ping'
       AND x.ts >= st.start_ts) AS pings,
    (SELECT MAX(x.ts) FROM events x WHERE x.session_id = st.sid) AS session_last_ts,
    (SELECT COUNT(*) FROM events x WHERE x.session_id = st.sid AND x.event_name = 'stack_start') AS starts_in_session,
    (SELECT MAX(x.ts) FROM events x WHERE x.session_id = st.sid AND x.event_name = 'stack_start') AS session_last_start,
    (SELECT COUNT(*) FROM events x WHERE x.session_id = st.sid AND x.event_name = 'post_open'
       AND x.ts >= st.start_ts) AS post_opens_after
  FROM starts st
`, args);

const silent = rows.filter(r => !r.terminal);
const withJobId = rows.filter(r => r.job_id);
const silentByJob = withJobId.filter(r => !r.terminal_by_job);
const rescued = withJobId.filter(r => !r.terminal_by_job && r.terminal);
console.log(`=== attribution check (rows carrying a stack_job_id: ${withJobId.length}) ===`);
console.log(`  silent, session-keyed (what the trend script reports): ${withJobId.filter(r => !r.terminal).length}  ${pct(withJobId.filter(r => !r.terminal).length, withJobId.length)}`);
console.log(`  silent, job-keyed (honest):                            ${silentByJob.length}  ${pct(silentByJob.length, withJobId.length)}`);
console.log(`  starts credited with ANOTHER attempt's terminal event: ${rescued.length}  ${pct(rescued.length, withJobId.length)}`);
const rescuedOk = rescued.filter(r => r.terminal === 'stack_finished').length;
console.log(`    of which credited with a stack_finished:             ${rescuedOk}  (these inflate the success rate)\n`);
console.log(`=== stack_start rows: ${rows.length}, silent: ${silent.length} (${pct(silent.length, rows.length)}) — last ${days}d${fOs ? `, os=${fOs}` : ''} ===\n`);

const tally = (list, keyFn) => {
	const m = new Map();
	for (const r of list) { const k = keyFn(r) ?? 'null'; m.set(k, (m.get(k) || 0) + 1); }
	return [...m].sort((a, b) => b[1] - a[1]);
};
const show = (title, pairs, total) => {
	console.log(title);
	for (const [k, n] of pairs.slice(0, 12)) console.log(`  ${String(k).padEnd(28)} ${String(n).padStart(4)}  ${pct(n, total)}`);
	console.log('');
};

// Composition alone is misleading: iOS can dominate the silent pile simply by
// being the biggest traffic source. RATE is the number that identifies a
// driver, so every cut below reports silent/total within the slice.
const rate = (title, keyFn) => {
	const tot = new Map(), sil = new Map();
	for (const r of rows) { const k = keyFn(r) ?? 'null'; tot.set(k, (tot.get(k) || 0) + 1); }
	for (const r of silent) { const k = keyFn(r) ?? 'null'; sil.set(k, (sil.get(k) || 0) + 1); }
	console.log(title);
	console.log(`  ${'slice'.padEnd(20)} ${'silent'.padStart(7)} ${'total'.padStart(7)} ${'rate'.padStart(8)}`);
	for (const [k, n] of [...tot].sort((a, b) => b[1] - a[1]).slice(0, 12)) {
		const sn = sil.get(k) || 0;
		const flag = n >= 50 && (sn / n) > (silent.length / rows.length) * 1.4 ? '  <-- over' : '';
		console.log(`  ${String(k).padEnd(20)} ${String(sn).padStart(7)} ${String(n).padStart(7)} ${pct(sn, n).padStart(8)}${flag}`);
	}
	console.log('');
};

rate('SILENT RATE by file_type:', r => r.file_type);
rate('SILENT RATE by reader:', r => r.reader);
rate('SILENT RATE by OS:', r => r.os);
show('LAST PIPELINE STEP reached before going quiet:', tally(silent, r => r.last_step), silent.length);

// How far into the job did it get? stack_ping fires periodically during a run,
// so zero pings means it died (or left) almost immediately.
const pingBuckets = tally(silent, r => r.pings === 0 ? '0 pings' : r.pings <= 2 ? '1-2' : r.pings <= 5 ? '3-5' : '6+');
show('stack_ping count (progress evidence):', pingBuckets, silent.length);

// Did the SESSION keep going after the silent job? If the session's last event
// is the job's own last ping, the user almost certainly left or crashed.
const after = silent.map(r => Math.round((r.session_last_ts - r.start_ts) / 1000));
const q50 = [...after].sort((a, b) => a - b)[Math.floor(after.length / 2)] ?? 0;
console.log(`session continued after start: median ${q50}s`);
console.log(`  ended within 60s of start:   ${after.filter(s => s <= 60).length}  ${pct(after.filter(s => s <= 60).length, silent.length)}`);
console.log(`  ended within 10s of start:   ${after.filter(s => s <= 10).length}  ${pct(after.filter(s => s <= 10).length, silent.length)}\n`);

// A session that stacks once and then abandons two more attempts produces two
// silents that are really one user giving up, not two broken jobs. Separating
// "last start in its session" from the rest says which it is.
const lastInSession = silent.filter(r => r.start_ts === r.session_last_start).length;
console.log(`is the LAST stack_start of its session:                     ${lastInSession}  ${pct(lastInSession, silent.length)}`);
const notLast = silent.length - lastInSession;
console.log(`  not the last (a later attempt followed it):               ${notLast}  ${pct(notLast, silent.length)}`);

const multi = silent.filter(r => r.starts_in_session > 1).length;
console.log(`in a session with >1 stack_start (orphan-start candidates): ${multi}  ${pct(multi, silent.length)}`);
const posted = silent.filter(r => r.post_opens_after > 0).length;
console.log(`followed by a post_open (post-processor hypothesis):        ${posted}  ${pct(posted, silent.length)}`);
