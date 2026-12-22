// Profile the 10 queries behind /admin/analytics/dashboard, one at a time.
//
// Usage: cd gallery-api && node --env-file=.env scripts/dashboard-query-profile.mjs [days=30]
//
// The endpoint sends them as one batch, so a slow dashboard shows up as a
// single opaque number (and at days=30 as a 40s failure). This runs them
// separately with EXPLAIN QUERY PLAN so the cost lands on a specific query
// and a specific index, instead of on "the DB is slow".
import { openAnalyticsDb } from './lib/db.mjs';

const { db, q } = openAnalyticsDb();
const days = Number(process.argv[2] || 30);
const to = Date.now();
const from = to - days * 86400000;
const site = 'eise-prod';
const inc = 0, incBots = 0, limit = 50;
const RETURNING_GAP_MS = 8 * 60 * 60 * 1000;

const adminFilter = `AND (? = 1 OR COALESCE(role, '') != 'admin')`;
const botFilter = `AND (? = 1 OR bot IS NULL)`;
const baseArgs = [site, from, to, inc, incBots];

const Q = [
  ['0 daily', `SELECT DATE(ts/1000,'unixepoch') AS day, COUNT(*) AS pageviews, COUNT(DISTINCT session_id) AS sessions,
      COUNT(DISTINCT visitor_hash) AS daily_uniques, SUM(CASE WHEN role='admin' THEN 1 ELSE 0 END) AS admin_pageviews
    FROM events WHERE site_id=? AND event_name='pageview' AND ts>=? AND ts<? ${adminFilter} ${botFilter}
    GROUP BY day ORDER BY day ASC`, baseArgs],
  ['1 totals', `SELECT COUNT(*) AS pageviews, COUNT(DISTINCT session_id) AS sessions,
      SUM(CASE WHEN role='admin' THEN 1 ELSE 0 END) AS admin_pageviews
    FROM events WHERE site_id=? AND event_name='pageview' AND ts>=? AND ts<? ${adminFilter} ${botFilter}`, baseArgs],
  ['2 pages', `SELECT path, COUNT(*) AS pageviews, COUNT(DISTINCT session_id) AS sessions
    FROM events WHERE site_id=? AND event_name='pageview' AND path IS NOT NULL AND ts>=? AND ts<? ${adminFilter} ${botFilter}
    GROUP BY path ORDER BY pageviews DESC LIMIT ?`, [...baseArgs, limit]],
  ['3 referrers', `SELECT referrer_host, COUNT(*) AS pageviews, COUNT(DISTINCT session_id) AS sessions,
      COUNT(DISTINCT referrer_url) AS distinct_urls
    FROM events WHERE site_id=? AND event_name='pageview' AND referrer_host IS NOT NULL AND referrer_host!=''
      AND ts>=? AND ts<? ${adminFilter} ${botFilter}
    GROUP BY referrer_host ORDER BY pageviews DESC LIMIT ?`, [...baseArgs, limit]],
  ['4 custom events', `SELECT event_name, COUNT(*) AS occurrences, COUNT(DISTINCT session_id) AS sessions
    FROM events WHERE site_id=? AND event_name!='pageview' AND ts>=? AND ts<? ${adminFilter} ${botFilter}
    GROUP BY event_name ORDER BY occurrences DESC LIMIT ?`, [...baseArgs, limit]],
  ['5 returning', `SELECT COUNT(DISTINCT e.session_id) AS returning_count
    FROM events e JOIN sessions s ON s.id=e.session_id
    WHERE e.site_id=? AND e.event_name='pageview' AND e.ts>=? AND e.ts<?
      AND s.first_ts < e.ts - ${RETURNING_GAP_MS}
      AND (? = 1 OR COALESCE(e.role,'')!='admin') AND (? = 1 OR e.bot IS NULL)
      AND (? = '' OR s.ua_os = ?)`, [...baseArgs, '', '']],
];
for (const [dim, col, lim] of [['country','s.country',30],['device','s.ua_device',10],['os','s.ua_os',10],['browser','s.ua_browser',10]]) {
  const applyOs = dim !== 'os';
  Q.push([`${Q.length} bd:${dim}`, `SELECT COALESCE(${col},'(unknown)') AS value, COUNT(DISTINCT e.session_id) AS sessions, COUNT(*) AS pageviews
    FROM events e JOIN sessions s ON s.id=e.session_id
    WHERE e.site_id=? AND e.event_name='pageview' AND e.ts>=? AND e.ts<?
      AND (? = 1 OR COALESCE(e.role,'')!='admin') AND (? = 1 OR e.bot IS NULL)
      ${applyOs ? "AND (? = '' OR s.ua_os = ?)" : ''}
    GROUP BY value ORDER BY pageviews DESC LIMIT ?`,
    applyOs ? [...baseArgs, '', '', lim] : [...baseArgs, lim]]);
}

console.log(`\n=== dashboard queries, days=${days} ===\n`);
const timings = [];
for (const [name, sql, args] of Q) {
  const t0 = Date.now();
  let n = 0, err = null;
  try { n = (await q(sql, args)).length; } catch (e) { err = e.cause?.cause?.code || e.code || e.message; }
  const ms = Date.now() - t0;
  timings.push({ name, ms, err });
  console.log(`${String(ms).padStart(7)} ms  ${name.padEnd(16)} ${err ? 'ERROR ' + err : n + ' rows'}`);
}
console.log(`\ntotal: ${timings.reduce((s, t) => s + t.ms, 0)} ms (the endpoint sends these as ONE batch)`);

console.log('\n=== query plans ===');
for (const [name, sql, args] of Q) {
  try {
    const p = await q(`EXPLAIN QUERY PLAN ${sql}`, args);
    console.log(`\n${name}:`);
    for (const r of p) console.log(`   ${r.detail}`);
  } catch (e) { console.log(`\n${name}: plan failed (${e.code || e.message})`); }
}
