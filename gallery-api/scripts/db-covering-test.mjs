// "Is the index wrong, or just not covering?"
//
// Usage: cd gallery-api && node --env-file=.env scripts/db-covering-test.mjs [runs=15]
//
// These are AGGREGATES over a time range. No index can count 25,000 rows
// without visiting 25,000 entries, so cost scaling with the window is normal
// and does not by itself mean the index is wrong.
//
// The real question is what each visit COSTS. idx_events_site_event_ts holds
// (site_id, event_name, ts). A query needing only those columns is answered
// from the index alone -- EXPLAIN says COVERING INDEX. A query that also
// needs path, session_id, role or bot must do a rowid lookup into the 812MB
// table for every matching entry, and the plan drops to plain INDEX.
//
// So compare queries over the SAME rows that differ only in which columns
// they touch. If the covering ones are much cheaper, a wider index is the
// fix. If they cost the same, row fetches are not the problem and a covering
// index would be wasted space on a DB already at 79% of its ceiling.
import { openAnalyticsDb } from './lib/db.mjs';

const { db } = openAnalyticsDb();
const site = 'eise-prod';
const RUNS = Number(process.argv[2] || 15);
const WHERE = `site_id=? AND event_name='pageview' AND ts>=? AND ts<?`;

const CASES = [
  ['covering: COUNT(*)',            `SELECT COUNT(*) n FROM events WHERE ${WHERE}`],
  ['covering: GROUP BY ts-day',     `SELECT DATE(ts/1000,'unixepoch') d, COUNT(*) n FROM events WHERE ${WHERE} GROUP BY d`],
  ['needs row: DISTINCT session',   `SELECT COUNT(DISTINCT session_id) n FROM events WHERE ${WHERE}`],
  ['needs row: GROUP BY path',      `SELECT path, COUNT(*) n FROM events WHERE ${WHERE} GROUP BY path ORDER BY n DESC LIMIT 50`],
  ['needs row: path + DISTINCT',    `SELECT path, COUNT(*) pv, COUNT(DISTINCT session_id) s FROM events WHERE ${WHERE} GROUP BY path ORDER BY pv DESC LIMIT 50`],
];

const time = async (sql, args) => {
  const t0 = Date.now();
  try { await db.execute({ sql, args }); return Date.now() - t0; }
  catch { return -(Date.now() - t0); }
};

for (const days of [30, 90]) {
  console.log(`\n=== ${days}-day window, ${RUNS} runs each, distinct window every run ===\n`);
  for (const [label, sql] of CASES) {
    const t = [];
    for (let i = 0; i < RUNS; i++) {
      const to = Date.now() - i * 997;
      t.push(await time(sql, [site, to - days * 86400000, to]));
    }
    const ok = t.filter(x => x > 0).sort((a, b) => a - b);
    const p = q => Math.round(ok[Math.floor(q * (ok.length - 1))]);
    console.log(`  ${label.padEnd(30)} p50 ${String(p(0.5)).padStart(5)}  p90 ${String(p(0.9)).padStart(6)}  max ${String(p(1)).padStart(6)}  fail ${t.filter(x=>x<0).length}`);
  }
}

console.log('\n=== plans (look for COVERING INDEX vs INDEX) ===');
for (const [label, sql] of CASES) {
  const r = await db.execute({ sql: `EXPLAIN QUERY PLAN ${sql}`, args: [site, Date.now() - 30*86400000, Date.now()] });
  console.log(`\n  ${label}:`);
  for (const row of r.rows) console.log(`     ${row.detail}`);
}
