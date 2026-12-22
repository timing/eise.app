// Does a wider, better-ordered index make the dashboard's queries cheaper?
// Measure it, do not reason about it.
//
// Usage: cd gallery-api && node --env-file=.env scripts/db-index-experiment.mjs [runs=15] [--keep=A,C]
//
// !! CREATES AND DROPS INDEXES ON THE PRODUCTION ANALYTICS DB !!
// All candidates are partial (WHERE event_name='pageview'), covering ~116k
// rows rather than all 769k, and every one is dropped again unless --keep
// names it. Nothing deletes or rewrites data: CREATE INDEX and DROP INDEX
// are the only writes, and DROP fully reverses CREATE.
//
// WHAT THE FIRST RUN (2026-12-22) ESTABLISHED, so it is not re-derived:
//
//   - Index A took the Top-pages query from p50 292 -> 108ms and, more to
//     the point, p90 861 -> 229ms and max 2611 -> 455ms. The tail is what
//     the dashboard actually suffers from, and that is where it paid.
//   - The whole win came from being COVERING. The three temp B-trees stayed
//     in the plan. Shape B put path+session_id in key order to kill the
//     GROUP BY and DISTINCT sorts, and the planner REFUSED to use it: its
//     plan still read idx_events_site_event_ts, so B's timings are baseline
//     noise, not a measurement of B. Losing the ts seek costs more than the
//     sorts do.
//   - Size cost was ZERO: the file stayed at 812.0MB because the freelist
//     had ~276MB of reusable pages. Build time 0.7s. The ceiling argument
//     against keeping an index does not apply.
//
// WHICH QUERY TO INDEX IS NOW THE REAL QUESTION. Top pages moved to the
// deferred `part=secondary` request, so speeding it up is no longer what the
// user waits on. The primary request is days + totals + breakdowns, and
// index A does not cover those: q0 needs visitor_hash, which A lacks. Hence
// shape C, aimed squarely at the request that blocks first paint.
import { openAnalyticsDb } from './lib/db.mjs';

const { db } = openAnalyticsDb();
const RUNS = Number(process.argv.find(a => /^\d+$/.test(a)) || 15);
const keepArg = (process.argv.find(a => a.startsWith('--keep=')) || '').split('=')[1] || '';
const keep = new Set(keepArg.split(',').map(s => s.trim()).filter(Boolean));
const site = 'eise-prod';

// The two queries that matter, verbatim in shape.
const QUERIES = {
	pages: `SELECT path, COUNT(*) pv, COUNT(DISTINCT session_id) s FROM events
		WHERE site_id=? AND event_name='pageview' AND path IS NOT NULL AND ts>=? AND ts<?
			AND (? = 1 OR COALESCE(role,'')!='admin') AND (? = 1 OR bot IS NULL)
		GROUP BY path ORDER BY pv DESC LIMIT 50`,
	daily: `SELECT DATE(ts/1000,'unixepoch') AS day, COUNT(*) AS pageviews,
			COUNT(DISTINCT session_id) AS sessions,
			COUNT(DISTINCT visitor_hash) AS daily_uniques,
			SUM(CASE WHEN role='admin' THEN 1 ELSE 0 END) AS admin_pageviews
		FROM events WHERE site_id=? AND event_name='pageview' AND ts>=? AND ts<?
			AND (? = 1 OR COALESCE(role,'')!='admin') AND (? = 1 OR bot IS NULL)
		GROUP BY day ORDER BY day ASC`,
};

const IDX = {
	// Winner of round one. Covers the Top-pages query (now deferred).
	A: ['idx_pv_ts_path',
		`CREATE INDEX idx_pv_ts_path ON events(site_id, ts, path, session_id, role, bot) WHERE event_name='pageview'`],
	// Aimed at the PRIMARY request: adds visitor_hash so the daily query is
	// covered too. Wider, so it is worth checking it does not regress pages.
	C: ['idx_pv_ts_full',
		`CREATE INDEX idx_pv_ts_full ON events(site_id, ts, session_id, visitor_hash, path, role, bot) WHERE event_name='pageview'`],
};

const sizeMb = async () => {
	const pc = Number(Object.values((await db.execute('PRAGMA page_count')).rows[0])[0]);
	const ps = Number(Object.values((await db.execute('PRAGMA page_size')).rows[0])[0]);
	return ((pc * ps) / 1048576).toFixed(1);
};
const freeMb = async () => {
	const fl = Number(Object.values((await db.execute('PRAGMA freelist_count')).rows[0])[0]);
	const ps = Number(Object.values((await db.execute('PRAGMA page_size')).rows[0])[0]);
	return ((fl * ps) / 1048576).toFixed(1);
};

const measure = async (sql, label) => {
	const t = [];
	for (let i = 0; i < RUNS; i++) {
		const to = Date.now() - i * 997;            // distinct window: defeats the result cache
		const t0 = Date.now();
		try { await db.execute({ sql, args: [site, to - 30 * 86400000, to, 0, 0] }); t.push(Date.now() - t0); }
		catch { t.push(NaN); }
	}
	const ok = t.filter(Number.isFinite).sort((a, b) => a - b);
	const p = (q) => Math.round(ok[Math.floor(q * (ok.length - 1))]);
	console.log(`    ${label.padEnd(18)} p50 ${String(p(0.5)).padStart(5)}  p90 ${String(p(0.9)).padStart(6)}  max ${String(p(1)).padStart(6)}  fail ${t.length - ok.length}`);
	return { p50: p(0.5), p90: p(0.9) };
};

// Whether the planner actually took the bait. Round one's shape B was
// rejected outright, and its timings looked like a mild win purely by
// chance -- so always check this before believing a number.
const usesIndex = async (sql, idxName) => {
	const r = await db.execute({ sql: `EXPLAIN QUERY PLAN ${sql}`, args: [site, Date.now() - 30 * 86400000, Date.now(), 0, 0] });
	const detail = r.rows.map(x => x.detail).join(' | ');
	return { used: detail.includes(idxName), covering: detail.includes('COVERING INDEX'), detail };
};

console.log(`\n=== index experiment, ${RUNS} runs each, distinct window every run ===`);
console.log(`DB size ${await sizeMb()} MB, freelist ${await freeMb()} MB reusable\n`);

const results = {};
console.log('baseline:');
for (const [qname, sql] of Object.entries(QUERIES)) results[`baseline/${qname}`] = await measure(sql, qname);

for (const [name, [idxName, ddl]] of Object.entries(IDX)) {
	console.log(`\n--- ${name}: ${idxName} ---`);
	const t0 = Date.now();
	await db.execute(`DROP INDEX IF EXISTS ${idxName}`);
	await db.execute(ddl);
	console.log(`  built in ${((Date.now() - t0) / 1000).toFixed(1)}s   DB ${await sizeMb()} MB   freelist ${await freeMb()} MB`);
	for (const [qname, sql] of Object.entries(QUERIES)) {
		const plan = await usesIndex(sql, idxName);
		results[`${name}/${qname}`] = await measure(sql, qname);
		console.log(`      plan: ${plan.used ? (plan.covering ? 'USED, covering' : 'USED, not covering') : 'NOT USED -- number above is meaningless'}`);
		if (!plan.used) console.log(`            ${plan.detail}`);
	}
	if (!keep.has(name)) {
		await db.execute(`DROP INDEX IF EXISTS ${idxName}`);
		console.log(`  dropped ${idxName}`);
	} else {
		console.log(`  KEEPING ${idxName}`);
	}
}

console.log(`\n=== summary (p50 / p90 ms, lower is better) ===`);
for (const qname of Object.keys(QUERIES)) {
	const base = results[`baseline/${qname}`];
	console.log(`  ${qname}:`);
	for (const name of ['baseline', ...Object.keys(IDX)]) {
		const r = results[`${name}/${qname}`];
		if (!r) continue;
		const d = name === 'baseline' ? '' : `   p90 ${(base.p90 / r.p90).toFixed(1)}x`;
		console.log(`    ${name.padEnd(10)} ${String(r.p50).padStart(5)} / ${String(r.p90).padStart(5)}${d}`);
	}
}
console.log(`\nDB size after: ${await sizeMb()} MB${keep.size ? ` (kept ${[...keep].join(', ')})` : ' (all test indexes dropped)'}`);
console.log('\nJudge on p90, not p50: the dashboard is not slow at the median,');
console.log('it is slow in the tail. And ignore any row whose plan says NOT USED.');
