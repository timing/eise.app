// Did the silent jobs die of memory pressure?
//
// stack_ping carries mem_used_mb / mem_limit_mb (Chromium's performance.memory,
// so absent on Safari/Firefox). For each attempt this takes the LAST ping and
// compares headroom across outcomes. If silence is the browser reclaiming the
// tab, silent jobs should be sitting much closer to the limit at their last
// breath than jobs that finished.
//
// Caveat baked into the result: iOS reports nothing here, and iOS is the
// highest-silence platform, so this can only speak for the platforms that do
// report. Treat it as evidence about Chromium desktop/Android, not about iOS.
//
// Usage: cd gallery-api && node --env-file=.env scripts/silent-memory-test.mjs [days]
import { createClient } from '@libsql/client';
import { terminalSql, JOB_ID_COL } from './lib/stack-outcome.mjs';

const db = createClient({ url: process.env.ANALYTICS_DB_URL, authToken: process.env.ANALYTICS_DB_TOKEN });
const q = async (sql, args = []) => (await db.execute({ sql, args })).rows;
const days = Number(process.argv[2] || 21);
const sinceMs = Date.now() - days * 864e5;
const pct = (n, d) => d ? ((n / d) * 100).toFixed(1) + '%' : '-';

const rows = await q(`
  WITH starts AS (
    SELECT e.session_id AS sid, e.ts AS start_ts, ${JOB_ID_COL},
           COALESCE(s.ua_os,'?') AS os
    FROM events e JOIN sessions s ON s.id = e.session_id
    WHERE e.event_name='stack_start' AND e.ts >= ? AND e.site_id='eise-prod'
      AND COALESCE(e.role,'') != 'admin' AND e.bot IS NULL
      AND NOT EXISTS(SELECT 1 FROM events t WHERE t.session_id=e.session_id AND t.event_name='try_sample')
  )
  SELECT st.os, ${terminalSql()} AS terminal,
    (SELECT json_extract(x.props_json,'$.mem_used_mb') FROM events x
      WHERE x.session_id=st.sid AND x.event_name='stack_ping'
        AND json_extract(x.props_json,'$.stack_job_id')=st.job_id
      ORDER BY x.ts DESC LIMIT 1) AS last_used,
    (SELECT json_extract(x.props_json,'$.mem_limit_mb') FROM events x
      WHERE x.session_id=st.sid AND x.event_name='stack_ping'
        AND json_extract(x.props_json,'$.stack_job_id')=st.job_id
      ORDER BY x.ts DESC LIMIT 1) AS last_limit
  FROM starts st
`, [sinceMs]);

const withMem = rows.filter(r => Number(r.last_limit) > 0 && Number(r.last_used) > 0);
console.log(`=== Memory at last ping, by outcome — last ${days}d ===`);
console.log(`starts: ${rows.length}, reporting memory: ${withMem.length} (${pct(withMem.length, rows.length)}; the rest are Safari/Firefox or died before a ping)\n`);

const groups = [
	['finished', r => r.terminal === 'stack_finished'],
	['failed', r => r.terminal === 'stack_failed'],
	['abandoned', r => r.terminal === 'stack_abandoned'],
	['cancelled', r => r.terminal === 'stack_cancelled'],
	['SILENT', r => !r.terminal],
];
console.log(`  ${'outcome'.padEnd(12)}${'n'.padStart(6)}${'median used%'.padStart(14)}${'p90 used%'.padStart(11)}${'over 70%'.padStart(10)}${'over 90%'.padStart(10)}`);
for (const [label, test] of groups) {
	const g = withMem.filter(test);
	if (!g.length) continue;
	const ratios = g.map(r => Number(r.last_used) / Number(r.last_limit)).sort((a, b) => a - b);
	const med = ratios[Math.floor(ratios.length / 2)];
	const p90 = ratios[Math.floor(ratios.length * 0.9)];
	const over70 = ratios.filter(x => x > 0.7).length;
	const over90 = ratios.filter(x => x > 0.9).length;
	console.log(`  ${label.padEnd(12)}${String(g.length).padStart(6)}${(med * 100).toFixed(1).padStart(13)}%${(p90 * 100).toFixed(1).padStart(10)}%${pct(over70, g.length).padStart(10)}${pct(over90, g.length).padStart(10)}`);
}
