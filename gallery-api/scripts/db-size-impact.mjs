// "Is the DB's size what makes queries slow, or is it something else?"
//
// Usage: cd gallery-api && node --env-file=.env scripts/db-size-impact.mjs
//
// The claim worth testing: the events table is 812MB of a 1024MB ceiling, it
// no longer fits in cache, so reads pay cold IO and that is the slowness.
//
// If that is true, cost and spike rate must scale with HOW MUCH DATA a query
// touches. So sweep the window from 1 day to 365 and compare, against two
// controls that touch almost nothing:
//
//   SELECT 1            -- no table at all
//   SELECT from sites   -- a tiny table
//
// If the controls spike as badly as the 365-day scan, size is NOT the driver
// and pruning will not fix the spikes.
//
// Every query uses a distinct time window: repeating an identical query hits
// a server-side result cache and returns in ~130ms, which makes any
// repeated-query measurement meaningless.
import { openAnalyticsDb } from './lib/db.mjs';

const { db } = openAnalyticsDb();
const site = 'eise-prod';
const N = Number(process.argv[2] || 12);

// Deliberately bypass the retry helper: we are measuring raw behaviour
// including failures, not trying to survive them.
const raw = async (sql, args = []) => {
	const t0 = Date.now();
	try { await db.execute({ sql, args }); return Date.now() - t0; }
	catch { return -(Date.now() - t0); }   // negative marks a failure
};

const report = (label, times, rows) => {
	const ok = times.filter((t) => t > 0).sort((a, b) => a - b);
	const fails = times.filter((t) => t < 0).length;
	const p = (q) => (ok.length ? Math.round(ok[Math.floor(q * (ok.length - 1))]) : NaN);
	const spikes = ok.filter((t) => t > 5000).length;
	console.log(`${label.padEnd(26)} p50 ${String(p(0.5)).padStart(6)}  p90 ${String(p(0.9)).padStart(7)}  ` +
		`max ${String(p(1)).padStart(7)}  >5s ${spikes}/${ok.length}  fail ${fails}  ${rows}`);
};

console.log(`\n=== does cost scale with data touched? (${N} runs each, distinct window every time) ===\n`);

// Controls first: these touch essentially nothing.
{
	const t = [];
	for (let i = 0; i < N; i++) t.push(await raw('SELECT ?', [i]));
	report('control: SELECT ? ', t, '(no table)');
}
{
	const t = [];
	for (let i = 0; i < N; i++) t.push(await raw('SELECT COUNT(*) FROM sites WHERE id != ?', [`x${i}`]));
	report('control: tiny table', t, '(sites)');
}

// Now the real thing, scaling the window.
for (const days of [1, 7, 30, 90, 365]) {
	const t = [];
	let scanned = 0;
	for (let i = 0; i < N; i++) {
		const to = Date.now() - i * 997;          // distinct window each run
		const from = to - days * 86400000;
		t.push(await raw(
			`SELECT path, COUNT(*) pv, COUNT(DISTINCT session_id) s FROM events
			 WHERE site_id=? AND event_name='pageview' AND path IS NOT NULL AND ts>=? AND ts<?
			 GROUP BY path ORDER BY pv DESC LIMIT 50`, [site, from, to]));
	}
	const r = await db.execute({
		sql: `SELECT COUNT(*) n FROM events WHERE site_id=? AND event_name='pageview' AND ts>=?`,
		args: [site, Date.now() - days * 86400000] });
	scanned = Number(r.rows[0].n);
	report(`events, ${String(days).padStart(3)}d window`, t, `~${scanned} rows scanned`);
}

console.log('\nIf the two controls are clean and cost climbs with the window,');
console.log('size/IO is real and pruning helps. If the controls spike too,');
console.log('the spikes are platform-side and pruning will not touch them.');
