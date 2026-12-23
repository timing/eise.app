// Prove the /a/event input guards are live on the DEPLOYED edge script.
//
// scripts/ingest-guard-test.mjs covers the same rules against a local file DB;
// this one checks that the deployment actually carries them, which is the part
// a build cannot tell you. It writes under `eise-dev` and deletes exactly the
// sessions it created.
//
// Usage: cd gallery-api && node --env-file=.env scripts/ingest-guard-live.mjs [baseUrl]
import { createClient } from '@libsql/client';

const BASE = process.argv.find(a => a.startsWith('http')) || 'https://gallery.eise.app';
const SITE = 'eise-dev';
const sid = n => `00000000-0000-4000-8000-0000000009${String(n).padStart(2, '0')}`;
const SIDS = [sid(1), sid(2)];

const post = (body) => fetch(`${BASE}/a/event`, {
	method: 'POST',
	headers: { 'content-type': 'application/json', 'user-agent': 'eise-ingest-guard-live/1' },
	body: JSON.stringify(body),
});

let pass = 0, fail = 0;
const check = (label, cond, detail = '') => {
	if (cond) { pass++; console.log(`  ok   ${label}`); }
	else { fail++; console.log(`  FAIL ${label}${detail ? '  ' + detail : ''}`); }
};

const unknownSite = await post({ site_id: 'doesnotexist-xyz', event: 'pageview', session_id: sid(9) });
check('unknown site_id rejected', unknownSite.status === 400, `got ${unknownSite.status}`);
// The prober's NUL trick, which prints as plain `eise-prod` in a terminal.
const nulSite = await post({ site_id: 'eise-prod\u0000x', event: 'pageview', session_id: sid(9) });
check('NUL-byte site_id rejected', nulSite.status === 400, `got ${nulSite.status}`);

const quarantined = await post({ site_id: SITE, event: 'probe_hdr', session_id: SIDS[0] });
check('unknown event accepted', quarantined.status === 200, `got ${quarantined.status}`);

const forgedVariants = await post({
	site_id: SITE, event: 'pageview', session_id: SIDS[1],
	variants: { homepage: 'A', evil: 'payload', video_reader: 'C' },
});
check('event with forged variants accepted', forgedVariants.status === 200);

await new Promise(r => setTimeout(r, 1500));

const db = createClient({ url: process.env.ANALYTICS_DB_URL, authToken: process.env.ANALYTICS_DB_TOKEN });
const ph = SIDS.map(() => '?').join(',');
const { rows: evs } = await db.execute({
	sql: `SELECT session_id, site_id, event_name FROM events WHERE session_id IN (${ph})`,
	args: SIDS,
});
const { rows: sess } = await db.execute({
	sql: `SELECT id, site_id, variants_json FROM sessions WHERE id IN (${ph})`,
	args: SIDS,
});
const ev = id => evs.find(e => e.session_id === id);
const se = id => sess.find(s => s.id === id);

check('unknown event quarantined', ev(SIDS[0])?.site_id === `${SITE}-unknown`, `got ${ev(SIDS[0])?.site_id}`);
check('known event not quarantined', ev(SIDS[1])?.site_id === SITE, `got ${ev(SIDS[1])?.site_id}`);
check('forged variants stripped, real one kept',
	se(SIDS[1])?.variants_json === '{"homepage":"A"}', `got ${se(SIDS[1])?.variants_json}`);
check('rejected site_ids wrote nothing',
	(await db.execute({ sql: `SELECT COUNT(*) n FROM events WHERE session_id = ?`, args: [sid(9)] })).rows[0].n === 0);

// By session id, never by site_id: `eise-dev` holds real rows too.
await db.execute({ sql: `DELETE FROM events WHERE session_id IN (${ph})`, args: SIDS });
await db.execute({ sql: `DELETE FROM sessions WHERE id IN (${ph})`, args: SIDS });

console.log(`\n${pass} passed, ${fail} failed  (against ${BASE})`);
process.exit(fail ? 1 : 0);
