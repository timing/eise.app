// POST /feedback-image, against a throwaway local SQLite database.
//
// The endpoint accepts an image from anyone holding a short-lived token, so
// what has to hold is: the same CSRF pair as /submissions guards it, the bytes
// are really a PNG, the volume is bounded, and — the one that matters most —
// an attached stack never becomes a gallery submission. The copy on the
// checkbox says "It won't be published", and the only thing that makes that
// true is that this row lands in a different table under a different storage
// prefix from anything the gallery reads.
//
// Run: cd gallery-api && node scripts/feedback-image-test.mjs
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createClient } from '@libsql/client';
import { createApp } from '../src/index.js';
import { signUploadToken } from '../src/uploadToken.js';
import { pngOfSize } from './lib/fixtures.mjs';

const dir = mkdtempSync(join(tmpdir(), 'eise-feedback-'));
const SALT = 'test-salt';
const env = {
	BUNNY_STORAGE_ZONE: 'test-zone',
	BUNNY_STORAGE_ACCESS_KEY: 'test-key',
	BUNNY_STORAGE_PUBLIC_URL: 'https://img.example',
	ADMIN_USER: 'admin', ADMIN_PASS: 'test',
	CORS_ORIGIN: 'https://eise.app,http://localhost:3000',
	ANALYTICS_SALT: SALT,
	// Out of the way: this file posts more than any production cap in a row
	// from one IP, and the limit gets its own app instance below.
	FEEDBACK_IMAGE_MAX_PER_HOUR: '100',
};

// Every PUT the endpoint makes, so the storage path can be asserted without a
// network call.
const puts = [];
const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
	const url = typeof input === 'string' ? input : input?.url || '';
	if (url.includes('storage.bunnycdn.com')) {
		puts.push(url);
		return new Response('', { status: 201 });
	}
	return realFetch(input, init);
};

let failures = 0;
const check = (name, cond, extra = '') => {
	if (cond) return console.log(`  ok   ${name}`);
	failures++;
	console.log(`  FAIL ${name}${extra ? ` — ${extra}` : ''}`);
};

const db = createClient({ url: `file:${join(dir, 'test.db')}` });
const app = createApp(env, { db });
await app.__init();

const IP = '203.0.113.42';

async function getToken({ ip = IP, origin = null } = {}) {
	const headers = { 'x-forwarded-for': ip };
	if (origin) headers.origin = origin;
	const res = await app.fetch(new Request('http://x/submissions/token', { headers }));
	return (await res.json().catch(() => ({}))).token;
}

async function post({
	token, ip = IP, origin = null, kind = 'report', jobId = 'abc123xy',
	bytes = null, width = 640, height = 480, type = 'image/png', target = app,
} = {}) {
	const fd = new FormData();
	fd.set('image', new Blob([bytes || pngOfSize(width, height)], { type }), 'stack.png');
	fd.set('kind', kind);
	if (jobId) fd.set('stack_job_id', jobId);
	const headers = { 'x-forwarded-for': ip };
	if (token) headers['x-upload-token'] = token;
	if (origin) headers.origin = origin;
	const res = await target.fetch(new Request('http://x/feedback-image', { method: 'POST', body: fd, headers }));
	return { status: res.status, body: await res.json().catch(() => ({})) };
}

console.log('\nthe CSRF pair');
{
	check('no token is refused', (await post({})).status === 403);
	check('a made-up token is refused', (await post({ token: 'not.a.token' })).status === 403);
	const expired = await signUploadToken(SALT, IP, -1);
	check('an expired token is refused', (await post({ token: expired })).status === 403);
	const elsewhere = await getToken({ ip: '198.51.100.7' });
	check('a token issued to another IP is refused', (await post({ token: elsewhere })).status === 403);

	const crossSite = await post({ token: await getToken({ origin: 'https://eise.app' }), origin: 'https://evil.example' });
	check('a cross-site post is refused even with a valid token', crossSite.status === 403, crossSite.body.error);

	const ok = await post({ token: await getToken(), origin: 'https://eise.app' });
	check('our own origin with a fresh token goes through', ok.status === 201, `${ok.status} ${JSON.stringify(ok.body)}`);
	check('the Electron origin goes through', (await post({ token: await getToken(), origin: 'app://eise' })).status === 201);
}

console.log('\nwhat it accepts');
{
	const notPng = await post({ token: await getToken(), bytes: Buffer.from('<html>not a png</html>') });
	check('a non-PNG body is refused', notPng.status === 400, notPng.body.error);

	const badKind = await post({ token: await getToken(), kind: 'publish' });
	check('an unknown kind is refused', badKind.status === 400, badKind.body.error);

	const rating = await post({ token: await getToken(), kind: 'rate' });
	check('kind=rate is accepted', rating.status === 201);

	// /submissions refuses anything under MIN_IMAGE_SIDE to keep probe
	// placeholders out of the gallery. This endpoint must not: a broken stack
	// is evidence at any size, and 126x126 black results are real.
	const tiny = await post({ token: await getToken(), width: 126, height: 126 });
	check('a tiny stack is accepted (no gallery size floor here)', tiny.status === 201, `got ${tiny.status}`);
}

console.log('\nwhere it lands');
{
	const before = puts.length;
	const res = await post({ token: await getToken(), jobId: 'job12345' });
	check('accepted', res.status === 201);
	const path = res.body.path || '';
	check('the path is under the feedback prefix', path.startsWith('feedback/'), path);
	check('the path is dated', /^feedback\/\d{4}-\d{2}-\d{2}\//.test(path), path);
	check('the bytes were PUT to that path', puts.slice(before).some(u => u.endsWith(path)), puts.slice(before).join(' '));

	const row = await db.execute({ sql: `SELECT * FROM feedback_images WHERE path = ?`, args: [path] });
	check('a feedback_images row exists', row.rows.length === 1);
	check('it carries the job id', row.rows[0]?.stack_job_id === 'job12345', String(row.rows[0]?.stack_job_id));
	check('it records the pixel size', Number(row.rows[0]?.width) === 640 && Number(row.rows[0]?.height) === 480);

	// THE one that matters. If an attachment ever reached `submissions` it
	// would be approvable, featurable and servable, and the checkbox would be
	// lying to the person who ticked it.
	const subs = await db.execute(`SELECT COUNT(*) AS n FROM submissions`);
	check('NOTHING was written to submissions', Number(subs.rows[0].n) === 0, `${subs.rows[0].n} rows`);
	const leaked = await db.execute({ sql: `SELECT COUNT(*) AS n FROM submissions WHERE image_path LIKE 'feedback/%'`, args: [] });
	check('no submission points at a feedback path', Number(leaked.rows[0].n) === 0);
}

console.log('\nthe volume cap');
{
	// Its own app instance with a production-shaped cap, sharing the same
	// database: the cap counts rows by IP, so a fresh IP is a clean slate.
	const capped = createApp({ ...env, FEEDBACK_IMAGE_MAX_PER_HOUR: '3' }, { db });
	const ip = '192.0.2.77';
	const results = [];
	for (let i = 0; i < 4; i++) {
		results.push((await post({ token: await getToken({ ip }), ip, target: capped })).status);
	}
	check('the first three land', results.slice(0, 3).every(s => s === 201), results.join(','));
	check('the fourth is rate limited', results[3] === 429, `got ${results[3]}`);

	const other = await post({ token: await getToken({ ip: '192.0.2.78' }), ip: '192.0.2.78', target: capped });
	check('another IP is unaffected', other.status === 201, `got ${other.status}`);
}

rmSync(dir, { recursive: true, force: true });
console.log(failures ? `\n${failures} FAILED` : '\nall checks pass');
process.exit(failures ? 1 : 0);
