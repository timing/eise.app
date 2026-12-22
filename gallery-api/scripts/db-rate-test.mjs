// "Is the analytics DB overloaded, or am I being throttled?"
//
// Usage: cd gallery-api && node --env-file=.env scripts/db-rate-test.mjs
//
// These look identical from one client (queries are slow) but have opposite
// fixes. Overload is a property of the database: everyone suffers, and the
// pain tracks how hard PRODUCTION is working. Throttling is a property of my
// connection: the pain tracks how hard *I* have been hammering, and a quiet
// client stays fast no matter what prod is doing.
//
// So vary only my own request rate and hold everything else constant:
//
//   SLOW  12 queries, one every 5s      (low volume from me)
//   FAST  ~150 queries, one every 400ms (high volume from me)
//   COOL  60s of silence
//   SLOW2 same as SLOW, to see if it recovered
//
// Each phase also records how many events production wrote during it, which
// is the overload control. Read the result like this:
//
//   FAST degrades, SLOW stays fast, SLOW2 recovers      -> per-client throttle
//   SLOW and FAST both slow, tracking prod write volume -> genuine overload
//   SLOW2 still slow after the cooldown                 -> neither; something stuck
//
// Note the DB is in WAL mode (journal_mode=wal), so writer locks do NOT block
// readers. Plain table-lock contention is not a candidate explanation for slow
// SELECTs here; it would have to be CPU, IO or admission control.
import { createClient } from '@libsql/client';

const url = process.env.ANALYTICS_DB_URL;
if (!url) { console.error('ANALYTICS_DB_URL not set'); process.exit(1); }
const db = createClient({ url, authToken: process.env.ANALYTICS_DB_TOKEN });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const hit = async () => {
	const t0 = process.hrtime.bigint();
	try { await db.execute('SELECT 1'); return { ms: Number(process.hrtime.bigint() - t0) / 1e6 }; }
	catch (e) { return { ms: Number(process.hrtime.bigint() - t0) / 1e6, err: e.cause?.code || e.code }; }
};
const stats = (xs) => {
	const s = xs.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
	const p = (q) => Math.round(s[Math.floor(q * (s.length - 1))]);
	return `n=${String(s.length).padStart(3)}  p50 ${String(p(0.5)).padStart(5)}  p90 ${String(p(0.9)).padStart(6)}  max ${String(p(1)).padStart(6)}`;
};

const phase = async (name, count, gapMs) => {
	const from = Date.now();
	const out = [];
	for (let i = 0; i < count; i++) { out.push(await hit()); if (gapMs) await sleep(gapMs); }
	const to = Date.now();
	const w = await db.execute({
		sql: "SELECT COUNT(*) n FROM events WHERE site_id='eise-prod' AND ts > ? AND ts <= ?", args: [from, to] });
	const secs = Math.round((to - from) / 1000);
	const errs = out.filter((r) => r.err).length;
	console.log(`${name.padEnd(6)} ${stats(out.map((r) => r.ms))}  errs ${errs}   [${secs}s, prod wrote ${w.rows[0].n} = ${(Number(w.rows[0].n) / (secs / 60)).toFixed(0)}/min]`);
	// Did it get worse as the phase went on?
	if (out.length >= 20) {
		const q = Math.floor(out.length / 4);
		const first = out.slice(0, q).map((r) => r.ms).sort((a, b) => a - b);
		const last = out.slice(-q).map((r) => r.ms).sort((a, b) => a - b);
		console.log(`       within-phase drift: first quarter p50 ${Math.round(first[Math.floor(first.length / 2)])} ms -> last quarter p50 ${Math.round(last[Math.floor(last.length / 2)])} ms`);
	}
	return out;
};

console.log('phase  latency (ms)                                  context\n');
await hit();
await phase('SLOW', 12, 5000);
await phase('FAST', 150, 400);
console.log('COOL   (60s of silence)');
await sleep(60000);
await phase('SLOW2', 12, 5000);
