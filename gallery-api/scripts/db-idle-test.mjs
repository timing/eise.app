// "Does the analytics DB go to sleep when nobody is using it?"
//
// Usage: cd gallery-api && node --env-file=.env scripts/db-idle-test.mjs
//
// Bunny Database is documented as spinning down when idle, so a cold start is
// the obvious theory for a slow analytics script. The fix it implies (keep
// something warm) is very different from the fix a throttle implies (send
// fewer, bigger requests), so it is worth separating.
//
// THE TRAP THIS SCRIPT EXISTS TO AVOID: you cannot make this DB idle by
// not querying it. Production writes a pageview or stack event to the SAME
// database every ~2s at median, so "I stopped querying for 120s" is not
// "the DB was idle for 120s" -- it is only you being quiet while the rest of
// the world keeps it warm. An earlier version of this script ignored that and
// confidently reported a verdict from a test that could not produce one.
//
// So each trial now counts the prod events that landed during its own quiet
// window and refuses to judge a window that was not actually quiet. Expect
// most trials to come back INVALID during the day. That is the honest answer,
// not a failure.
//
// Method, when a window IS genuinely quiet: a cold start has one shape and
// only one -- request #1 slow, #2-#5 fast, penalty growing with idle time.
import { createClient } from '@libsql/client';

const url = process.env.ANALYTICS_DB_URL;
if (!url) { console.error('ANALYTICS_DB_URL not set'); process.exit(1); }
const db = createClient({ url, authToken: process.env.ANALYTICS_DB_TOKEN });

const hit = async () => {
	const t0 = process.hrtime.bigint();
	try { await db.execute('SELECT 1'); } catch (e) { return { ms: Number(process.hrtime.bigint() - t0) / 1e6, err: e.cause?.code || e.code }; }
	return { ms: Number(process.hrtime.bigint() - t0) / 1e6 };
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fmt = (r) => (r.err ? `ERR(${r.err})` : `${Math.round(r.ms)}`);

// How many events did production write between two wall-clock marks? This is
// the guard: it tells us whether our "idle" window was idle for the DB too.
const prodWrites = async (from, to) => {
	const r = await db.execute({
		sql: "SELECT COUNT(*) n FROM events WHERE site_id='eise-prod' AND ts > ? AND ts <= ?",
		args: [from, to],
	});
	return Number(r.rows[0].n);
};

const IDLES = [30, 60, 120, 300];
console.log('Each trial goes quiet, then fires 5 SELECT 1s.');
console.log('A trial only counts if production stayed quiet too.\n');
await hit(); // prime

let valid = 0;
for (const idle of IDLES) {
	const from = Date.now();
	await sleep(idle * 1000);
	const to = Date.now();

	const burst = [];
	for (let i = 0; i < 5; i++) burst.push(await hit());

	// Ask AFTER the burst so the write has time to land, but bound the window
	// to the quiet period itself.
	const n = await prodWrites(from, to);
	const times = burst.map(fmt).map((s) => s.padStart(6)).join(' ');

	if (n > 0) {
		console.log(`after ${String(idle).padStart(3)}s quiet:  ${times}   INVALID - prod wrote ${n} events during this window`);
		continue;
	}
	valid++;
	const [first, ...rest] = burst;
	const restOk = rest.filter((r) => !r.err).map((r) => r.ms).sort((a, b) => a - b);
	const restMed = restOk[Math.floor(restOk.length / 2)];
	const verdict = first.err || restMed === undefined ? 'inconclusive'
		: first.ms > restMed * 3 ? 'first is slow  <- cold-start shape'
		: 'first is normal  <- no wake-up cost';
	console.log(`after ${String(idle).padStart(3)}s quiet:  ${times}   ${verdict}`);
}

if (valid === 0) {
	console.log('\nNo valid trials: production never stopped writing, so the DB was');
	console.log('never idle and a cold start could not have been observed. Re-run');
	console.log('during a genuine traffic lull, or test on a scratch DB with no');
	console.log('traffic at all. Run scripts/db-quiet-windows.mjs to find a lull.');
} else {
	console.log(`\n${valid}/${IDLES.length} trials were valid.`);
}
