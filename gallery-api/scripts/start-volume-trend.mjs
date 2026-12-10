// Is stack volume falling because fewer people visit, or because fewer
// visitors stack? And are failure clusters shrinking, or just tracking the
// denominator down?
//
// Absolute failure counts are unreadable while traffic moves: flat OOM counts
// against falling starts is a RISING rate. Everything here is reported per
// start (or per session) so the two cannot be confused.
//
// Usage: cd gallery-api && node --env-file=.env scripts/start-volume-trend.mjs [days]
import { createClient } from '@libsql/client';

const db = createClient({ url: process.env.ANALYTICS_DB_URL, authToken: process.env.ANALYTICS_DB_TOKEN });
const q = async (sql, a = []) => (await db.execute({ sql, args: a })).rows;
const days = Number(process.argv[2] || 28);
const sinceMs = Date.now() - days * 864e5;
const pct = (n, d) => d ? ((n / d) * 100).toFixed(1) + '%' : '-';

const rows = await q(`
  SELECT date(e.ts/1000,'unixepoch') AS d,
    COUNT(DISTINCT CASE WHEN e.event_name='pageview' THEN e.session_id END) AS sessions,
    SUM(CASE WHEN e.event_name='stack_start' THEN 1 ELSE 0 END) AS starts,
    COUNT(DISTINCT CASE WHEN e.event_name='stack_start' THEN e.session_id END) AS stacking_sessions,
    SUM(CASE WHEN e.event_name='stack_finished' THEN 1 ELSE 0 END) AS finished,
    SUM(CASE WHEN e.event_name='stack_failed' AND (
          json_extract(e.props_json,'$.reason') LIKE '%out of memory%'
       OR json_extract(e.props_json,'$.reason') LIKE '%allocation failed%'
       OR json_extract(e.props_json,'$.reason') LIKE '%cannot be cloned%') THEN 1 ELSE 0 END) AS oom,
    SUM(CASE WHEN e.event_name='stack_failed' AND (
          json_extract(e.props_json,'$.reason') LIKE '%exceeds device limit%'
       OR json_extract(e.props_json,'$.reason') LIKE '%cannot analyze%') THEN 1 ELSE 0 END) AS buflim
  FROM events e
  WHERE e.site_id='eise-prod' AND e.ts >= ?
    AND COALESCE(e.role,'') != 'admin' AND e.bot IS NULL
  GROUP BY 1 ORDER BY 1
`, [sinceMs]);

console.log(`=== Volume and rates, last ${days}d ===`);
console.log(`day         sessions  starts  start/sess  finished  fin/start   oom/start  buflim/start`);
for (const r of rows) {
	console.log(
		`${r.d}  ${String(r.sessions).padStart(8)}${String(r.starts).padStart(8)}` +
		`${(r.sessions ? (r.starts / r.sessions).toFixed(2) : '-').padStart(12)}` +
		`${String(r.finished).padStart(10)}${pct(r.finished, r.starts).padStart(11)}` +
		`${pct(r.oom, r.starts).padStart(12)}${pct(r.buflim, r.starts).padStart(14)}`
	);
}

// Halves, so a trend is visible without reading 28 lines.
const half = Math.floor(rows.length / 2);
const sum = (a, k) => a.reduce((t, r) => t + Number(r[k] || 0), 0);
console.log('\n== first half vs second half ==');
for (const [label, set] of [['first ', rows.slice(0, half)], ['second', rows.slice(half)]]) {
	const s = sum(set, 'sessions'), st = sum(set, 'starts');
	console.log(`  ${label}  sessions ${String(s).padStart(6)}  starts ${String(st).padStart(5)}  start/sess ${(st / (s || 1)).toFixed(3)}` +
		`  fin/start ${pct(sum(set, 'finished'), st)}  oom/start ${pct(sum(set, 'oom'), st)}  buflim/start ${pct(sum(set, 'buflim'), st)}`);
}
