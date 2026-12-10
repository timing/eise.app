// Where stack attempts are lost, sized as a share of ALL starts.
//
// The point is budgeting effort: a cluster is only worth fixing in proportion
// to the share of starts it holds, and failure-reason tables normally hide that
// by reporting shares of failures instead. Everything here is a share of starts.
//
// Outcomes are resolved per stack_job_id (scripts/lib/stack-outcome.mjs), so
// these numbers are NOT comparable with anything produced before 2026-12-10.
//
// Usage: cd gallery-api && node --env-file=.env scripts/completion-ledger.mjs [days] [--os=iOS]
import { createClient } from '@libsql/client';
import { terminalSql, fellBackSql, propOfSql, JOB_ID_COL } from './lib/stack-outcome.mjs';

const db = createClient({ url: process.env.ANALYTICS_DB_URL, authToken: process.env.ANALYTICS_DB_TOKEN });
const q = async (sql, args = []) => (await db.execute({ sql, args })).rows;
const argv = process.argv.slice(2);
const days = Number(argv.find(a => /^\d+$/.test(a)) || 21);
const opt = (n) => { const h = argv.find(a => a.startsWith(`--${n}=`)); return h ? h.slice(n.length + 3) : null; };
const fOs = opt('os');
const fDevice = opt('device');   // desktop | mobile | tablet
const sinceMs = Date.now() - days * 864e5;
const pct = (n, d) => d ? ((n / d) * 100).toFixed(1) + '%' : '-';

const args = [sinceMs];
let osClause = '';
if (fOs) { osClause += `AND COALESCE(s.ua_os,'?') = ? `; args.push(fOs); }
if (fDevice) { osClause += `AND COALESCE(s.ua_device,'?') = ? `; args.push(fDevice); }

const rows = await q(`
  WITH starts AS (
    SELECT e.session_id AS sid, e.ts AS start_ts, ${JOB_ID_COL},
           json_extract(e.props_json,'$.file_type') AS file_type,
           json_extract(e.props_json,'$.reader') AS reader,
           COALESCE(s.ua_os,'?') AS os
    FROM events e JOIN sessions s ON s.id = e.session_id
    WHERE e.event_name = 'stack_start' AND e.ts >= ? AND e.site_id = 'eise-prod'
      AND COALESCE(e.role,'') != 'admin' AND e.bot IS NULL
      ${osClause}
      AND NOT EXISTS(SELECT 1 FROM events t WHERE t.session_id = e.session_id AND t.event_name='try_sample')
  )
  SELECT st.os, st.file_type, st.reader,
    ${terminalSql()} AS terminal,
    ${fellBackSql()} AS fell_back,
    ${propOfSql('reason', ['stack_failed'])} AS reason,
    ${propOfSql('last_step', ['stack_failed','stack_cancelled'])} AS last_step,
    ${propOfSql('abandoned_at', ['stack_abandoned'])} AS abandoned_at,
    ${propOfSql('visibility', ['stack_abandoned'])} AS ab_visibility,
    ${propOfSql('ms_since_start', ['stack_abandoned'])} AS ab_ms,
    ${propOfSql('mem_used_mb', ['stack_abandoned'])} AS ab_mem_used,
    ${propOfSql('mem_limit_mb', ['stack_abandoned'])} AS ab_mem_limit,
    ${propOfSql('errors', ['stack_abandoned'])} AS ab_errors,
    (SELECT json_extract(x.props_json,'$.step') FROM events x
      WHERE x.session_id = st.sid AND x.event_name='stack_step' AND x.ts >= st.start_ts
        AND json_extract(x.props_json,'$.stack_job_id') = st.job_id
      ORDER BY x.ts DESC LIMIT 1) AS silent_last_step,
    (SELECT COUNT(*) FROM events x WHERE x.session_id = st.sid AND x.event_name='stack_ping'
       AND x.ts >= st.start_ts AND json_extract(x.props_json,'$.stack_job_id') = st.job_id) AS pings
  FROM starts st
`, args);

// Failure clusters. Ordered: first match wins, so put the specific before the
// general (an OOM message that also says "stacking failed" is an OOM).
const CLUSTERS = [
	['gpu_device_lost', /device was lost|GPU_DEVICE_RECOVERED/i],
	['gpu_init_or_crash', /not initialized|worker timed out|worker timeout|worker crashed|WebGPU stacking not available|writeBuffer/i],
	['oom', /out of memory|allocation failed|cannot be cloned|map async was not successful/i],
	['gpu_buffer_limit', /exceeds device limit|cannot analyze \d+×\d+/i],
	['input_too_large', /too large/i],
	['decoder_too_slow', /decoder too slow/i],
	['decode_failed', /failed to extract frames|failed to load any images/i],
	['no_target_found', /no valid frames|no compact target|no planet or moon/i],
	['generic_stacking_failed', /stacking failed\. please try again/i],
];
const clusterOf = (reason) => {
	if (!reason) return 'unlabelled';
	for (const [name, re] of CLUSTERS) if (re.test(reason)) return name;
	return 'other';
};

const total = rows.length;
const success = rows.filter(r => r.terminal === 'stack_finished');
const cleanSuccess = success.filter(r => !r.fell_back);
const failed = rows.filter(r => r.terminal === 'stack_failed');
const cancelled = rows.filter(r => r.terminal === 'stack_cancelled');
const abandoned = rows.filter(r => r.terminal === 'stack_abandoned');
const silent = rows.filter(r => !r.terminal);

console.log(`=== Completion ledger — last ${days}d${fOs ? `, os=${fOs}` : ''}${fDevice ? `, device=${fDevice}` : ''}, n=${total} own-footage starts ===\n`);
console.log(`  finished (any path)      ${String(success.length).padStart(5)}  ${pct(success.length, total)}`);
console.log(`    of which on first reader ${String(cleanSuccess.length).padStart(3)}  ${pct(cleanSuccess.length, total)}`);
console.log(`  failed                   ${String(failed.length).padStart(5)}  ${pct(failed.length, total)}`);
console.log(`  abandoned (page hidden)  ${String(abandoned.length).padStart(5)}  ${pct(abandoned.length, total)}`);
console.log(`  silent (nothing at all)  ${String(silent.length).padStart(5)}  ${pct(silent.length, total)}`);
console.log(`  cancelled                ${String(cancelled.length).padStart(5)}  ${pct(cancelled.length, total)}\n`);

// The ledger proper: every loss bucket as a share of starts, largest first.
const buckets = new Map();
const add = (k, n) => buckets.set(k, (buckets.get(k) || 0) + n);
for (const r of failed) add(`failed: ${clusterOf(r.reason)}`, 1);
for (const r of silent) add(`silent: ${r.os === 'iOS' ? 'iOS' : 'other platforms'}`, 1);
add('abandoned: page hidden/unloaded', abandoned.length);
add('cancelled: user stopped', cancelled.length);

console.log('LOSS LEDGER (share of all starts, largest first):');
const ranked = [...buckets].sort((a, b) => b[1] - a[1]);
for (const [k, n] of ranked) {
	if (n < 5) continue;
	console.log(`  ${k.padEnd(34)} ${String(n).padStart(5)}  ${pct(n, total).padStart(7)}`);
}
const smallTail = ranked.filter(([, n]) => n < 5).reduce((a, [, n]) => a + n, 0);
if (smallTail) console.log(`  ${'(buckets under 5)'.padEnd(34)} ${String(smallTail).padStart(5)}  ${pct(smallTail, total).padStart(7)}`);

// Failure clusters by platform, because the fix differs per platform.
console.log('\nFAILURE CLUSTERS by OS (share of that OS own starts):');
const oses = [...new Set(rows.map(r => r.os))]
	.map(os => [os, rows.filter(r => r.os === os).length])
	.filter(([, n]) => n >= 80).sort((a, b) => b[1] - a[1]);
const clusterNames = [...new Set(failed.map(r => clusterOf(r.reason)))];
const header = ['cluster'.padEnd(26), ...oses.map(([os]) => os.padStart(9))].join('');
console.log('  ' + header);
for (const c of clusterNames) {
	const cells = oses.map(([os, n]) => pct(failed.filter(r => r.os === os && clusterOf(r.reason) === c).length, n).padStart(9));
	const tot = failed.filter(r => clusterOf(r.reason) === c).length;
	if (tot < 10) continue;
	console.log('  ' + c.padEnd(26) + cells.join(''));
}

// How far silent jobs get: separates "died instantly" from "died deep in".
console.log('\nSILENT depth (pings seen for that job):');
for (const [label, test] of [['0-2 pings (died early)', r => r.pings <= 2], ['3-5', r => r.pings > 2 && r.pings <= 5], ['6+ (ran a while)', r => r.pings > 5]]) {
	const n = silent.filter(test).length;
	console.log(`  ${label.padEnd(26)} ${String(n).padStart(5)}  ${pct(n, silent.length).padStart(7)} of silents`);
}
console.log('\nSILENT last step reached:');
const steps = new Map();
for (const r of silent) steps.set(r.silent_last_step || 'none', (steps.get(r.silent_last_step || 'none') || 0) + 1);
for (const [k, n] of [...steps].sort((a, b) => b[1] - a[1]).slice(0, 8)) {
	console.log(`  ${String(k).padEnd(30)} ${String(n).padStart(5)}  ${pct(n, silent.length).padStart(7)}`);
}


// What abandonment actually is. 'pagehide' is the tab closing or navigating;
// 'hidden' is backgrounding, which on mobile is usually the OS reclaiming the
// tab rather than a deliberate exit. errors>0 means the run had already logged
// an error before the page went away, so the user was leaving a broken job.
if (abandoned.length) {
	console.log('\nABANDONED detail (n=' + abandoned.length + '):');
	const tal = (fn) => {
		const m = new Map();
		for (const r of abandoned) { const k = fn(r) ?? 'null'; m.set(k, (m.get(k) || 0) + 1); }
		return [...m].sort((a, b) => b[1] - a[1]);
	};
	for (const [k, n] of tal(r => r.abandoned_at)) console.log(`  at ${String(k).padEnd(26)} ${String(n).padStart(5)}  ${pct(n, abandoned.length).padStart(7)}`);
	const withErr = abandoned.filter(r => Number(r.ab_errors) > 0).length;
	console.log(`  had already errored        ${String(withErr).padStart(5)}  ${pct(withErr, abandoned.length).padStart(7)}`);
	const mem = abandoned.filter(r => Number(r.ab_mem_limit) > 0);
	const tight = mem.filter(r => Number(r.ab_mem_used) / Number(r.ab_mem_limit) > 0.7).length;
	console.log(`  memory over 70% of limit   ${String(tight).padStart(5)}  ${pct(tight, mem.length).padStart(7)} of those reporting memory (n=${mem.length})`);
	const secs = abandoned.map(r => Number(r.ab_ms) / 1000).filter(Number.isFinite).sort((a, b) => a - b);
	if (secs.length) console.log(`  time running before leaving: median ${Math.round(secs[Math.floor(secs.length / 2)])}s, p90 ${Math.round(secs[Math.floor(secs.length * 0.9)])}s`);
	console.log('  last step before leaving:');
	for (const [k, n] of tal(r => r.last_step || r.silent_last_step).slice(0, 6)) console.log(`    ${String(k).padEnd(28)} ${String(n).padStart(5)}  ${pct(n, abandoned.length).padStart(7)}`);
}


// Does going hidden actually kill a job, or do people just not come back?
//
// abandoned_at is read independently of the outcome, so it is populated even
// for jobs that fired the hide beacon and then finished normally. That makes
// this the decisive test: if a healthy share of hidden jobs still reach
// stack_finished, backgrounding is survivable and the loss is attention, not
// execution. Desktop and mobile are reported apart because only one of them
// has an OS that reclaims tabs.
const hid = rows.filter(r => r.abandoned_at);
if (hid.length) {
	console.log('\nSURVIVAL AFTER GOING HIDDEN (n=' + hid.length + ' jobs that fired the beacon):');
	for (const [label, set] of [['all', hid], ['at hidden', hid.filter(r => r.abandoned_at === 'hidden')], ['at pagehide', hid.filter(r => r.abandoned_at === 'pagehide')]]) {
		if (!set.length) continue;
		const fin = set.filter(r => r.terminal === 'stack_finished').length;
		const fail = set.filter(r => r.terminal === 'stack_failed').length;
		const none = set.filter(r => r.terminal === 'stack_abandoned' || !r.terminal).length;
		console.log(`  ${label.padEnd(12)} n=${String(set.length).padStart(4)}  finished ${pct(fin, set.length).padStart(7)}  failed ${pct(fail, set.length).padStart(7)}  never reported ${pct(none, set.length).padStart(7)}`);
	}
}
