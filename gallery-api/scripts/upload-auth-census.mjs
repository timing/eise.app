// Which guard is letting gallery uploads through, and can the desktop grace
// window be closed yet?
//
// POST /submissions accepts two things: a signed upload token, or - until
// ELECTRON_GRACE_UNTIL in src/uploadToken.js - the bare `app://eise` origin
// from a desktop client too old to send one. This is the read that decides
// when that second path can go. If nothing has needed 'electron-grace' for a
// good stretch, delete the branch; if uploads still arrive on it, move the
// date and note the number here.
//
// Usage: cd gallery-api && node --env-file=.env scripts/upload-auth-census.mjs [days=120]
import { createClient } from '@libsql/client';

const days = Number(process.argv[2] || 120);
const since = Date.now() - days * 86400e3;
const db = createClient({
	url: process.env.BUNNY_DATABASE_URL,
	authToken: process.env.BUNNY_DATABASE_AUTH_TOKEN,
});

const GRACE_UNTIL = '2027-06-01T00:00:00Z';

const { rows: totals } = await db.execute({
	sql: `SELECT COALESCE(upload_auth,'(before the guards)') a, COUNT(*) n,
	             MIN(created_at) first_ts, MAX(created_at) last_ts
	      FROM submissions WHERE created_at >= ? GROUP BY a ORDER BY n DESC`,
	args: [since],
});

const d = ms => new Date(Number(ms)).toISOString().slice(0, 10);
console.log(`Gallery uploads, last ${days}d\n`);
for (const r of totals) {
	console.log(`  ${String(r.n).padStart(5)}  ${String(r.a).padEnd(20)} ${d(r.first_ts)} .. ${d(r.last_ts)}`);
}

const { rows: byWeek } = await db.execute({
	sql: `SELECT strftime('%Y-%W', created_at/1000, 'unixepoch') wk,
	             SUM(upload_auth = 'electron-grace') grace,
	             SUM(upload_auth = 'token') token
	      FROM submissions WHERE created_at >= ? GROUP BY wk ORDER BY wk DESC LIMIT 16`,
	args: [since],
});

console.log(`\nby week (newest first):`);
for (const r of byWeek) {
	console.log(`  ${r.wk}  token=${String(r.token ?? 0).padStart(4)}  grace=${String(r.grace ?? 0).padStart(4)}`);
}

const lastGrace = byWeek.find(r => Number(r.grace) > 0);
const guarded = totals.reduce((n, r) => n + (r.a === 'token' || r.a === 'electron-grace' ? Number(r.n) : 0), 0);
console.log(`\nGrace window closes ${GRACE_UNTIL.slice(0, 10)}.`);
if (!guarded) {
	// Otherwise "nothing used the grace" reads as "safe to remove" when it
	// really means the guards had not shipped yet during this window.
	console.log(`  No upload in this window went through either guard, so this says nothing yet.`);
	console.log(`  Re-run once guarded uploads have been landing for a while.`);
} else if (lastGrace) {
	console.log(`  Still in use as recently as week ${lastGrace.wk}. Closing it now would break those uploads.`);
} else {
	console.log(`  ${guarded} guarded uploads, none on the grace path. Safe to delete the branch`);
	console.log(`  in src/uploadToken.js and the one in index.js that calls it.`);
}
