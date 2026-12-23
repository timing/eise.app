// Second-level timeline for a set of gallery submissions, plus any analytics
// session that overlaps the same window. Tells a hand-driven probe apart from
// a scripted one, and a browser (real app events) from a direct API caller.
//
// Usage: cd gallery-api && node --env-file=.env scripts/probe-timeline.mjs [namePrefix=probe] [padMin=30]
import { createClient } from '@libsql/client';

const prefix = process.argv[2] || 'probe';
const padMin = Number(process.argv[3] || 30);

const gallery = createClient({ url: process.env.BUNNY_DATABASE_URL, authToken: process.env.BUNNY_DATABASE_AUTH_TOKEN });
const analytics = createClient({ url: process.env.ANALYTICS_DB_URL, authToken: process.env.ANALYTICS_DB_TOKEN });

const { rows: subs } = await gallery.execute({
	sql: `SELECT id, name, title, description, ip, created_at, width, height, status
	      FROM submissions WHERE name LIKE ? ORDER BY created_at`,
	args: [`${prefix}%`],
});
if (!subs.length) { console.log(`no submissions with name like '${prefix}%'`); process.exit(0); }

const t = ms => new Date(Number(ms)).toISOString().replace('T', ' ').slice(0, 19);
console.log(`Submissions named '${prefix}*' (${subs.length})\n`);
let prev = null;
for (const r of subs) {
	const gap = prev === null ? '' : `  +${((Number(r.created_at) - prev) / 1000).toFixed(1)}s`;
	prev = Number(r.created_at);
	console.log(`  ${t(r.created_at)}${gap.padEnd(12)} ${String(r.name).padEnd(14)} ${r.width}x${r.height}  ip=${r.ip}`);
	console.log(`      title=${JSON.stringify(r.title)} desc=${JSON.stringify(r.description)}`);
}

const from = Number(subs[0].created_at) - padMin * 60e3;
const to = Number(subs[subs.length - 1].created_at) + padMin * 60e3;
console.log(`\nAnalytics sessions overlapping ${t(from)} .. ${t(to)}:`);
const { rows: sess } = await analytics.execute({
	sql: `SELECT s.id, s.country, s.ua_browser, s.ua_os, s.ua_device, s.bot, s.first_ts, s.last_ts,
	             (SELECT COUNT(*) FROM events e WHERE e.session_id = s.id) n,
	             (SELECT group_concat(DISTINCT e.event_name) FROM events e WHERE e.session_id = s.id) evs
	      FROM sessions s
	      WHERE s.first_ts <= ? AND s.last_ts >= ? ORDER BY s.first_ts`,
	args: [to, from],
});
if (!sess.length) console.log('  (none)');
for (const s of sess) {
	console.log(`  ${t(s.first_ts)} .. ${t(s.last_ts)}  ${String(s.country).padEnd(3)} ${String(s.ua_browser).padEnd(8)} ${String(s.ua_os).padEnd(8)} ${String(s.ua_device).padEnd(7)} bot=${s.bot ?? '-'}  ${s.n} ev: ${String(s.evs).slice(0, 90)}`);
}
