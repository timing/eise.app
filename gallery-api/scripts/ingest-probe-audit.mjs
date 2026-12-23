// What did someone actually send to the unauthenticated /a/event ingest?
//
// Dumps every event in a window whose name, site_id or props look like a
// probe, plus the sessions behind them and the variants they tried to set.
// The ingest accepts any site_id / event name / props from anyone, so this is
// the view of what that freedom has been used for.
//
// Usage: cd gallery-api && node --env-file=.env scripts/ingest-probe-audit.mjs [fromISO] [toISO]
import { openAnalyticsDb } from './lib/db.mjs';

const { q, qAll } = openAnalyticsDb();
const from = Date.parse(process.argv[2] || '2026-12-23T06:50:00Z');
const to = Date.parse(process.argv[3] || '2026-12-23T08:10:00Z');
const t = ms => new Date(Number(ms)).toISOString().replace('T', ' ').slice(0, 19);

const KNOWN = `('pageview','human_interaction','stack_start','stack_step','stack_ping','stack_finished',
  'stack_failed','stack_abandoned','stack_cancelled','export','post_open','post_failed','publish_open',
  'click_ext','download','file_rejected','gpu_condition','stack_reader_fallback','stack_rating',
  'electron_update_ready','try_sample')`;

const [odd, sites, sess, bursts] = await qAll([
	// Anything whose event name we never emit, or that is suspiciously long.
	[`SELECT ts, site_id, session_id, event_name, path, props_json, variant, role, bot
	  FROM events WHERE ts BETWEEN ? AND ?
	    AND (event_name NOT IN ${KNOWN} OR length(event_name) > 32)
	  ORDER BY ts`, [from, to]],
	[`SELECT site_id, COUNT(*) n FROM events WHERE ts BETWEEN ? AND ? GROUP BY site_id ORDER BY n DESC`, [from, to]],
	// Sessions that exist only to carry one or two events: the signature of a
	// caller minting a fresh session_id per request instead of reusing a cookie.
	[`SELECT s.id, s.country, s.ua_browser, s.ua_os, s.variants_json, s.role, s.bot, s.first_ts,
	         (SELECT COUNT(*) FROM events e WHERE e.session_id = s.id) n,
	         (SELECT group_concat(e.event_name) FROM events e WHERE e.session_id = s.id) evs
	  FROM sessions s WHERE s.first_ts BETWEEN ? AND ?
	  ORDER BY s.first_ts`, [from, to]],
	// Did the public 24h counter get fed?
	[`SELECT ts, session_id, props_json FROM events
	  WHERE ts BETWEEN ? AND ? AND site_id='eise-prod' AND event_name='stack_finished'
	  ORDER BY ts`, [from, to]],
]);

console.log(`Window ${t(from)} .. ${t(to)}\n`);
console.log(`site_id seen: ${sites.map(r => `${r.site_id}=${r.n}`).join('  ')}\n`);

console.log(`Unrecognised / oversized event names: ${odd.length}`);
for (const e of odd) {
	console.log(`  ${t(e.ts)} site=${e.site_id} name=${JSON.stringify(String(e.event_name).slice(0, 80))} len=${String(e.event_name).length}`);
	console.log(`      path=${JSON.stringify(e.path)} variant=${JSON.stringify(e.variant)} role=${e.role ?? '-'} bot=${e.bot ?? '-'}`);
	if (e.props_json) console.log(`      props=${String(e.props_json).slice(0, 400)}`);
}

const oneShot = sess.filter(s => Number(s.n) <= 2);
console.log(`\nSessions created in window: ${sess.length}  (of which <=2 events: ${oneShot.length})`);
for (const s of sess.filter(s => s.variants_json || Number(s.n) <= 2)) {
	console.log(`  ${t(s.first_ts)} ${String(s.country).padEnd(3)} ua=${s.ua_browser ?? 'null'}/${s.ua_os ?? 'null'} n=${s.n} role=${s.role ?? '-'} evs=${String(s.evs).slice(0, 60)}`);
	if (s.variants_json) console.log(`      variants=${s.variants_json}`);
}

console.log(`\nstack_finished on eise-prod in window: ${bursts.length}`);
const perSession = new Map();
for (const b of bursts) perSession.set(b.session_id, (perSession.get(b.session_id) || 0) + 1);
console.log(`  across ${perSession.size} sessions; ${[...perSession.values()].filter(v => v === 1).length} sessions contributed exactly one`);
for (const b of bursts) console.log(`  ${t(b.ts)} sid=${String(b.session_id).slice(0, 8)} props=${b.props_json ? String(b.props_json).slice(0, 160) : 'null'}`);

// `--history` asks the other question: is any of this new, and has it already
// skewed the numbers we report on?
if (process.argv.includes('--history')) {
	const since = Date.now() - 90 * 86400e3;
	const [allSites, nullProps, variantKeys, sessionIdShapes] = await qAll([
		[`SELECT site_id, COUNT(*) n, MIN(ts) first_ts, MAX(ts) last_ts
		  FROM events WHERE ts >= ? GROUP BY site_id ORDER BY n DESC`, [since]],
		// A real stack_finished always carries props. One without them did not
		// come from the app.
		[`SELECT date(ts/1000,'unixepoch') d, COUNT(*) n FROM events
		  WHERE ts >= ? AND site_id='eise-prod' AND event_name='stack_finished'
		    AND (props_json IS NULL OR json_extract(props_json,'$.stack_job_id') IS NULL)
		  GROUP BY d ORDER BY d DESC LIMIT 20`, [since]],
		[`SELECT variants_json, COUNT(*) n FROM sessions
		  WHERE first_ts >= ? AND variants_json IS NOT NULL
		  GROUP BY variants_json ORDER BY n DESC LIMIT 25`, [since]],
		[`SELECT COUNT(*) n FROM sessions WHERE first_ts >= ?
		    AND id NOT GLOB '[0-9a-f]*-[0-9a-f]*-[0-9a-f]*-[0-9a-f]*-[0-9a-f]*'`, [since]],
	]);

	console.log(`\n\n=== last 90d ===`);
	console.log(`\nsite_id values accepted:`);
	for (const r of allSites) console.log(`  ${String(r.n).padStart(7)}  ${JSON.stringify(r.site_id)}  ${new Date(Number(r.first_ts)).toISOString().slice(0,10)} .. ${new Date(Number(r.last_ts)).toISOString().slice(0,10)}`);

	console.log(`\nstack_finished on eise-prod with no stack_job_id (i.e. not from the app), by day:`);
	if (!nullProps.length) console.log('  (none)');
	for (const r of nullProps) console.log(`  ${r.d}  ${r.n}`);

	console.log(`\nDistinct variant assignments stored on sessions:`);
	for (const r of variantKeys) console.log(`  ${String(r.n).padStart(6)}  ${r.variants_json}`);

	console.log(`\nSessions whose id is not uuid-shaped: ${sessionIdShapes[0]?.n ?? 0}`);
}
