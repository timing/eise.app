// "Is the analytics DB slow, or is it the network?"
//
// Usage: cd gallery-api && node --env-file=.env scripts/db-latency.mjs
//
// Companion to db-size.mjs. That one answers "how full"; this one answers
// "how fast, and why". It separates the two costs that make an analytics
// script feel sluggish:
//
//   - Round-trip floor: `SELECT 1` repeated. This is pure network + Bunny
//     edge overhead and is the price EVERY statement pays. A script that
//     issues 15 statements pays it 15 times, serially.
//   - Scan cost: counts and GROUP BYs over the events table, with and
//     without an index-usable predicate. The gap between the floor and
//     these is the DB actually working.
//
// It also prints the index list and EXPLAIN QUERY PLAN for the two shapes
// every analytics script uses (event_name + ts filter, and GROUP BY
// event_name over a window), because "SCAN events" in a plan means the
// query reads the whole 800 MB table no matter how narrow the window is.
import { createClient } from '@libsql/client';

const url = process.env.ANALYTICS_DB_URL;
if (!url) { console.error('ANALYTICS_DB_URL not set'); process.exit(1); }
const db = createClient({ url, authToken: process.env.ANALYTICS_DB_TOKEN });

const t = async (label, sql, args = [], raw = false) => {
	const t0 = process.hrtime.bigint();
	const r = await db.execute({ sql, args });
	const ms = Number(process.hrtime.bigint() - t0) / 1e6;
	console.log(`${String(Math.round(ms)).padStart(6)} ms  ${label}`);
	return raw ? ms : r.rows;
};

const cutoff = Date.now() - 7 * 86400000;

console.log('round-trip floor (no table access):');
const floor = [];
for (let i = 1; i <= 8; i++) floor.push(await t(`  SELECT 1  #${i}`, 'SELECT 1', [], true));
floor.sort((a, b) => a - b);
console.log(`  min ${Math.round(floor[0])} ms   median ${Math.round(floor[4])} ms   max ${Math.round(floor.at(-1))} ms`);

console.log('\nscan cost (all filtered to site_id = eise-prod, as the scripts do):');
await t('  COUNT(*) whole table', 'SELECT COUNT(*) n FROM events');
await t('  COUNT 7d by ts', "SELECT COUNT(*) n FROM events WHERE site_id='eise-prod' AND ts > ?", [cutoff]);
await t('  COUNT 7d stack_start', "SELECT COUNT(*) n FROM events WHERE site_id='eise-prod' AND event_name='stack_start' AND ts > ?", [cutoff]);
await t('  GROUP BY event_name 7d', "SELECT event_name, COUNT(*) n FROM events WHERE site_id='eise-prod' AND ts > ? GROUP BY event_name", [cutoff]);
await t('  props_json LIKE scan 7d', "SELECT COUNT(*) n FROM events WHERE site_id='eise-prod' AND ts > ? AND props_json LIKE '%reader%'", [cutoff]);
await t('  no site_id (index-blind)', 'SELECT COUNT(*) n FROM events WHERE ts > ?', [cutoff]);

console.log('\nindexes on events:');
const idx = await db.execute("SELECT name, sql FROM sqlite_master WHERE type='index' AND tbl_name='events'");
if (!idx.rows.length) console.log('  (none)');
for (const r of idx.rows) console.log(`  ${r.name}  ::  ${r.sql ?? '(implicit)'}`);

console.log('\nquery plans:');
for (const [label, sql] of [
	['event_name + ts', "SELECT COUNT(*) FROM events WHERE site_id='eise-prod' AND event_name='stack_start' AND ts > ?"],
	['GROUP BY over window', "SELECT event_name, COUNT(*) FROM events WHERE site_id='eise-prod' AND ts > ? GROUP BY event_name"],
	['window without site_id', 'SELECT COUNT(*) FROM events WHERE ts > ?'],
]) {
	const p = await db.execute({ sql: `EXPLAIN QUERY PLAN ${sql}`, args: [cutoff] });
	console.log(`  ${label}:`);
	for (const r of p.rows) console.log(`    ${r.detail}`);
}

// The lever: every execute() pays the round-trip floor above, serially. A
// script with 15 statements pays it 15 times. db.batch() sends them in one
// request, so the same work costs roughly one round trip.
console.log('\nround trips vs batching (8 identical COUNT queries):');
const eight = ['stack_start', 'stack_finished', 'stack_failed', 'export',
	'pageview', 'stack_step', 'stack_ping', 'stack_abandoned'].map((n) => ({
	sql: "SELECT COUNT(*) n FROM events WHERE site_id='eise-prod' AND event_name=? AND ts > ?",
	args: [n, cutoff],
}));
const time = async (label, fn) => {
	const t0 = process.hrtime.bigint();
	await fn();
	console.log(`${String(Math.round(Number(process.hrtime.bigint() - t0) / 1e6)).padStart(6)} ms  ${label}`);
};
await time('  8 sequential execute()', async () => { for (const q of eight) await db.execute(q); });
await time('  8 in one batch()', async () => { await db.batch(eight, 'read'); });
