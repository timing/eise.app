// "When is the analytics DB actually idle?"
//
// Usage: cd gallery-api && node --env-file=.env scripts/db-quiet-windows.mjs [hours]
//
// Companion to db-idle-test.mjs, which can only judge a cold start during a
// window when production wrote nothing. Those windows are rare during the day
// and this finds them, so you can schedule the test instead of guessing.
//
// It also answers the prior question on its own: if the DB is never quiet for
// longer than Bunny's spin-down threshold, it never cold-starts in practice,
// whatever the threshold turns out to be.
import { createClient } from '@libsql/client';

const url = process.env.ANALYTICS_DB_URL;
if (!url) { console.error('ANALYTICS_DB_URL not set'); process.exit(1); }
const db = createClient({ url, authToken: process.env.ANALYTICS_DB_TOKEN });

const hours = Number(process.argv[2]) || 24;
const now = Date.now();
const r = await db.execute({
	sql: "SELECT ts FROM events WHERE site_id='eise-prod' AND ts > ? ORDER BY ts",
	args: [now - hours * 3600000],
});
const ts = r.rows.map((x) => Number(x.ts));
if (ts.length < 2) { console.log('not enough events'); process.exit(0); }

const gaps = [];
for (let i = 1; i < ts.length; i++) gaps.push({ start: ts[i - 1], sec: (ts[i] - ts[i - 1]) / 1000 });
const sorted = gaps.map((g) => g.sec).sort((a, b) => a - b);
const p = (q) => sorted[Math.floor(q * (sorted.length - 1))];

console.log(`${ts.length} events over ${hours}h`);
console.log(`gap between consecutive writes:  p50 ${p(0.5).toFixed(1)}s  p90 ${p(0.9).toFixed(1)}s  p99 ${p(0.99).toFixed(1)}s  max ${p(1).toFixed(0)}s\n`);

for (const t of [30, 60, 120, 300, 600]) {
	const n = gaps.filter((g) => g.sec > t).length;
	console.log(`  windows quiet > ${String(t).padStart(3)}s: ${String(n).padStart(4)}  (${(n / hours).toFixed(1)}/hour)`);
}

// By hour of day, to show when a long-idle test is even possible.
const byHour = new Map();
for (const g of gaps) {
	const h = new Date(g.start).getHours();
	const cur = byHour.get(h) || { longest: 0, quiet300: 0 };
	cur.longest = Math.max(cur.longest, g.sec);
	if (g.sec > 300) cur.quiet300++;
	byHour.set(h, cur);
}
console.log('\nlongest quiet window by local hour (* = had a >300s window):');
for (let h = 0; h < 24; h++) {
	const v = byHour.get(h);
	if (!v) continue;
	console.log(`  ${String(h).padStart(2, '0')}:00  ${String(Math.round(v.longest)).padStart(5)}s ${v.quiet300 ? '*' : ' '}  ${'#'.repeat(Math.min(Math.round(v.longest / 60), 50))}`);
}
