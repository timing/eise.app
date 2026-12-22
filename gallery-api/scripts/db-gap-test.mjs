// "Does leaving the connection idle between queries cause the spikes?"
//
// Usage: cd gallery-api && node --env-file=.env scripts/db-gap-test.mjs
//
// db-rate-test.mjs produced a backwards result: hammering at 400ms gave a
// p50 of 82ms, while politely spacing queries 5s apart gave 247ms and a
// 15.7s outlier. Querying MORE made it faster. That rules out both throttling
// and load-proportional overload, and leaves connection reuse: at 400ms the
// HTTP keep-alive connection is still warm, at 5s it has gone away and each
// query pays to re-establish it -- occasionally very badly.
//
// This sweeps the gap between queries and reports the spike rate at each. If
// the hypothesis holds, spike rate climbs with gap length while the floor
// stays flat, since the query itself never changes.
//
// This matters because it is exactly the shape of a real analytics script:
// a handful of queries with parsing and thinking in between, which is the
// worst case, and the reason db.batch() helps so much more than it should.
import { createClient } from '@libsql/client';

const url = process.env.ANALYTICS_DB_URL;
if (!url) { console.error('ANALYTICS_DB_URL not set'); process.exit(1); }
const db = createClient({ url, authToken: process.env.ANALYTICS_DB_TOKEN });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const hit = async () => {
	const t0 = process.hrtime.bigint();
	try { await db.execute('SELECT 1'); return Number(process.hrtime.bigint() - t0) / 1e6; }
	catch { return NaN; }
};

const PLAN = [
	{ gap: 200, n: 40 },
	{ gap: 2000, n: 25 },
	{ gap: 8000, n: 20 },
	{ gap: 20000, n: 12 },
];

console.log('gap between queries -> latency and spike rate\n');
console.log('  gap     n   p50     p90      max   >500ms   >2s');
await hit();

for (const { gap, n } of PLAN) {
	const out = [];
	for (let i = 0; i < n; i++) { out.push(await hit()); await sleep(gap); }
	const ok = out.filter(Number.isFinite).sort((a, b) => a - b);
	const p = (q) => Math.round(ok[Math.floor(q * (ok.length - 1))]);
	const over = (t) => out.filter((x) => x > t).length;
	console.log(`${String(gap / 1000).padStart(5)}s ${String(n).padStart(4)} ${String(p(0.5)).padStart(5)} ${String(p(0.9)).padStart(7)} ${String(p(1)).padStart(8)}   ${String(over(500)).padStart(2)}/${n}  ${String(over(2000)).padStart(2)}/${n}`);
}
console.log('\nIf the floor (p50) stays flat while the spike columns grow with gap,');
console.log('the cost is in re-establishing an idle connection, not in the query.');
