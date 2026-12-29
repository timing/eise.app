#!/usr/bin/env node
/**
 * admin-feedback-test.mjs - the two routes behind the Ratings tab, run for
 * real against a throwaway in-memory database and a stub storage.
 *
 *   GET /admin/analytics/stack-feedback  - ratings and reports as one feed
 *   GET /admin/analytics/feedback-image  - the attached stack, proxied
 *
 * The second one is why this file exists. Those images were handed over on the
 * promise that they would not be published, and the storage bucket sits behind
 * a public pull zone, so the only things keeping them private are the admin
 * auth in front of /admin/* and this route's refusal of any path that is not
 * the exact shape POST /feedback-image writes. Both are asserted below.
 *
 * The routes are imported, not copied, so this cannot drift from what ships.
 *
 * Usage: cd gallery-api && node scripts/admin-feedback-test.mjs
 */
import { DatabaseSync } from 'node:sqlite';
import { createAnalyticsAdminRoutes } from '../src/analytics/adminRoutes.js';
import { createApp } from '../src/index.js';
import { pngOfSize } from './lib/fixtures.mjs';

const sqlite = new DatabaseSync(':memory:');
sqlite.exec(`
  CREATE TABLE events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    site_id TEXT NOT NULL, session_id TEXT NOT NULL, user_id TEXT,
    ts INTEGER NOT NULL, event_name TEXT NOT NULL, path TEXT,
    referrer_url TEXT, referrer_host TEXT, referrer_path TEXT,
    visitor_hash TEXT, props_json TEXT, variant TEXT, role TEXT, bot INTEGER
  );
  CREATE TABLE sessions (id TEXT PRIMARY KEY, site_id TEXT, first_ts INTEGER, ua_os TEXT);
`);

// Minimal libSQL-shaped adapter, same as desktop-route-test.mjs.
const db = {
	async execute({ sql, args = [] }) {
		const stmt = sqlite.prepare(sql);
		return { rows: stmt.all(...args.map(a => (typeof a === 'boolean' ? (a ? 1 : 0) : a))) };
	},
	async batch(stmts) {
		const out = [];
		for (const st of stmts) out.push(await db.execute(st));
		return out;
	},
};

const PNG = pngOfSize(64, 48);
const STORED = `feedback/2026-12-25/${'a'.repeat(32)}.png`;
// Every path the route asks storage for, so "it never even looked" is testable.
const reads = [];
const storage = {
	async get(path) {
		reads.push(path);
		return path === STORED ? new Response(PNG, { status: 200 }) : null;
	},
};

let failures = 0;
const check = (name, cond, extra = '') => {
	if (cond) return console.log(`  ok   ${name}`);
	failures++;
	console.log(`  FAIL ${name}${extra ? ` — ${extra}` : ''}`);
};

const app = createAnalyticsAdminRoutes({ db, storage });
const get = (path) => app.fetch(new Request(`http://x${path}`));

const NOW = 1_767_000_000_000;
const insert = (id, ts, name, props, site = 'eise-prod') => sqlite.prepare(
	`INSERT INTO events (id, site_id, session_id, ts, event_name, path, props_json)
	 VALUES (?, ?, 's1', ?, ?, '/post-processor/', ?)`,
).run(id, site, ts, name, JSON.stringify(props));

insert(1, NOW, 'stack_report', {
	trigger: 'auto_black', category: 'black', verdict: 'near_black',
	message: 'all black', email: 'someone@example.com',
	image_path: STORED, image_state: 'sent', image_bytes: 1_200_000,
	filename: 'IMG_4289', file_type: 'ser', reader: 'debayer', stack_job_id: 'job12345',
});
// Ticked the box, and the upload still did not arrive. Without image_error
// this row is indistinguishable from the declined one below, which is how the
// first attachment losses went unnoticed.
insert(4, NOW - 500, 'stack_report', {
	trigger: 'manual', category: 'other', message: 'broken',
	image_state: 'failed', image_error: 'http_400: image too large', image_bytes: 24_000_000,
	file_type: 'images', reader: 'image', stack_job_id: 'job12346',
});
insert(2, NOW - 1000, 'stack_rating', {
	rating: 4, comment: 'nice', image_state: 'declined',
	file_type: 'ser', reader: 'debayer', stack_job_id: 'job12345',
});
// Noise the feed must ignore.
insert(3, NOW - 2000, 'stack_black', { verdict: 'black', stack_job_id: 'job12345' });
// The same form, submitted from the desktop app, which reports under its own
// site_id. Dated between two of the website's rows so the merge has to sort
// across sites rather than concatenate them.
insert(5, NOW - 750, 'stack_rating', {
	rating: 2, comment: 'from the app', file_type: 'raw', reader: 'debayer',
	stack_job_id: 'job12347',
}, 'eise-electron');

console.log('\nthe feedback feed');
{
	const res = await get(`/stack-feedback?site_id=eise-prod&from=0&to=${NOW + 1000}`);
	check('responds', res.status === 200, String(res.status));
	const items = (await res.json()).items || [];
	check('returns ratings AND reports in one feed', items.length === 3, `${items.length}`);
	check('and nothing else', !items.some(i => i.kind === 'stack_black'));
	check('newest first', items[0]?.kind === 'stack_report');

	const report = items.find(i => i.kind === 'stack_report');
	const rating = items.find(i => i.kind === 'stack_rating');
	// comment and message are the same box in the same form, so the feed has to
	// present them as one column or the table shows blanks for half its rows.
	check('a report note comes through', report?.note === 'all black', String(report?.note));
	check('a rating note comes through the same column', rating?.note === 'nice', String(rating?.note));
	check('the report carries its category', report?.category === 'black');
	check('and how it was triggered', report?.trigger === 'auto_black');
	check('and the attached image path', report?.image_path === STORED);
	check('and the filename, the only handle on a batch result', report?.filename === 'IMG_4289');
	check('the job id is there to link to', report?.stack_job_id === 'job12345');
	check('a declined attachment reads as declined', rating?.image_state === 'declined');

	// The three attachment outcomes must stay distinguishable in the feed, not
	// just in the database: 'sent' with a path, 'declined' with nothing, and
	// 'failed' WITH A REASON. A failed row that arrives without image_error is
	// the bug this pair of columns exists to prevent.
	const lost = items.find(i => i.image_state === 'failed');
	check('a lost attachment is in the feed', !!lost);
	check('and says why', lost?.image_error === 'http_400: image too large', String(lost?.image_error));
	check('and how big it was', Number(lost?.image_bytes) === 24_000_000, String(lost?.image_bytes));
	check('a sent attachment carries its size too', Number(report?.image_bytes) === 1_200_000, String(report?.image_bytes));
	check('a declined one carries neither', rating?.image_error == null && rating?.image_bytes == null);
	check('the rating keeps its stars', Number(rating?.rating) === 4);
}

console.log('\nboth surfaces in one feed');
{
	// The Ratings tab asks for the website and the desktop app together: a
	// rating is a rating wherever it was written, and read apart the handful
	// from the app went unread. One request, so the row limit applies to the
	// merged list instead of to each half.
	const res = await get(`/stack-feedback?site_id=eise-prod,eise-electron&from=0&to=${NOW + 1000}`);
	check('responds', res.status === 200, String(res.status));
	const items = (await res.json()).items || [];
	check('returns both sites', items.length === 4, `${items.length}`);
	check('every row says where it came from', items.every(i => i.site_id), JSON.stringify(items.map(i => i.site_id)));
	check('the desktop one is in there', items.some(i => i.site_id === 'eise-electron'));
	// Interleaved by time, not grouped by site — otherwise the newest feedback
	// is not at the top, which is the only ordering this table has.
	const ts = items.map(i => Number(i.ts));
	check('still newest first across both', ts.every((v, i) => i === 0 || ts[i - 1] >= v), JSON.stringify(ts));
	check('the desktop row sorts into the middle', items[2]?.site_id === 'eise-electron', String(items[2]?.site_id));

	const one = await get(`/stack-feedback?site_id=eise-electron&from=0&to=${NOW + 1000}`);
	const onlyApp = (await one.json()).items || [];
	check('one site on its own still works', onlyApp.length === 1 && onlyApp[0].site_id === 'eise-electron', `${onlyApp.length}`);

	const none = await get(`/stack-feedback?from=0&to=${NOW + 1000}`);
	check('no site_id is still a 400', none.status === 400, String(none.status));

	// A comma list of nothing must not become "every site".
	const blank = await get(`/stack-feedback?site_id=,,&from=0&to=${NOW + 1000}`);
	check('a list of empty names is a 400, not everything', blank.status === 400, String(blank.status));
}

console.log('\nthe image proxy');
{
	const res = await get(`/feedback-image?path=${encodeURIComponent(STORED)}`);
	check('serves the stored image', res.status === 200, String(res.status));
	check('as a PNG', res.headers.get('content-type') === 'image/png');
	check('with the real bytes', Buffer.from(await res.arrayBuffer()).equals(Buffer.from(PNG)));
	// Admin-only content behind an Authorization header. A shared cache holding
	// it would hand it to the next person through the same edge.
	check('never cached by a shared cache', /private/.test(res.headers.get('cache-control') || ''));

	const missing = await get(`/feedback-image?path=${encodeURIComponent(`feedback/2026-12-25/${'b'.repeat(32)}.png`)}`);
	check('404s for a well-formed path with nothing behind it', missing.status === 404, String(missing.status));
}

console.log('\nthe path guard (this is the one that matters)');
{
	// Every one of these is a way out of the feedback prefix and into the rest
	// of the bucket, which holds every published gallery image.
	const attempts = [
		['no path at all', ''],
		['a gallery submission', 'abc123/full.png'],
		['parent traversal', 'feedback/../abc123/full.png'],
		['encoded traversal', 'feedback/%2e%2e/abc123/full.png'],
		['a wrong extension', `feedback/2026-12-25/${'a'.repeat(32)}.txt`],
		['a short id', 'feedback/2026-12-25/abc.png'],
		['a non-hex id', `feedback/2026-12-25/${'z'.repeat(32)}.png`],
		['a bad date segment', `feedback/not-a-date/${'a'.repeat(32)}.png`],
		['a deeper path', `feedback/2026-12-25/sub/${'a'.repeat(32)}.png`],
		['an absolute URL', 'https://evil.example/x.png'],
	];
	const before = reads.length;
	for (const [name, path] of attempts) {
		const res = await get(`/feedback-image?path=${encodeURIComponent(path)}`);
		check(`refuses ${name}`, res.status === 400, `got ${res.status}`);
	}
	// The real assertion: not one of them reached storage at all.
	check('none of them touched storage', reads.length === before, `${reads.length - before} read(s)`);
}

console.log('\nthe admin gate');
{
	// Both routes live under /admin/*, which index.js guards wholesale. Asserted
	// through the real app rather than the router above, because the router does
	// not carry the middleware that does it.
	const full = createApp({
		BUNNY_STORAGE_ZONE: 'z', BUNNY_STORAGE_ACCESS_KEY: 'k',
		ADMIN_USER: 'admin', ADMIN_PASS: 'test', ANALYTICS_SALT: 's',
	}, { db: { execute: async () => ({ rows: [] }) } });
	for (const path of ['/admin/analytics/stack-feedback', '/admin/analytics/feedback-image?path=x']) {
		const res = await full.fetch(new Request(`http://x${path}`));
		check(`${path.split('?')[0]} refuses an anonymous caller`, res.status === 401, `got ${res.status}`);
	}
}

console.log(failures ? `\n${failures} FAILED` : '\nall checks pass');
process.exit(failures ? 1 : 0);
