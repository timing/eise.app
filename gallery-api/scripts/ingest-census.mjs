// Inputs needed to size the /a/event guards: every event name we actually
// emit, and how fast a real session legitimately fires events (so a rate
// limit cannot clip genuine telemetry).
// Usage: cd gallery-api && node --env-file=.env scripts/ingest-census.mjs [days]
import { openAnalyticsDb } from './lib/db.mjs';
const { qAll } = openAnalyticsDb();
const days = Number(process.argv[2] || 90);
const since = Date.now() - days * 86400e3;

const [names, perMin, perMinTop] = await qAll([
	[`SELECT event_name, COUNT(*) n, MIN(ts) f, MAX(ts) l FROM events
	  WHERE ts >= ? GROUP BY event_name ORDER BY n DESC`, [since]],
	// Busiest minute of any single session: the realistic burst ceiling.
	[`SELECT MAX(c) mx, AVG(c) av, COUNT(*) buckets FROM (
	    SELECT session_id, ts/60000 m, COUNT(*) c FROM events
	    WHERE ts >= ? GROUP BY session_id, m)`, [since]],
	[`SELECT session_id, ts/60000 m, COUNT(*) c FROM events
	  WHERE ts >= ? GROUP BY session_id, m ORDER BY c DESC LIMIT 10`, [since]],
]);

console.log(`Event names, last ${days}d (${names.length} distinct)\n`);
for (const r of names) console.log(`  ${String(r.n).padStart(7)}  ${r.event_name}`);

console.log(`\nEvents per session per minute: max=${perMin[0].mx}  avg=${Number(perMin[0].av).toFixed(2)}  buckets=${perMin[0].buckets}`);
console.log('Busiest single minutes:');
for (const r of perMinTop) console.log(`  ${r.c.toString().padStart(5)}  sid=${String(r.session_id).slice(0, 8)} at ${new Date(Number(r.m) * 60000).toISOString().slice(0, 16)}`);
