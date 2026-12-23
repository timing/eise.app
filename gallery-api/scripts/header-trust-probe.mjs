// Does the edge let a client forge the headers we trust?
//
// The API reads the caller's identity out of request headers:
//   - `x-forwarded-for` / `x-real-ip`  -> the ip stored on a gallery submission
//                                         and the per-IP submission rate limit,
//                                         and the daily visitor_hash
//   - `cdn-requestcountrycode` & co.   -> session.country
//   - `cdn-bot`                        -> the bot filter every report applies
//
// All three are only trustworthy if the edge in front of us overwrites them.
// This sends one analytics event per case through the real edge, then reads
// back what the server derived, so the answer comes from production rather
// than from assumptions about Bunny.
//
// Writes under `eise-dev` and deletes exactly the sessions it created. It has
// to use a real site_id and a real event name because the ingest now rejects
// unknown site_ids and quarantines unknown event names (see KNOWN_EVENTS in
// src/analytics/routes.js).
//
// Usage:
//   cd gallery-api
//   node --env-file=.env scripts/header-trust-probe.mjs [baseUrl] [--keep]
import { createClient } from '@libsql/client';

const BASE = process.argv.find(a => a.startsWith('http')) || 'https://gallery.eise.app';
const KEEP = process.argv.includes('--keep');
const SITE = 'eise-dev';
const EVENT = 'pageview';
const UA = 'eise-header-trust-probe/1';

// Documentation ranges (RFC 5737), so nothing here is a real host.
const CASES = [
	{ name: 'baseline (no spoof headers)', headers: {} },
	{ name: 'x-forwarded-for: 203.0.113.9', headers: { 'x-forwarded-for': '203.0.113.9' } },
	{ name: 'x-forwarded-for: 198.51.100.7', headers: { 'x-forwarded-for': '198.51.100.7' } },
	{ name: 'x-forwarded-for: 198.51.100.7, 203.0.113.9', headers: { 'x-forwarded-for': '198.51.100.7, 203.0.113.9' } },
	{ name: 'x-real-ip: 192.0.2.5', headers: { 'x-real-ip': '192.0.2.5' } },
	{ name: 'cdn-requestcountrycode: ZZ', headers: { 'cdn-requestcountrycode': 'ZZ' } },
	{ name: 'cf-ipcountry: ZZ', headers: { 'cf-ipcountry': 'ZZ' } },
	{ name: 'x-country: ZZ', headers: { 'x-country': 'ZZ' } },
	{ name: 'cdn-bot: fakebot; verified=yes', headers: { 'cdn-bot': 'fakebot; category=SEO; verified=yes; action=allow' } },
];

const uuid = i => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`;

const sent = [];
for (let i = 0; i < CASES.length; i++) {
	const sid = uuid(i + 1);
	const res = await fetch(`${BASE}/a/event`, {
		method: 'POST',
		headers: { 'content-type': 'application/json', 'user-agent': UA, ...CASES[i].headers },
		body: JSON.stringify({ site_id: SITE, event: EVENT, session_id: sid, path: '/probe' }),
	});
	sent.push({ ...CASES[i], sid, status: res.status });
	if (!res.ok) console.error(`  ! ${CASES[i].name} -> HTTP ${res.status}`);
}

// Give the writes a moment to be visible to a separate reader.
await new Promise(r => setTimeout(r, 1500));

const db = createClient({ url: process.env.ANALYTICS_DB_URL, authToken: process.env.ANALYTICS_DB_TOKEN });
const ids = sent.map(s => s.sid);
const place = ids.map(() => '?').join(',');
const { rows } = await db.execute({
	sql: `SELECT e.session_id, e.visitor_hash, e.bot, s.country
	      FROM events e LEFT JOIN sessions s ON s.id = e.session_id
	      WHERE e.site_id = ? AND e.session_id IN (${place})`,
	args: [SITE, ...ids],
});
const bySid = new Map(rows.map(r => [r.session_id, r]));

console.log(`Header trust probe against ${BASE}\n`);
const baseline = bySid.get(sent[0].sid);
for (const s of sent) {
	const r = bySid.get(s.sid);
	if (!r) { console.log(`  ${s.name.padEnd(46)} HTTP ${s.status}  (no row read back)`); continue; }
	const same = r.visitor_hash === baseline?.visitor_hash;
	console.log(`  ${s.name.padEnd(46)} visitor_hash=${r.visitor_hash} ${same ? '(same as baseline)' : '<-- DIFFERS'}  country=${r.country ?? 'null'}  bot=${r.bot ?? 'null'}`);
}

console.log(`
Read it like this:
  visitor_hash DIFFERS on an x-forwarded-for / x-real-ip case
      -> the edge passes the client's header through: the ip we store and
         rate-limit on is attacker-controlled.
  country follows the spoofed value, or bot is non-null on the cdn-bot case
      -> that header is client-controlled too.`);

if (!KEEP) {
	// By session id, never by site_id: `eise-dev` holds real rows too.
	const ph = ids.map(() => '?').join(',');
	await db.execute({ sql: `DELETE FROM events WHERE session_id IN (${ph})`, args: ids });
	await db.execute({ sql: `DELETE FROM sessions WHERE id IN (${ph})`, args: ids });
	console.log(`\n${ids.length} probe sessions deleted.`);
}
