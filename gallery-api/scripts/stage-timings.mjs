// Where the wall-clock goes inside a stack, measured per stage.
//
// "Make it faster" is unactionable without knowing which stage holds the time.
// This takes every stack_step for an attempt, diffs consecutive steps, and
// reports the median/p90 seconds spent in each transition. Only attempts that
// FINISHED are counted: a job that died mid-stage would contribute a truncated
// interval and bias that stage downward, which is the opposite of useful.
//
// Usage: cd gallery-api && node --env-file=.env scripts/stage-timings.mjs [days] [--os=Android]
import { createClient } from '@libsql/client';

const db = createClient({ url: process.env.ANALYTICS_DB_URL, authToken: process.env.ANALYTICS_DB_TOKEN });
const q = async (sql, a = []) => (await db.execute({ sql, args: a })).rows;
const argv = process.argv.slice(2);
const days = Number(argv.find(a => /^\d+$/.test(a)) || 21);
const opt = (n) => { const h = argv.find(a => a.startsWith(`--${n}=`)); return h ? h.slice(n.length + 3) : null; };
const fOs = opt('os');
const sinceMs = Date.now() - days * 864e5;

const args = [sinceMs];
let osClause = '';
if (fOs) { osClause = `AND COALESCE(s.ua_os,'?') = ?`; args.push(fOs); }

// Every step event of every attempt that reached stack_finished.
const rows = await q(`
  WITH done AS (
    SELECT DISTINCT json_extract(e.props_json,'$.stack_job_id') AS job_id
    FROM events e JOIN sessions s ON s.id = e.session_id
    WHERE e.event_name='stack_finished' AND e.ts >= ? AND e.site_id='eise-prod'
      AND COALESCE(e.role,'') != 'admin' AND e.bot IS NULL
      ${osClause}
  )
  SELECT json_extract(x.props_json,'$.stack_job_id') AS job_id,
         json_extract(x.props_json,'$.step') AS step,
         json_extract(x.props_json,'$.file_type') AS file_type,
         x.ts AS ts
  FROM events x
  WHERE x.event_name='stack_step' AND x.ts >= ?
    AND json_extract(x.props_json,'$.stack_job_id') IN (SELECT job_id FROM done)
  ORDER BY job_id, x.ts
`, [...args, sinceMs]);

const byJob = new Map();
for (const r of rows) {
	if (!byJob.has(r.job_id)) byJob.set(r.job_id, []);
	byJob.get(r.job_id).push(r);
}

// Transition -> list of seconds.
const trans = new Map();
const totals = [];
for (const [, steps] of byJob) {
	for (let i = 1; i < steps.length; i++) {
		const k = `${steps[i - 1].step} -> ${steps[i].step}`;
		const dt = (steps[i].ts - steps[i - 1].ts) / 1000;
		if (dt < 0 || dt > 1800) continue;
		if (!trans.has(k)) trans.set(k, []);
		trans.get(k).push(dt);
	}
	if (steps.length > 1) totals.push((steps[steps.length - 1].ts - steps[0].ts) / 1000);
}
const pctl = (a, p) => a.length ? a.slice().sort((x, y) => x - y)[Math.min(a.length - 1, Math.floor(a.length * p))] : 0;

console.log(`=== Stage timings, finished jobs only — last ${days}d${fOs ? `, os=${fOs}` : ''} ===`);
console.log(`attempts with >=2 steps: ${totals.length}, median first->last step ${pctl(totals, 0.5).toFixed(1)}s, p90 ${pctl(totals, 0.9).toFixed(1)}s\n`);
console.log(`  ${'transition'.padEnd(48)}${'n'.padStart(6)}${'median'.padStart(9)}${'p90'.padStart(9)}${'total min'.padStart(11)}`);
const ranked = [...trans].map(([k, v]) => [k, v, v.reduce((a, b) => a + b, 0)])
	.sort((a, b) => b[2] - a[2]);
for (const [k, v, sum] of ranked.slice(0, 16)) {
	if (v.length < 15) continue;
	console.log(`  ${k.padEnd(48)}${String(v.length).padStart(6)}${pctl(v, 0.5).toFixed(1).padStart(8)}s${pctl(v, 0.9).toFixed(1).padStart(8)}s${(sum / 60).toFixed(0).padStart(10)}m`);
}
