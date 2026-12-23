// Regression test for the /a/event input guards added 2026-12-23.
//
// Runs the real route handler against a throwaway local SQLite file, so it
// never touches the production analytics DB. The node libsql client is passed
// in because the route module's own factory uses the web client, which cannot
// open file: URLs.
//
// Usage: cd gallery-api && node scripts/ingest-guard-test.mjs
import { createClient } from '@libsql/client';
import { rm } from 'node:fs/promises';
import { createAnalyticsRoutes } from '../src/analytics/routes.js';
import { initAnalyticsSchema } from '../src/analytics/db.js';

const FILE = './.ingest-guard-test.db';
await rm(FILE, { force: true });
const db = createClient({ url: `file:${FILE}` });
await initAnalyticsSchema(db);

const app = createAnalyticsRoutes({
	db,
	env: { ANALYTICS_SALT: 'x'.repeat(32), ANALYTICS_RATE_LIMIT_PER_MIN: '3' },
});

let pass = 0, fail = 0;
function check(label, cond, detail = '') {
	if (cond) { pass++; console.log(`  ok   ${label}`); }
	else { fail++; console.log(`  FAIL ${label}${detail ? '  ' + detail : ''}`); }
}

// A fresh ip per case: the rate limiter keys on it and is process-global.
let ipn = 0;
const post = (body, headers = {}) => app.request('/event', {
	method: 'POST',
	headers: { 'content-type': 'application/json', 'x-forwarded-for': `10.0.0.${++ipn}`, ...headers },
	body: JSON.stringify(body),
});
const sid = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const row = async (sessionId) => (await db.execute({
	sql: `SELECT site_id, event_name FROM events WHERE session_id = ?`, args: [sessionId],
})).rows[0];
const variantsOf = async (sessionId) => (await db.execute({
	sql: `SELECT variants_json FROM sessions WHERE id = ?`, args: [sessionId],
})).rows[0]?.variants_json ?? null;

console.log('site_id allowlist');
check('known site accepted', (await post({ site_id: 'eise-prod', event: 'pageview', session_id: sid(1) })).status === 200);
check('unknown site rejected', (await post({ site_id: 'doesnotexist-xyz', event: 'pageview', session_id: sid(2) })).status === 400);
// The prober's NUL trick: prints as plain `eise-prod` in a terminal.
check('NUL-byte site rejected', (await post({ site_id: 'eise-prod\u0000x', event: 'pageview', session_id: sid(3) })).status === 400);
check('  and wrote no row', (await row(sid(3))) === undefined);

console.log('event-name quarantine');
check('known event -> real site', (await post({ site_id: 'eise-prod', event: 'stack_finished', session_id: sid(4) })).status === 200
	&& (await row(sid(4))).site_id === 'eise-prod');
const r5 = await post({ site_id: 'eise-prod', event: 'probe_xff_test', session_id: sid(5) });
check('unknown event accepted', r5.status === 200);
check('  but quarantined', (await row(sid(5))).site_id === 'eise-prod-unknown', `got ${(await row(sid(5))).site_id}`);
check('  and its session too', (await db.execute({ sql: 'SELECT site_id FROM sessions WHERE id = ?', args: [sid(5)] })).rows[0].site_id === 'eise-prod-unknown');

console.log('A/B variant allowlist');
await post({ site_id: 'eise-prod', event: 'pageview', session_id: sid(6),
	variants: { homepage: 'A', evil: 'payload', x: 'y', video_reader: 'C' } });
check('known name+value kept, rest dropped', (await variantsOf(sid(6))) === '{"homepage":"A"}', `got ${await variantsOf(sid(6))}`);
await post({ site_id: 'eise-prod', event: 'pageview', session_id: sid(7),
	props: { ab_homepage: 'B', ab_evil: 'payload' } });
check('legacy ab_ props filtered too', (await variantsOf(sid(7))) === '{"homepage":"B"}', `got ${await variantsOf(sid(7))}`);
await post({ site_id: 'eise-prod', event: 'pageview', session_id: sid(8), variants: { evil: 'payload' } });
check('all-forged variants store null', (await variantsOf(sid(8))) === null, `got ${await variantsOf(sid(8))}`);

console.log('rate limit (3/min for this test)');
const burstIp = { 'x-forwarded-for': '10.9.9.9' };
const codes = [];
for (let i = 0; i < 5; i++) {
	codes.push((await app.request('/event', {
		method: 'POST', headers: { 'content-type': 'application/json', ...burstIp },
		body: JSON.stringify({ site_id: 'eise-prod', event: 'pageview', session_id: sid(100 + i) }),
	})).status);
}
check('first 3 pass, rest 429', JSON.stringify(codes) === '[200,200,200,429,429]', `got ${codes}`);
check('another ip unaffected', (await post({ site_id: 'eise-prod', event: 'pageview', session_id: sid(200) })).status === 200);

await rm(FILE, { force: true });
await rm(`${FILE}-journal`, { force: true });
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
